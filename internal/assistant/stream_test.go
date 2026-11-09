package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
)

// reply is how the mock model answers one request.
type reply func(w http.ResponseWriter)

// sse writes an OpenAI-format stream of chunks.
func sse(chunks ...string) reply {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, c := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", c)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}
}

// reasoningOnly streams reasoning and stops at the budget without text.
func reasoningOnly(out int) reply {
	return sse(
		`{"choices":[{"delta":{"reasoning_content":"Let me think about Algorithm 1 "}}]}`,
		`{"choices":[{"delta":{"reasoning_content":"step by step..."}}]}`,
		`{"choices":[{"delta":{},"finish_reason":"length"}]}`,
		fmt.Sprintf(`{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":%d}}`, out),
	)
}

func answer(text string, out int) reply {
	return sse(
		`{"choices":[{"delta":{"reasoning_content":"thinking"}}]}`,
		fmt.Sprintf(`{"choices":[{"delta":{"content":%q}}]}`, text),
		`{"choices":[{"delta":{},"finish_reason":"stop"}]}`,
		fmt.Sprintf(`{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":%d}}`, out),
	)
}

func refuse(code int, body string) reply {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		fmt.Fprint(w, body)
	}
}

// mockModel answers the n-th request with replies[n] and records the
// request bodies.
type mockModel struct {
	*httptest.Server
	mu     sync.Mutex
	bodies []map[string]any
}

func newMock(t *testing.T, replies ...reply) *mockModel {
	m := &mockModel{}
	m.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		var body map[string]any
		if err := json.Unmarshal(data, &body); err != nil {
			t.Errorf("request body: %v", err)
		}
		m.mu.Lock()
		n := len(m.bodies)
		m.bodies = append(m.bodies, body)
		m.mu.Unlock()
		if n >= len(replies) {
			t.Errorf("unexpected request %d", n+1)
			http.Error(w, "no more replies", http.StatusInternalServerError)
			return
		}
		replies[n](w)
	}))
	t.Cleanup(m.Close)
	return m
}

func (m *mockModel) requests() []map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]map[string]any(nil), m.bodies...)
}

// ask continues a saved thread with one question against the mock.
func ask(t *testing.T, m *mockModel, model string, maxTokens int, thinking string) (Thread, error) {
	t.Helper()
	lib, err := library.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := New(lib)
	now := time.Now()
	saved := Thread{
		ID: "t1", PaperID: "2306.14048", Model: model, CreatedAt: now, UpdatedAt: now,
		Prompt: "<paper_text>…</paper_text> 这段在讲什么？", System: "You explain papers.",
		Turns: []Turn{
			{Role: "user", Content: "这段在讲什么？", At: now},
			{Role: "assistant", Content: "在讲 Algorithm 1。", At: now},
		},
	}
	if err := os.MkdirAll(lib.Dir(saved.PaperID), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := a.store(saved.PaperID, []Thread{saved}); err != nil {
		t.Fatal(err)
	}
	ep := llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: m.URL}
	req := Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "Algorithm 1 再详细解释一下？"}
	return a.Ask(context.Background(), ep, Choice{ProviderID: "p1", Model: model}, maxTokens, thinking, llm.Price{}, Options{}, req, func(string) error { return nil })
}

func last(th Thread) Turn { return th.Turns[len(th.Turns)-1] }

func TestAskRetriesWithLargerBudgetWhenReasoningSpendsIt(t *testing.T) {
	m := newMock(t, reasoningOnly(4096), answer("Algorithm 1 先……", 300))
	th, err := ask(t, m, "workbuddy/deepseek-v4.1-flash", 4096, "service-default")
	if err != nil {
		t.Fatal(err)
	}
	turn := last(th)
	if turn.Content != "Algorithm 1 先……" || turn.Error != "" {
		t.Fatalf("turn = %+v", turn)
	}
	reqs := m.requests()
	if len(reqs) != 2 {
		t.Fatalf("%d requests, want 2", len(reqs))
	}
	if reqs[0]["max_tokens"] != 4096.0 || reqs[1]["max_tokens"] != 8192.0 {
		t.Errorf("max_tokens = %v then %v, want 4096 then 8192", reqs[0]["max_tokens"], reqs[1]["max_tokens"])
	}
	for i, r := range reqs {
		if _, ok := r["thinking"]; ok {
			t.Errorf("request %d carries a thinking field under service-default: %v", i+1, r["thinking"])
		}
	}
	// The usage counts both requests.
	u := turn.Usage
	if u == nil || u.Requests != 2 || u.InputTokens != 2000 || u.OutputTokens != 4396 {
		t.Errorf("usage = %+v, want 2 requests, 2000 in, 4396 out", u)
	}
}

