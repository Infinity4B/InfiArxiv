package assistant

import (
	"context"
	"errors"
	"testing"
	"time"

	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
)

// retryFixture saves a thread whose follow-up failed.
func retryFixture(t *testing.T) (*Assistant, Thread) {
	t.Helper()
	lib, err := library.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := New(lib, t.TempDir())
	now := time.Now()
	saved := Thread{
		ID: "t1", PaperID: "2306.14048", Model: "m", CreatedAt: now, UpdatedAt: now,
		Prompt: "<paper_text>…</paper_text> 这段在讲什么？", System: "You explain papers.",
		Turns: []Turn{
			{Role: "user", Content: "这段在讲什么？", At: now},
			{Role: "assistant", Content: "在讲 Algorithm 1。", At: now},
			{Role: "user", Content: "再详细一点？", At: now},
			{Role: "assistant", Content: "Algorithm 1 先", Error: "connection reset", At: now},
		},
	}
	if err := a.store(saved.PaperID, []Thread{saved}); err != nil {
		t.Fatal(err)
	}
	return a, saved
}

func askMock(a *Assistant, m *mockModel, req Request) (Thread, error) {
	ep := llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: m.URL}
	return a.Ask(context.Background(), ep, Choice{ProviderID: "p1", Model: "m"}, 4096, "service-default", llm.Price{}, Options{}, req, func(string) error { return nil }, nil)
}

func TestRetryReplacesTheFailedAnswer(t *testing.T) {
	a, saved := retryFixture(t)
	m := newMock(t, answer("Algorithm 1 先排序，再合并。", 20))
	th, err := askMock(a, m, Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "再详细一点？", Retry: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(th.Turns) != 4 {
		t.Fatalf("%d turns, want 4 (the failed answer replaced): %+v", len(th.Turns), th.Turns)
	}
	if q, ans := th.Turns[2], th.Turns[3]; q.Content != "再详细一点？" || ans.Content != "Algorithm 1 先排序，再合并。" || ans.Error != "" {
		t.Errorf("last turns = %+v, %+v", q, ans)
	}
	// The model sees the question once, after the earlier answer.
	msgs := m.requests()[0]["messages"].([]any)
	// (After the system prompt.)
	if len(msgs) != 4 {
		t.Fatalf("%d messages sent, want 4: %v", len(msgs), msgs)
	}
	if got := msgs[3].(map[string]any)["content"]; got != "再详细一点？" {
		t.Errorf("last message %v", got)
	}
	if stored, _ := a.Thread(saved.PaperID, saved.ID); len(stored.Turns) != 4 {
		t.Errorf("saved %d turns, want 4", len(stored.Turns))
	}
}

func TestRetryOfAnotherQuestionKeepsTheFailedAnswer(t *testing.T) {
	// The failed answer was to another question: the question was never
	// saved (it failed before it was sent), so it goes after the thread.
	a, saved := retryFixture(t)
	m := newMock(t, answer("好的", 5))
	th, err := askMock(a, m, Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "换个问题", Retry: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(th.Turns) != 6 || th.Turns[3].Error == "" {
		t.Fatalf("turns = %+v, want the failed answer kept and two new turns", th.Turns)
	}
}

func TestRetryOfTheFirstQuestion(t *testing.T) {
	a, saved := retryFixture(t)
	saved.Turns = []Turn{{Role: "user", Content: "这段在讲什么？"}, {Role: "assistant", Error: "timeout"}}
	if err := a.store(saved.PaperID, []Thread{saved}); err != nil {
		t.Fatal(err)
	}
	m := newMock(t, answer("在讲 Algorithm 1。", 5))
	th, err := askMock(a, m, Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "这段在讲什么？", Retry: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(th.Turns) != 2 || th.Turns[1].Content != "在讲 Algorithm 1。" {
		t.Fatalf("turns = %+v", th.Turns)
	}
	// The first question goes with the paper's context, as before.
	msgs := m.requests()[0]["messages"].([]any)
	if len(msgs) != 2 || msgs[1].(map[string]any)["content"] != saved.Prompt {
		t.Errorf("messages = %v", msgs)
	}
}

func TestFailedAnswerIsSavedAndSaysSo(t *testing.T) {
	a, saved := retryFixture(t)
	m := newMock(t, refuse(500, `{"error":{"message":"upstream down"}}`))
	th, err := askMock(a, m, Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "再详细一点？", Retry: true})
	var se *SavedError
	if !errors.As(err, &se) {
		t.Fatalf("err = %v, want a *SavedError", err)
	}
	if len(th.Turns) != 4 || last(th).Error == "" {
		t.Fatalf("turns = %+v, want the new failure in place of the old", th.Turns)
	}
	if stored, _ := a.Thread(saved.PaperID, saved.ID); len(stored.Turns) != 4 || last(stored).Error != last(th).Error {
		t.Errorf("saved %+v", stored.Turns)
	}
}
