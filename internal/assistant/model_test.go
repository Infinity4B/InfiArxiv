package assistant

import (
	"context"
	"os"
	"testing"

	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
)

func TestResolveModel(t *testing.T) {
	def := Choice{ProviderID: "pdef", Model: "default-model"}
	known := func(id string) bool { return id == "pdef" || id == "p1" || id == "p2" }
	thread := &Thread{ProviderID: "p1", Model: "thread-model"}
	cases := []struct {
		name   string
		req    Request
		thread *Thread
		want   Choice
	}{
		{"new thread uses the settings", Request{}, nil, def},
		{"request wins over the settings", Request{ProviderID: "p2", Model: "picked"}, nil, Choice{"p2", "picked"}},
		{"request wins over the thread", Request{ProviderID: "p2", Model: "picked"}, thread, Choice{"p2", "picked"}},
		{"request model is trimmed", Request{ProviderID: "p2", Model: "  picked "}, nil, Choice{"p2", "picked"}},
		{"thread keeps its model", Request{}, thread, Choice{"p1", "thread-model"}},
		{"request without a provider is ignored", Request{Model: "picked"}, thread, Choice{"p1", "thread-model"}},
		{"request without a model is ignored", Request{ProviderID: "p2", Model: " "}, nil, def},
		{"request with a removed provider is ignored", Request{ProviderID: "gone", Model: "picked"}, thread, Choice{"p1", "thread-model"}},
		{"old thread without a provider uses the settings", Request{}, &Thread{Model: "old-model"}, def},
		{"thread with a removed provider uses the settings", Request{}, &Thread{ProviderID: "gone", Model: "x"}, def},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ResolveModel(c.req, c.thread, def, known); got != c.want {
				t.Errorf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

// An old threads.json, written before threads kept their provider and
// answers their model.
const oldThreads = `[
  {
    "id": "t1",
    "paperId": "2306.14048",
    "selection": {"text": "", "page": 1, "view": "original", "before": "", "after": ""},
    "model": "old-model",
    "turns": [
      {"role": "user", "content": "这段在讲什么？", "at": "2026-11-01T10:00:00Z"},
      {"role": "assistant", "content": "在讲 Algorithm 1。", "at": "2026-11-01T10:00:05Z",
       "usage": {"requests": 1, "inputTokens": 900, "outputTokens": 120}}
    ],
    "createdAt": "2026-11-01T10:00:00Z",
    "updatedAt": "2026-11-01T10:00:05Z",
    "prompt": "<paper_text>…</paper_text> 这段在讲什么？",
    "system": "You explain papers."
  }
]`

func TestAskSwitchesTheModelOfAnOldThread(t *testing.T) {
	lib, err := library.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := New(lib, t.TempDir())
	const paper = "2306.14048"
	if err := os.MkdirAll(a.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ConversationFile(a.dir, paper), []byte(oldThreads), 0o600); err != nil {
		t.Fatal(err)
	}

	old, err := a.Thread(paper, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if old.ProviderID != "" || old.Model != "old-model" || old.Turns[1].Model != "" {
		t.Fatalf("old thread loaded as %+v", old)
	}
	// Continuing without a choice falls back to the settings' model.
	def := Choice{ProviderID: "pdef", Model: "default-model"}
	all := func(string) bool { return true }
	if got := ResolveModel(Request{ThreadID: "t1"}, &old, def, all); got != def {
		t.Fatalf("old thread resolved to %+v, want the settings' %+v", got, def)
	}

	// The user picks another model in the thread.
	m := newMock(t, answer("用新模型回答。", 200))
	req := Request{PaperID: paper, ThreadID: "t1", Question: "再详细一点？", ProviderID: "p2", Model: "model-b"}
	picked := ResolveModel(req, &old, def, all)
	price := llm.Price{Input: 2, Output: 8, Currency: "CNY"}
	ep := llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: m.URL}
	th, err := a.Ask(context.Background(), ep, picked, 4096, "service-default", price, Options{}, req, func(string) error { return nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := m.requests()[0]["model"]; got != "model-b" {
		t.Errorf("request went to model %v, want model-b", got)
	}
	if th.ProviderID != "p2" || th.Model != "model-b" {
		t.Errorf("thread keeps %s/%s, want p2/model-b", th.ProviderID, th.Model)
	}
	ans := last(th)
	if ans.Model != "model-b" {
		t.Errorf("answer model %q, want model-b", ans.Model)
	}
	// 1000 input tokens at ¥2/M and 200 output at ¥8/M.
	if ans.Usage == nil || ans.Usage.Cost < 0.0035 || ans.Usage.Cost > 0.0037 || ans.Usage.Currency != "CNY" {
		t.Errorf("answer usage %+v, want ¥0.0036 by model-b's price", ans.Usage)
	}

	// The choice is saved: continuing the thread later keeps model-b.
	saved, err := a.Thread(paper, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if got := ResolveModel(Request{ThreadID: "t1"}, &saved, def, all); got != (Choice{"p2", "model-b"}) {
		t.Errorf("saved thread resolved to %+v, want p2/model-b", got)
	}
	if saved.Turns[1].Model != "" || saved.Turns[3].Model != "model-b" {
		t.Errorf("turn models %q, %q; want the old answer unmarked and the new one model-b", saved.Turns[1].Model, saved.Turns[3].Model)
	}
}
