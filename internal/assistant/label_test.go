package assistant

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infiarxiv/internal/arxiv"
)

const explain = "请解释这段内容的含义，以及它在论文论证中的作用。"

func TestQuickActionKeepsItsLabel(t *testing.T) {
	a, saved := retryFixture(t)
	pdf := filepath.Join(t.TempDir(), "paper.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := a.lib.AddArxiv(arxiv.Paper{ID: "2306.14048", Title: "A paper"}, pdf)
	if err != nil {
		t.Fatal(err)
	}
	m := newMock(t, answer("它说明了……", 10))
	th, err := askMock(a, m, Request{
		PaperID: p.ID, Sel: Selection{Text: "Algorithm 1 sorts.", Page: 3, View: "original"},
		Question: explain, Label: " 解释这段 ",
	})
	if err != nil {
		t.Fatal(err)
	}
	if q := th.Turns[0]; q.Content != explain || q.Label != "解释这段" {
		t.Errorf("question turn = %+v, want the whole question and its label", q)
	}
	// The model gets the whole question, not the label.
	msgs := m.requests()[0]["messages"].([]any)
	if got := msgs[len(msgs)-1].(map[string]any)["content"].(string); !strings.Contains(got, "<question>"+explain+"</question>") {
		t.Errorf("sent %q", got)
	}
	stored, err := a.Thread(p.ID, th.ID)
	if err != nil || stored.Turns[0].Label != "解释这段" {
		t.Errorf("saved %+v, %v", stored.Turns, err)
	}
	// Typed questions have no label.
	if _, err := askMock(a, newMock(t, answer("好", 1)), Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: "还有呢？"}); err != nil {
		t.Fatal(err)
	}
	if stored, _ := a.Thread(saved.PaperID, saved.ID); stored.Turns[len(stored.Turns)-2].Label != "" {
		t.Errorf("typed question saved with label %q", stored.Turns[len(stored.Turns)-2].Label)
	}
}

func TestRetryOfAQuickActionMatchesItsQuestion(t *testing.T) {
	a, saved := retryFixture(t)
	saved.Turns = []Turn{{Role: "user", Content: explain, Label: "解释这段"}, {Role: "assistant", Error: "timeout"}}
	if err := a.store(saved.PaperID, []Thread{saved}); err != nil {
		t.Fatal(err)
	}
	m := newMock(t, answer("它说明了……", 5))
	th, err := askMock(a, m, Request{PaperID: saved.PaperID, ThreadID: saved.ID, Question: explain, Label: "解释这段", Retry: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(th.Turns) != 2 || th.Turns[0].Label != "解释这段" || th.Turns[1].Error != "" {
		t.Fatalf("turns = %+v, want the labeled question once with its new answer", th.Turns)
	}
}