func TestAskExplainsAnswerSpentOnReasoning(t *testing.T) {
	m := newMock(t, reasoningOnly(4096), reasoningOnly(8192))
	th, err := ask(t, m, "deepseek-v4.1-flash", 4096, "service-default")
	if err == nil {
		t.Fatal("no error")
	}
	turn := last(th)
	for _, s := range []string{err.Error(), turn.Error} {
		if !strings.Contains(s, "思考过程用完了回答额度") || !strings.Contains(s, "设置 → 提问") || !strings.Contains(s, "8192") {
			t.Errorf("error = %q, want the Chinese advice with the budget", s)
		}
	}
	if n := len(m.requests()); n != 2 {
		t.Errorf("%d requests, want 2 (one retry)", n)
	}
	if u := turn.Usage; u == nil || u.Requests != 2 || u.OutputTokens != 4096+8192 {
		t.Errorf("usage = %+v, want both requests", u)
	}
}

func TestAskRetriesGatewayErrorAfterReasoning(t *testing.T) {
	// The gateway ends the stream with an error event rather than
	// finish_reason "length".
	gateway := sse(
		`{"choices":[{"delta":{"reasoning_content":"thinking hard"}}]}`,
		`{"error":{"message":"WorkBuddy: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning"}}`,
	)
	m := newMock(t, gateway, answer("好的", 20))
	th, err := ask(t, m, "workbuddy/deepseek-v4.1-flash", 4096, "service-default")
	if err != nil {
		t.Fatal(err)
	}
	if turn := last(th); turn.Content != "好的" || turn.Error != "" {
		t.Fatalf("turn = %+v", turn)
	}
	if reqs := m.requests(); len(reqs) != 2 || reqs[1]["max_tokens"] != 8192.0 {
		t.Errorf("requests = %v", reqs)
	}
}

func TestAskReportsReasoningWhenGrownBudgetIsRefused(t *testing.T) {
	m := newMock(t, reasoningOnly(4096), refuse(400, `{"error":{"message":"max_tokens must be at most 4096"}}`))
	th, err := ask(t, m, "deepseek-v4.1-flash", 4096, "service-default")
	if err == nil || !strings.Contains(err.Error(), "思考过程用完了回答额度（4096 tokens）") {
		t.Fatalf("err = %v", err)
	}
	if u := last(th).Usage; u == nil || u.Requests != 1 {
		t.Errorf("usage = %+v, want only the answered request", u)
	}
}

func TestAskSendsThinkingField(t *testing.T) {
	cases := []struct {
		mode, model string
		field       string
		want        string
	}{
		{"thinking-disabled", "some-model", "thinking", `{"type":"disabled"}`},
		{"enable-thinking-false", "some-model", "enable_thinking", `false`},
		{"reasoning-none", "some-model", "reasoning_effort", `"none"`},
		{"auto", "workbuddy/deepseek-v4.1-flash", "thinking", `{"type":"disabled"}`},
	}
	for _, c := range cases {
		t.Run(c.mode, func(t *testing.T) {
			m := newMock(t, answer("答", 5))
			if _, err := ask(t, m, c.model, 4096, c.mode); err != nil {
				t.Fatal(err)
			}
			got, _ := json.Marshal(m.requests()[0][c.field])
			if string(got) != c.want {
				t.Errorf("%s = %s, want %s", c.field, got, c.want)
			}
		})
	}
}

func TestAskDropsRejectedThinkingField(t *testing.T) {
	m := newMock(t,
		refuse(400, `{"error":{"message":"Unrecognized request argument supplied: thinking"}}`),
		answer("答", 5),
	)
	th, err := ask(t, m, "deepseek-v4.1-flash", 4096, "thinking-disabled")
	if err != nil {
		t.Fatal(err)
	}
	reqs := m.requests()
	if len(reqs) != 2 {
		t.Fatalf("%d requests, want 2", len(reqs))
	}
	if _, ok := reqs[0]["thinking"]; !ok {
		t.Error("first request has no thinking field")
	}
	if _, ok := reqs[1]["thinking"]; ok {
		t.Error("retry still carries the rejected thinking field")
	}
	if turn := last(th); turn.Content != "答" || turn.Usage == nil || turn.Usage.Requests != 1 {
		t.Errorf("turn = %+v, usage %+v; the refused request costs nothing", turn, turn.Usage)
	}
}

func TestAskKeepsOtherBadRequests(t *testing.T) {
	m := newMock(t, refuse(400, `{"error":{"message":"model not found"}}`))
	_, err := ask(t, m, "deepseek-v4.1-flash", 4096, "thinking-disabled")
	if err == nil || !strings.Contains(err.Error(), "model not found") {
		t.Fatalf("err = %v", err)
	}
	if n := len(m.requests()); n != 1 {
		t.Errorf("%d requests, want 1", n)
	}
}
