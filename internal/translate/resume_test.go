package translate

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"infiarxiv/internal/engine"
	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
	"infiarxiv/internal/store"
)

var segIn = regexp.MustCompile(`<seg id="(\d+)"[^>]*>(.*?)</seg>`)

// resumeFixture is a library with one paper of three paragraphs, and
// settings that translate it with a mock model, which answers each
// segment with "译" + its text and records the segments it was sent.
type resumeFixture struct {
	q       *Queue
	lib     *library.Library
	paperID string
	model   string
	mu      sync.Mutex
	asked   []string
}

func newResumeFixture(t *testing.T) *resumeFixture {
	t.Helper()
	f := &resumeFixture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct{ Role, Content string } `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		var out strings.Builder
		for _, m := range segIn.FindAllStringSubmatch(req.Messages[len(req.Messages)-1].Content, -1) {
			f.mu.Lock()
			f.asked = append(f.asked, m[1])
			f.mu.Unlock()
			fmt.Fprintf(&out, "<seg id=\"%s\">译%s</seg>\n", m[1], m[2])
		}
		w.Header().Set("Content-Type", "text/event-stream")
		d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": out.String()}}}})
		fmt.Fprintf(w, "data: %s\n\n", d)
		fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":10}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)

	dir := t.TempDir()
	keys := stuckKeys{release: make(chan struct{})}
	close(keys.release)
	st, err := store.Open(filepath.Join(dir, "settings.json"), keys)
	if err != nil {
		t.Fatal(err)
	}
	prov, err := st.SaveProvider(store.Provider{Name: "Mock", Format: llm.FormatOpenAI, BaseURL: srv.URL}, "key", false)
	if err != nil {
		t.Fatal(err)
	}
	ts := st.Get().Translation
	ts.ProviderID, ts.Model, ts.TargetLanguage, ts.Concurrency = prov.ID, "m", "zh-Hans", 1
	if err := st.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	f.model = "Mock · m"

	f.lib, err = library.Open(filepath.Join(dir, "lib"))
	if err != nil {
		t.Fatal(err)
	}
	pdf := filepath.Join(dir, "paper.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := f.lib.Import(pdf)
	if err != nil {
		t.Fatal(err)
	}
	f.paperID = p.ID
	layout := &engine.Layout{Version: engine.LayoutVersion, Pages: []engine.Page{{W: 612, H: 792}}}
	for i := range 3 {
		layout.Blocks = append(layout.Blocks, engine.Block{ID: i, Page: 1, Kind: "text", X: 72, Y: float64(100 + 100*i), W: 400, H: 60,
			Text: fmt.Sprintf("Paragraph %d says something about attention.", i)})
	}
	if err := engine.SaveLayout(f.lib.Dir(p.ID), layout); err != nil {
		t.Fatal(err)
	}
	f.q, err = NewQueue(filepath.Join(dir, "tasks.json"), filepath.Join(dir, "logs"), st, f.lib)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// translated saves a translation of the paper with paragraph 1 left out.
func (f *resumeFixture) translated(t *testing.T) {
	t.Helper()
	l := engine.LoadLayout(f.lib.Dir(f.paperID))
	res := &engine.Result{Language: "zh-Hans", Model: f.model, LayoutHash: l.Hash(),
		Items: map[int]string{0: "已有 0", 2: "已有 2"}, Failed: []int{1}, Complete: true}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
}

// wait returns the task once it is done.
func (f *resumeFixture) wait(t *testing.T, id string) Task {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		for _, task := range f.q.List() {
			if task.ID == id && !task.Status.active() {
				return task
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the task did not finish")
	return Task{}
}

// TestResumeWithoutTaskTranslatesOnlyMissing: 补译 with the task that made
// the translation cleared from the list still translates only the
// paragraph left untranslated, and the translation no longer lists it as
// failed.
func TestResumeWithoutTaskTranslatesOnlyMissing(t *testing.T) {
	f := newResumeFixture(t)
	f.translated(t)
	f.q.Start()
	task, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "1" {
		t.Errorf("asked to translate %q, want only paragraph 1", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || res.Items[0] != "已有 0" || res.Items[2] != "已有 2" || !strings.HasPrefix(res.Items[1], "译") {
		t.Fatalf("items = %v", res)
	}
	if len(res.Failed) != 0 || !res.Complete {
		t.Errorf("failed %v, complete %v", res.Failed, res.Complete)
	}
	p, _ := f.lib.Get(f.paperID)
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Partial || tr.Review {
		t.Errorf("translation = %+v, want complete without review", tr)
	}
}

// TestResumeRetriesTheLastTask: with the task still listed, it is queued
// again rather than another added; one under way is not doubled.
func TestResumeRetriesTheLastTask(t *testing.T) {
	f := newResumeFixture(t)
	f.q.tasks = []*Task{
		{ID: "old", PaperID: f.paperID, Target: "zh-Hans", Status: StatusCompleted},
		{ID: "review", PaperID: f.paperID, Target: "zh-Hans", Status: StatusReview},
		{ID: "other", PaperID: f.paperID, Target: "en", Status: StatusReview},
	}
	task, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if task.ID != "review" || task.Status != StatusQueued || len(f.q.tasks) != 3 || !f.q.tasks[1].resume {
		t.Fatalf("task %+v, %d tasks", task, len(f.q.tasks))
	}
	if _, err := f.q.Resume(f.paperID, 0); err == nil {
		t.Error("resumed a paper whose translation is queued")
	}
}

// TestAddStartsOver: a new translation does not keep the old one's
// paragraphs.
func TestAddStartsOver(t *testing.T) {
	f := newResumeFixture(t)
	f.translated(t)
	f.q.Start()
	task, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.wait(t, task.ID)
	f.mu.Lock()
	defer f.mu.Unlock()
	if strings.Join(f.asked, ",") != "0,1,2" {
		t.Errorf("asked to translate %v, want all", f.asked)
	}
}

// TestResumeTranslatesOnlyAppendixWhenEnabledLater: a paper translated with
// Appendix=false leaves appendix blocks untranslated; turning Appendix=true
// later and calling Resume translates only the appendix blocks, keeping
// existing body translations untouched.
func TestResumeTranslatesOnlyAppendixWhenEnabledLater(t *testing.T) {
	f := newResumeFixture(t)
	layout := &engine.Layout{
		Version: engine.LayoutVersion,
		Pages:   []engine.Page{{W: 612, H: 792}},
		Blocks: []engine.Block{
			{ID: 0, Page: 1, Kind: "text", X: 72, Y: 100, W: 400, H: 60, Text: "Body paragraph zero about attention."},
			{ID: 1, Page: 1, Kind: "text", X: 72, Y: 200, W: 400, H: 60, Text: "Body paragraph one about results."},
			{ID: 2, Page: 1, Kind: "heading", X: 72, Y: 300, W: 400, H: 30, Text: "Appendix A", Appendix: true},
			{ID: 3, Page: 1, Kind: "text", X: 72, Y: 350, W: 400, H: 60, Text: "Detailed proof in the appendix.", Appendix: true},
		},
	}
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	f.q.Start()

	// First run with default Appendix=false.
	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t1.ID); done.Status != StatusCompleted {
		t.Fatalf("first run status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	firstAsked := strings.Join(f.asked, ",")
	f.asked = nil
	f.mu.Unlock()
	if firstAsked != "0,1" {
		t.Fatalf("first run asked %q, want 0,1", firstAsked)
	}

	// Enable Appendix in settings and check estimate + Resume.
	ts := f.q.settings.Get().Translation
	ts.Appendix = true
	if err := f.q.settings.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	est, err := f.q.Estimate(f.paperID, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if est.Blocks != 2 {
		t.Fatalf("resume estimate blocks = %d, want 2 (only appendix)", est.Blocks)
	}
	t2, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t2.ID); done.Status != StatusCompleted {
		t.Fatalf("second run status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	secondAsked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if secondAsked != "2,3" {
		t.Fatalf("second run asked %q, want 2,3", secondAsked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || len(res.Items) != 4 {
		t.Fatalf("final items = %v, want 4", res)
	}
	if !res.Appendix {
		t.Error("res.Appendix = false after translating with global Appendix=true, want true")
	}
}

func appendixTestLayout() *engine.Layout {
	return &engine.Layout{
		Version: engine.LayoutVersion,
		Pages:   []engine.Page{{W: 612, H: 792}},
		Blocks: []engine.Block{
			{ID: 0, Page: 1, Kind: "text", X: 72, Y: 100, W: 400, H: 60, Text: "Body paragraph zero about attention."},
			{ID: 1, Page: 1, Kind: "text", X: 72, Y: 200, W: 400, H: 60, Text: "Body paragraph one about results."},
			{ID: 2, Page: 1, Kind: "heading", X: 72, Y: 300, W: 400, H: 30, Text: "Appendix A", Appendix: true},
			{ID: 3, Page: 1, Kind: "text", X: 72, Y: 350, W: 400, H: 60, Text: "Detailed proof in the appendix.", Appendix: true},
		},
	}
}

// TestTranslateAppendixOnlySendsAppendixAndPersistsChoice: with global
// Appendix=false, TranslateAppendix sends only the appendix blocks, keeps
// existing body translations untouched, writes res.Appendix=true, and later
// Resume (with global Appendix still false) still fills failed appendix blocks.
func TestTranslateAppendixOnlySendsAppendixAndPersistsChoice(t *testing.T) {
	f := newResumeFixture(t)
	layout := appendixTestLayout()
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	f.q.Start()

	// Step 1: initial translation with global Appendix=false.
	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t1.ID); done.Status != StatusCompleted {
		t.Fatalf("first run status %s: %s", done.Status, done.Message)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || res.Appendix || len(res.Items) != 2 {
		t.Fatalf("after first run: %+v", res)
	}
	// Mark body item 0 with sentinel to ensure TranslateAppendix does not overwrite it.
	res.Items[0] = "保留的正文译文0"
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.asked = nil
	f.mu.Unlock()

	// Step 2: TranslateAppendix with global Appendix still false.
	t2, err := f.q.TranslateAppendix(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !t2.Appendix {
		t.Error("TranslateAppendix task should have Appendix=true")
	}
	if done := f.wait(t, t2.ID); done.Status != StatusCompleted {
		t.Fatalf("appendix run status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.asked = nil
	f.mu.Unlock()
	if asked != "2,3" {
		t.Fatalf("TranslateAppendix asked %q, want 2,3", asked)
	}
	res = engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix || res.Items[0] != "保留的正文译文0" || len(res.Items) != 4 {
		t.Fatalf("after TranslateAppendix: %+v", res)
	}

	// Step 3: simulate a failed appendix block (id=3) while global Appendix is false.
	// Resume must still translate block 3 because res.Appendix is true.
	delete(res.Items, 3)
	res.Failed = []int{3}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	t3, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t3.ID); done.Status != StatusCompleted {
		t.Fatalf("resume run status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	askedResume := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if askedResume != "3" {
		t.Fatalf("Resume after res.Appendix=true asked %q, want 3", askedResume)
	}
	res = engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix || len(res.Items) != 4 {
		t.Fatalf("after Resume: %+v", res)
	}
}

// TestTranslateAppendixWithoutExistingTranslation: when a paper has no
// translation yet, TranslateAppendix translates the whole paper including
// its appendix and records res.Appendix=true.
func TestTranslateAppendixWithoutExistingTranslation(t *testing.T) {
	f := newResumeFixture(t)
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), appendixTestLayout()); err != nil {
		t.Fatal(err)
	}
	f.q.Start()
	task, err := f.q.TranslateAppendix(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !task.Appendix {
		t.Error("task.Appendix = false, want true")
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "0,1,2,3" {
		t.Fatalf("asked %q, want 0,1,2,3", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix || len(res.Items) != 4 {
		t.Fatalf("result = %+v, want Appendix=true with 4 items", res)
	}
}

// TestTranslateAppendixRetriesExistingTaskAndSetsAppendix: when a retryable
// task exists for the paper, TranslateAppendix reuses it, sets Appendix=true,
// and rejects a duplicate while active.
func TestTranslateAppendixRetriesExistingTaskAndSetsAppendix(t *testing.T) {
	f := newResumeFixture(t)
	f.q.tasks = []*Task{
		{ID: "interrupted", PaperID: f.paperID, Target: "zh-Hans", Status: StatusInterrupted, Appendix: false},
	}
	task, err := f.q.TranslateAppendix(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if task.ID != "interrupted" || !task.Appendix || task.Status != StatusQueued || len(f.q.tasks) != 1 || !f.q.tasks[0].resume {
		t.Fatalf("task = %+v, tasks = %d", task, len(f.q.tasks))
	}
	if _, err := f.q.TranslateAppendix(f.paperID, 0); err == nil {
		t.Error("expected error when same-language task is already active")
	}
}

// TestRetryKeepsTaskAppendixAcrossReload: a task with Appendix=true keeps
// Appendix=true across persistence and Retry even when global Appendix=false.
func TestRetryKeepsTaskAppendixAcrossReload(t *testing.T) {
	f := newResumeFixture(t)
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), appendixTestLayout()); err != nil {
		t.Fatal(err)
	}
	// Persist an interrupted task that had Appendix=true, with no saved result yet.
	f.q.tasks = []*Task{
		{ID: "app-task", PaperID: f.paperID, Source: "auto", Target: "zh-Hans", Status: StatusInterrupted, Appendix: true},
	}
	f.q.mu.Lock()
	f.q.persistLocked()
	f.q.mu.Unlock()

	reloaded, err := NewQueue(f.q.path, f.q.logs, f.q.settings, f.lib)
	if err != nil {
		t.Fatal(err)
	}
	f.q = reloaded
	f.q.Start()
	if err := f.q.Retry("app-task"); err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, "app-task"); done.Status != StatusCompleted || !done.Appendix {
		t.Fatalf("retried task = %+v, want completed with Appendix=true", done)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "0,1,2,3" {
		t.Fatalf("retried task asked %q, want 0,1,2,3", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix {
		t.Fatalf("result = %+v, want Appendix=true", res)
	}
}

// TestRetranslateInheritsAppendix: calling Add (重新翻译) on a paper whose
// previous translation had Appendix=true keeps translating the appendix even
// when global Appendix=false (including when the layout changed).
func TestRetranslateInheritsAppendix(t *testing.T) {
	f := newResumeFixture(t)
	layout := appendixTestLayout()
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	// Seed a previous translation with Appendix=true (even with an older layout hash).
	old := &engine.Result{
		Language:   "zh-Hans",
		Model:      f.model,
		LayoutHash: "older-layout-hash",
		Items:      map[int]string{0: "旧译0"},
		Complete:   true,
		Appendix:   true,
	}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), old); err != nil {
		t.Fatal(err)
	}
	f.q.Start()
	task, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("retranslate status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "0,1,2,3" {
		t.Fatalf("retranslate asked %q, want 0,1,2,3 (inheriting Appendix=true)", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix || len(res.Items) != 4 {
		t.Fatalf("retranslated result = %+v, want Appendix=true with 4 items", res)
	}
}

// TestGlobalAppendixOnThenOffKeepsResumingAppendix: a paper translated while
// global Appendix=true writes res.Appendix=true, so turning global Appendix
// off later still lets Resume translate failed appendix blocks.
func TestGlobalAppendixOnThenOffKeepsResumingAppendix(t *testing.T) {
	f := newResumeFixture(t)
	layout := appendixTestLayout()
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	ts := f.q.settings.Get().Translation
	ts.Appendix = true
	if err := f.q.settings.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	f.q.Start()
	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t1.ID); done.Status != StatusCompleted {
		t.Fatalf("first run status %s: %s", done.Status, done.Message)
	}

	// Turn global Appendix back off and drop one appendix block to simulate failure.
	ts.Appendix = false
	if err := f.q.settings.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || !res.Appendix {
		t.Fatalf("expected res.Appendix=true, got %+v", res)
	}
	delete(res.Items, 2)
	res.Failed = []int{2}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.asked = nil
	f.mu.Unlock()

	t2, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t2.ID); done.Status != StatusCompleted {
		t.Fatalf("resume status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "2" {
		t.Fatalf("resume asked %q, want 2", asked)
	}
}
