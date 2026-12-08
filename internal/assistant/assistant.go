package assistant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"infiarxiv/internal/fsutil"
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
	// Label is what the conversation shows for a question a quick action
	// asked, in place of Content, the whole question the model gets.
	// Questions typed have none.
	Label string `json:"label,omitempty"`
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
	ID      string `json:"id"`
	PaperID string `json:"paperId"`
	// PaperTitle is the paper's title when the thread was last saved, to
	// name it once the paper is gone from the library.
	PaperTitle string    `json:"paperTitle,omitempty"`
	Selection  Selection `json:"selection"`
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
	// Label is the short text the conversation shows for Question, if any:
	// see Turn.Label.
	Label string `json:"label,omitempty"`
	// ProviderID and Model choose the model; empty uses the thread's, or
	// else the settings'.
	ProviderID string `json:"providerId,omitempty"`
	Model      string `json:"model,omitempty"`
	// Retry asks Question again in place of the thread's failed or stopped
	// last answer to it, instead of after it.
	Retry bool `json:"retry,omitempty"`
}

// SavedError is the error of an answer that failed but was kept, with
// its error, in the thread Ask returns.
type SavedError struct{ Err error }

func (e *SavedError) Error() string { return e.Err.Error() }
func (e *SavedError) Unwrap() error { return e.Err }

// withoutFailedAnswer drops the failed or stopped last answer of turns
// and the question it answered, when that question is question.
func withoutFailedAnswer(turns []Turn, question string) []Turn {
	n := len(turns)
	if n < 2 {
		return turns
	}
	a, q := turns[n-1], turns[n-2]
	if a.Role != "assistant" || a.Error == "" || q.Role != "user" || strings.TrimSpace(q.Content) != question {
		return turns
	}
	return turns[:n-2]
}

// Assistant answers questions and keeps the threads of each paper, in a
// folder of their own apart from the library: <dir>/<paperId>.json.
type Assistant struct {
	lib       *library.Library
	dir       string
	mu        sync.Mutex
	deleted   map[string]bool
	deletedAt map[string]time.Time
}

// New returns an assistant over lib that keeps conversations in dir.
func New(lib *library.Library, dir string) *Assistant {
	return &Assistant{lib: lib, dir: dir, deleted: map[string]bool{}, deletedAt: map[string]time.Time{}}
}

// ConversationFile is the file of a paper's threads in the conversations
// folder dir.
func ConversationFile(dir, paperID string) string {
	return filepath.Join(dir, paperID+".json")
}

