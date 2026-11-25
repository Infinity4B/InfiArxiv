package translate

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infiarxiv/internal/engine"
	"infiarxiv/internal/llm"
)

// TestEstimate: a paper is estimated in full, or with resume only for the
// paragraph its translation lacks, priced with the model's price when it
// has one.
func TestEstimate(t *testing.T) {
	f := newResumeFixture(t)
	full, err := f.q.Estimate(f.paperID, false, false)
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
	rest, err := f.q.Estimate(f.paperID, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if rest.Blocks != 1 || rest.OutputTokens >= full.OutputTokens {
		t.Fatalf("resume = %+v, want only paragraph 1 (full %+v)", rest, full)
	}
	if again, _ := f.q.Estimate(f.paperID, false, false); again != full {
		t.Errorf("a new translation is estimated as %+v, want %+v", again, full)
	}

	s := f.q.settings.Get().Translation
	if err := f.q.settings.SavePrice(s.ProviderID, s.Model, llm.Price{Input: 1, Output: 2, Currency: "USD"}); err != nil {
		t.Fatal(err)
	}
	priced, _ := f.q.Estimate(f.paperID, false, false)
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

// TestEstimateAppendixDiffAndInheritance: Estimate differs with appendix=false
// vs appendix=true (both full and resume), and inherits prev.Appendix=true
// when the global default switch is off.
func TestEstimateAppendixDiffAndInheritance(t *testing.T) {
	f := newResumeFixture(t)
	layout := appendixTestLayout()
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}

	// Global Appendix=false, no prior result: full without vs with appendix.
	bodyOnly, err := f.q.Estimate(f.paperID, false, false)
	if err != nil {
		t.Fatal(err)
	}
	withApp, err := f.q.Estimate(f.paperID, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if bodyOnly.Blocks != 2 || withApp.Blocks != 4 || withApp.OutputTokens <= bodyOnly.OutputTokens {
		t.Fatalf("bodyOnly = %+v, withApp = %+v; want 2 vs 4 blocks", bodyOnly, withApp)
	}

	// Body translated (Appendix=false): resume(false) is 0, resume(true) is 2 appendix blocks.
	res := &engine.Result{
		Language:   "zh-Hans",
		Model:      f.model,
		LayoutHash: layout.Hash(),
		Items:      map[int]string{0: "译0", 1: "译1"},
		Complete:   true,
	}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	if est, _ := f.q.Estimate(f.paperID, true, false); est.Blocks != 0 {
		t.Fatalf("resume without appendix = %+v, want 0", est)
	}
	appOnly, err := f.q.Estimate(f.paperID, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if appOnly.Blocks != 2 {
		t.Fatalf("resume with appendix = %+v, want 2 appendix blocks", appOnly)
	}

	// Once res.Appendix=true with a failed appendix block (id=3), even with
	// appendix=false and global Appendix=false, Estimate includes it.
	res.Appendix = true
	res.Items[2] = "译2"
	res.Failed = []int{3}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	inheritedResume, err := f.q.Estimate(f.paperID, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if inheritedResume.Blocks != 1 {
		t.Fatalf("inherited resume estimate = %+v, want 1 missing appendix block", inheritedResume)
	}
	inheritedFull, err := f.q.Estimate(f.paperID, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if inheritedFull.Blocks != 4 {
		t.Fatalf("inherited full (retranslate) estimate = %+v, want 4 blocks", inheritedFull)
	}
}

// TestEstimateResumeAfterModelSwitch: switching provider/model keeps resume
// estimates scoped to only the missing paragraphs (both failed blocks and
// appendix blocks), priced with the new model's price; an incompatible
// non-empty old translation yields a zero resume estimate.
func TestEstimateResumeAfterModelSwitch(t *testing.T) {
	f := newResumeFixture(t)
	f.translated(t) // Model "Mock · m", items 0 & 2 done, item 1 failed

	// Switch to a different provider and model with a price configured.
	f.switchModel(t, "ProviderB", "model-b")
	s := f.q.settings.Get().Translation
	if err := f.q.settings.SavePrice(s.ProviderID, s.Model, llm.Price{Input: 2, Output: 4, Currency: "USD"}); err != nil {
		t.Fatal(err)
	}
	full, err := f.q.Estimate(f.paperID, false, false)
	if err != nil {
		t.Fatal(err)
	}
	rest, err := f.q.Estimate(f.paperID, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if rest.Blocks != 1 || rest.Currency != "USD" || rest.Cost <= 0 || rest.Cost >= full.Cost {
		t.Fatalf("resume estimate after model switch = %+v (full %+v), want 1 block priced in USD", rest, full)
	}

	// Appendix estimate after model switch: body translated by model A, estimate
	// for TranslateAppendix (resume=true, appendix=true) only counts the 2 appendix blocks.
	layout := appendixTestLayout()
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	bodyRes := &engine.Result{
		Language:   "zh-Hans",
		Model:      "Mock · model-a",
		LayoutHash: layout.Hash(),
		Items:      map[int]string{0: "译0", 1: "译1"},
		Complete:   true,
	}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), bodyRes); err != nil {
		t.Fatal(err)
	}
	appEst, err := f.q.Estimate(f.paperID, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if appEst.Blocks != 2 || appEst.Currency != "USD" || appEst.Cost <= 0 {
		t.Fatalf("appendix resume estimate after model switch = %+v, want 2 appendix blocks", appEst)
	}

	// Incompatible non-empty old result: resume estimate is zero, full estimate still counts all.
	bodyRes.LayoutHash = "older-layout-hash"
	if err := engine.SaveResult(f.lib.Dir(f.paperID), bodyRes); err != nil {
		t.Fatal(err)
	}
	incompat, err := f.q.Estimate(f.paperID, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if incompat != (engine.Estimate{}) {
		t.Fatalf("resume estimate for incompatible layout = %+v, want zero", incompat)
	}
	retrans, err := f.q.Estimate(f.paperID, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if retrans.Blocks != 2 {
		t.Fatalf("full estimate for incompatible layout = %+v, want 2 body blocks", retrans)
	}
}
