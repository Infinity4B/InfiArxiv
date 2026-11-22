package translate

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infiarxiv/internal/llm"
)

// TestEstimate: a paper is estimated in full, or with resume only for the
// paragraph its translation lacks, priced with the model's price when it
// has one.
func TestEstimate(t *testing.T) {
	f := newResumeFixture(t)
	full, err := f.q.Estimate(f.paperID, false)
	if err != nil {
		t.Fatal(err)
	}
	if full.Blocks != 3 || full.Batches != 1 || full.InputTokens <= 0 || full.OutputTokens <= 0 {
		t.Fatalf("full = %+v", full)
	}
	if full.Cost != 0 || full.Currency != "" {
		t.Errorf("priced without a price: %+v", full)
	}

	f.translated(t)
	rest, err := f.q.Estimate(f.paperID, true)
	if err != nil {
		t.Fatal(err)
	}
	if rest.Blocks != 1 || rest.OutputTokens >= full.OutputTokens {
		t.Fatalf("resume = %+v, want only paragraph 1 (full %+v)", rest, full)
	}
	if again, _ := f.q.Estimate(f.paperID, false); again != full {
		t.Errorf("a new translation is estimated as %+v, want %+v", again, full)
	}

	s := f.q.settings.Get().Translation
	if err := f.q.settings.SavePrice(s.ProviderID, s.Model, llm.Price{Input: 1, Output: 2, Currency: "USD"}); err != nil {
		t.Fatal(err)
	}
	priced, _ := f.q.Estimate(f.paperID, false)
	if priced.Currency != "USD" || priced.Cost <= 0 || priced.InputTokens != full.InputTokens {
		t.Errorf("priced = %+v", priced)
	}
}

// TestTaskKeepsEstimate: a task tells its estimate as it is queued and
// keeps it next to its usage, and the log compares the two.
func TestTaskKeepsEstimate(t *testing.T) {
	f := newResumeFixture(t)
	f.q.Start()
	task, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if task.Estimate == nil || task.Estimate.Blocks != 3 {
		t.Fatalf("queued task estimate = %+v", task.Estimate)
	}
	done := f.wait(t, task.ID)
	if done.Status != StatusCompleted || done.Estimate == nil || done.Usage == nil {
		t.Fatalf("done = %+v", done)
	}
	log, err := os.ReadFile(filepath.Join(f.q.logs, f.paperID+".log"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"预计：1 批（3 段）", "本次用量与预计对比：输入 10 / 预计"} {
		if !strings.Contains(string(log), want) {
			t.Errorf("log lacks %q:\n%s", want, log)
		}
	}
}