func (a *Assistant) threadsPath(paperID string) (string, error) {
	if paperID == "" || paperID == "." || paperID == ".." || strings.ContainsAny(paperID, `/\`) {
		return "", errors.New("论文 ID 无效")
	}
	return ConversationFile(a.dir, paperID), nil
}

func readThreads(path string) ([]Thread, error) {
	data, err := os.ReadFile(path)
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
	if ts == nil {
		ts = []Thread{}
	}
	return ts, nil
}

func writeThreads(path string, ts []Thread) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(ts, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, path)
}

func (a *Assistant) load(paperID string) ([]Thread, error) {
	path, err := a.threadsPath(paperID)
	if err != nil {
		return nil, err
	}
	return readThreads(path)
}

func (a *Assistant) store(paperID string, ts []Thread) error {
	path, err := a.threadsPath(paperID)
	if err != nil {
		return err
	}
	if len(ts) == 0 {
		// No threads left: no file.
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	return writeThreads(path, ts)
}

// Count returns how many threads a paper has.
func (a *Assistant) Count(paperID string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, _ := a.load(paperID)
	return len(ts)
}

// DeleteAll removes all of a paper's threads.
func (a *Assistant) DeleteAll(paperID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.deleted == nil {
		a.deleted = map[string]bool{}
	}
	if a.deletedAt == nil {
		a.deletedAt = map[string]time.Time{}
	}
	a.deletedAt[paperID] = time.Now()
	ts, err := a.load(paperID)
	if err != nil {
		return err
	}
	for _, t := range ts {
		a.deleted[paperID+"/"+t.ID] = true
	}
	return a.store(paperID, nil)
}

// KeepTitle records the paper's title in its threads, which name the
// paper by it once it is gone from the library.
func (a *Assistant) KeepTitle(paperID, title string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(paperID)
	if err != nil || len(ts) == 0 {
		return err
	}
	for i := range ts {
		ts[i].PaperTitle = title
	}
	return a.store(paperID, ts)
}

// Conversation is the threads of a paper that is not in the library.
type Conversation struct {
	PaperID string `json:"paperId"`
	// Title is the paper's title as last seen, or "" when unknown.
	Title     string    `json:"title"`
	Threads   int       `json:"threads"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// Orphans lists the conversations of papers no longer in the library,
// most recent first.
func (a *Assistant) Orphans() ([]Conversation, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	entries, err := os.ReadDir(a.dir)
	if errors.Is(err, os.ErrNotExist) {
		return []Conversation{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []Conversation{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		id := strings.TrimSuffix(name, ".json")
		if a.lib.Has(id) {
			continue
		}
		ts, err := readThreads(filepath.Join(a.dir, name))
		if err != nil || len(ts) == 0 {
			continue
		}
		c := Conversation{PaperID: id, Threads: len(ts)}
		var titled time.Time
		for _, t := range ts {
			c.UpdatedAt = maxTime(c.UpdatedAt, t.UpdatedAt)
			// The title saved last is the paper's latest.
			if t.PaperTitle != "" && (c.Title == "" || t.UpdatedAt.After(titled)) {
				c.Title, titled = t.PaperTitle, t.UpdatedAt
			}
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// MergeInto adds the threads in the file src, such as a paper folder's old
// threads.json, to the conversation file dest and then removes src. A
// thread in both keeps its most recently updated version. src is removed
// only once dest is read back with every one of its threads.
func MergeInto(src, dest string) error {
	from, err := readThreads(src)
	if err != nil {
		return err
	}
	into, err := readThreads(dest)
	if err != nil {
		return err
	}
	byID := map[string]int{}
	for i, t := range into {
		byID[t.ID] = i
	}
	changed := false
	for _, t := range from {
		if i, ok := byID[t.ID]; ok {
			if t.UpdatedAt.After(into[i].UpdatedAt) {
				into[i] = t
				changed = true
			}
			continue
		}
		byID[t.ID] = len(into)
		into = append(into, t)
		changed = true
	}
	if changed {
		if err := writeThreads(dest, into); err != nil {
			return err
		}
	}
	check, err := readThreads(dest)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for _, t := range check {
		have[t.ID] = true
	}
	for _, t := range from {
		if !have[t.ID] {
			return fmt.Errorf("%s：合并对话后校验失败", dest)
		}
	}
	return os.Remove(src)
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
	if a.deleted == nil {
		a.deleted = map[string]bool{}
	}
	out := ts[:0]
	for _, t := range ts {
		if t.ID != threadID {
			out = append(out, t)
		}
	}
	a.deleted[paperID+"/"+threadID] = true
	return a.store(paperID, out)
}

func (a *Assistant) save(t Thread) error {
	if p, err := a.lib.Get(t.PaperID); err == nil {
		t.PaperTitle = p.Title
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	ts, err := a.load(t.PaperID)
	if err != nil {
		return err
	}
	if a.deleted[t.PaperID+"/"+t.ID] || (!a.deletedAt[t.PaperID].IsZero() && t.CreatedAt.Before(a.deletedAt[t.PaperID])) {
		return nil
	}
	found := false
	for i := range ts {
		if ts[i].ID == t.ID {
			// Preserve turns added by another concurrent Ask. The common
			// prefix is the snapshot both requests started from.
			common := 0
			for common < len(ts[i].Turns) && common < len(t.Turns) && ts[i].Turns[common] == t.Turns[common] {
				common++
			}
			retrying := (common > 0 && ts[i].Turns[common-1].Error != "") || (common < len(ts[i].Turns)-1 && ts[i].Turns[common+1].Error != "")
			if common < len(ts[i].Turns) && common < len(t.Turns) && !retrying && ts[i].Turns[common].Role == "user" && t.Turns[common].Role == "user" {
				t.Turns = append(append([]Turn{}, ts[i].Turns...), t.Turns[common:]...)
			} else if !retrying && common == len(t.Turns) && len(ts[i].Turns) > len(t.Turns) {
				t.Turns = ts[i].Turns
			}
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

// Ask streams an answer to req from ep's model m through onDelta, and the
// reasoning the model shows before it through onReasoning, if set, and
// returns the thread with the new turns, the answer priced by price. The
// thread keeps m for its next questions. thinkingMode is one of
// llm.ThinkingModes. A stopped or failed answer is kept with its error: a
// stopped one returns no error, and a failed one a *SavedError once it is
// saved.
func (a *Assistant) Ask(ctx context.Context, ep llm.Endpoint, m Choice, maxTokens int, thinkingMode string, price llm.Price, o Options, req Request, onDelta func(string) error, onReasoning func(string)) (Thread, error) {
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
		if req.Retry {
			t.Turns = withoutFailedAnswer(t.Turns, question)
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
	t.Turns = append(t.Turns, Turn{Role: "user", Content: question, Label: strings.TrimSpace(req.Label), At: time.Now()})

	answer, tot, err := stream(ctx, ep, llm.Request{
		Model: model, System: t.System, Messages: msgs, MaxTokens: maxTokens,
	}, thinkingMode, onDelta, onReasoning)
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
	serr := a.save(t)
	t.Prompt, t.System = "", ""
	switch {
	case err != nil && ctx.Err() != nil:
		return t, serr
	case err != nil && serr == nil:
		return t, &SavedError{err}
	case err != nil:
		return t, err
	}
	return t, serr
}
