package assistant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
)

// Turn is one message of a thread.
type Turn struct {
	Role string `json:"role"` // "user" or "assistant"
	// Content is what the user typed or the model answered.
	Content string `json:"content"`
	// Error is set when the answer failed or was stopped.
	Error string    `json:"error,omitempty"`
	At    time.Time `json:"at"`
	// Usage is the tokens an answer took, and its cost.
	Usage *llm.Totals `json:"usage,omitempty"`
	// Model is the model that answered; a thread may switch models.
	Model string `json:"model,omitempty"`
}

// Thread is a conversation about one selection.
type Thread struct {
	ID        string    `json:"id"`
	PaperID   string    `json:"paperId"`
	Selection Selection `json:"selection"`
	// ProviderID and Model are the model the thread asks; continuing the
	// thread keeps them. Threads saved before they were kept have no
	// provider and use the settings' model.
	ProviderID string    `json:"providerId,omitempty"`
	Model      string    `json:"model"`
	Turns      []Turn    `json:"turns"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
	// prompt is the first user message as sent to the model, with the
	// paper's context; follow-ups reuse it so the model keeps that context.
	Prompt string `json:"prompt,omitempty"`
	System string `json:"system,omitempty"`
}

// Request asks a question, starting a thread or continuing one.
type Request struct {
	PaperID  string    `json:"paperId"`
	ThreadID string    `json:"threadId"` // "" starts a new thread
	Sel      Selection `json:"selection"`
	Question string    `json:"question"`
	// ProviderID and Model choose the model; empty uses the thread's, or
	// else the settings'.
	ProviderID string `json:"providerId,omitempty"`
	Model      string `json:"model,omitempty"`
}

// Assistant answers questions and keeps the threads of each paper.
type Assistant struct {
	lib *library.Library
	mu  sync.Mutex
}

// New returns an assistant over lib.
func New(lib *library.Library) *Assistant { return &Assistant{lib: lib} }

func (a *Assistant) threadsPath(paperID string) string {
	return filepath.Join(a.lib.Dir(paperID), "threads.json")
}

func (a *Assistant) load(paperID string) ([]Thread, error) {
	data, err := os.ReadFile(a.threadsPath(paperID))
	if errors.Is(err, os.ErrNotExist) {
		return []Thread{}, nil
	}
	if err != nil {
		return nil, err
	}
	var ts []Thread
	if err := json.Unmarshal(data, &ts); err != nil {
		return nil, err
	}
	return ts, nil
}

func (a *Assistant) store(paperID string, ts []Thread) error {
	data, err := json.MarshalIndent(ts, "", "  ")
	if err != nil {
		return err
	}
	path := a.threadsPath(paperID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Threads returns a paper's threads, newest first, without their prompts.
func (a *Assistant) Threads(paperID string) ([]Thread, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(paperID)
	if err != nil {
		return nil, err
	}
	for i := range ts {
		ts[i].Prompt, ts[i].System = "", ""
	}
	sort.Slice(ts, func(i, j int) bool { return ts[i].UpdatedAt.After(ts[j].UpdatedAt) })
	return ts, nil
}

// Thread returns a saved thread.
func (a *Assistant) Thread(paperID, threadID string) (Thread, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(paperID)
	if err != nil {
		return Thread{}, err
	}
	for _, t := range ts {
		if t.ID == threadID {
			return t, nil
		}
	}
	return Thread{}, errors.New("对话不存在")
}

// DeleteThread removes a thread.
func (a *Assistant) DeleteThread(paperID, threadID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(paperID)
	if err != nil {
		return err
	}
	out := ts[:0]
	for _, t := range ts {
		if t.ID != threadID {
			out = append(out, t)
		}
	}
	return a.store(paperID, out)
}

func (a *Assistant) save(t Thread) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(t.PaperID)
	if err != nil {
		return err
	}
	found := false
	for i := range ts {
		if ts[i].ID == t.ID {
			ts[i] = t
			found = true
		}
	}
	if !found {
		ts = append(ts, t)
	}
	return a.store(t.PaperID, ts)
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Preview returns the prompt a new thread would send, for inspection.
func (a *Assistant) Preview(req Request, o Options) (system, prompt string, err error) {
	m, err := a.material(req.PaperID, req.Sel)
	if err != nil {
		return "", "", err
	}
	return SystemPrompt(o), FirstPrompt(m, req.Sel, req.Question, o), nil
}

func (a *Assistant) material(paperID string, sel Selection) (Material, error) {
	p, err := a.lib.Get(paperID)
	if err != nil {
		return Material{}, err
	}
	m := Material{Paper: p, Original: a.lib.Text(paperID, "original")}
	if sel.View == "translated" {
		// The newest translation is the one being viewed.
		var best *library.Translation
		for i := range p.Translations {
			if best == nil || p.Translations[i].CreatedAt.After(best.CreatedAt) {
				best = &p.Translations[i]
			}
		}
		if best != nil {
			m.TargetLanguage = best.Language
			m.Translated = a.lib.Text(paperID, "translated-"+best.Language)
		}
	}
	return m, nil
}

// Ask streams an answer to req from ep's model m through onDelta and
// returns the thread with the new turns, the answer priced by price. The
// thread keeps m for its next questions. thinkingMode is one of
// llm.ThinkingModes. A stopped or failed answer is kept with its error.
func (a *Assistant) Ask(ctx context.Context, ep llm.Endpoint, m Choice, maxTokens int, thinkingMode string, price llm.Price, o Options, req Request, onDelta func(string) error) (Thread, error) {
	question := strings.TrimSpace(req.Question)
	if question == "" {
		return Thread{}, errors.New("请输入问题")
	}
	model := strings.TrimSpace(m.Model)
	if model == "" {
		return Thread{}, errors.New("尚未设置提问模型，请先在设置中选择")
	}
	var t Thread
	if req.ThreadID != "" {
		var err error
		if t, err = a.Thread(req.PaperID, req.ThreadID); err != nil {
			return Thread{}, err
		}
	} else {
		mat, err := a.material(req.PaperID, req.Sel)
		if err != nil {
			return Thread{}, err
		}
		now := time.Now()
		t = Thread{
			ID: newID(), PaperID: req.PaperID, Selection: req.Sel, CreatedAt: now,
			Turns:  []Turn{},
			System: SystemPrompt(o),
			Prompt: FirstPrompt(mat, req.Sel, question, o),
		}
	}
	t.ProviderID, t.Model = m.ProviderID, model

	// The model sees the first question inside the context prompt and the
	// later ones as they were typed.
	msgs := []llm.Message{}
	for i, turn := range t.Turns {
		content := turn.Content
		if i == 0 {
			content = t.Prompt
		}
		if turn.Role == "assistant" && content == "" {
			content = "（回答中断）"
		}
		msgs = append(msgs, llm.Message{Role: turn.Role, Content: content})
	}
	if len(t.Turns) == 0 {
		msgs = append(msgs, llm.Message{Role: "user", Content: t.Prompt})
	} else {
		msgs = append(msgs, llm.Message{Role: "user", Content: question})
	}
	t.Turns = append(t.Turns, Turn{Role: "user", Content: question, At: time.Now()})

	answer, tot, err := stream(ctx, ep, llm.Request{
		Model: model, System: t.System, Messages: msgs, MaxTokens: maxTokens,
	}, thinkingMode, onDelta)
	turn := Turn{Role: "assistant", Content: answer, At: time.Now(), Model: model}
	if tot.Requests > 0 {
		tot = tot.Priced(price)
		turn.Usage = &tot
	}
	if err != nil {
		if ctx.Err() != nil {
			turn.Error = "已停止"
		} else {
			turn.Error = err.Error()
		}
	}
	t.Turns = append(t.Turns, turn)
	t.UpdatedAt = time.Now()
	if serr := a.save(t); serr != nil && err == nil {
		err = serr
	}
	t.Prompt, t.System = "", ""
	if err != nil && ctx.Err() == nil {
		return t, err
	}
	return t, nil
}
