package translate

import (
	"bytes"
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
	q         *Queue
	lib       *library.Library
	paperID   string
	model     string
	serverURL string
	mu        sync.Mutex
	asked     []string
	// prefix, when non-nil, formats the reply prefix for a model name.
	prefix func(model string) string
	// onRequest, when non-nil, runs before writing the response for each request.
	onRequest func(r *http.Request, model string, ids []string)
}

func newResumeFixture(t *testing.T) *resumeFixture {
	t.Helper()
	f := &resumeFixture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model    string                           `json:"model"`
			Messages []struct{ Role, Content string } `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		matches := segIn.FindAllStringSubmatch(req.Messages[len(req.Messages)-1].Content, -1)
		ids := make([]string, 0, len(matches))
		for _, m := range matches {
			ids = append(ids, m[1])
		}
		f.mu.Lock()
		onReq := f.onRequest
		pfxFn := f.prefix
		f.mu.Unlock()
		if onReq != nil {
			onReq(r, req.Model, ids)
			if r.Context().Err() != nil {
				return
			}
		}
		pfx := "译"
		if pfxFn != nil {
			pfx = pfxFn(req.Model)
		}
		var out strings.Builder
		for _, m := range matches {
			f.mu.Lock()
			f.asked = append(f.asked, m[1])
			f.mu.Unlock()
			fmt.Fprintf(&out, "<seg id=\"%s\">%s%s</seg>\n", m[1], pfx, m[2])
		}
		w.Header().Set("Content-Type", "text/event-stream")
		d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": out.String()}}}})
		fmt.Fprintf(w, "data: %s\n\n", d)
		fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":10}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	f.serverURL = srv.URL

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

// switchModel changes the active translation provider/model in settings and
// returns the combined "Provider · model" label.
func (f *resumeFixture) switchModel(t *testing.T, providerName, modelName string) string {
	t.Helper()
	ts := f.q.settings.Get().Translation
	if providerName != "" {
		prov, err := f.q.settings.SaveProvider(store.Provider{Name: providerName, Format: llm.FormatOpenAI, BaseURL: f.serverURL}, "key", false)
		if err != nil {
			t.Fatal(err)
		}
		ts.ProviderID = prov.ID
	} else {
		for _, p := range f.q.settings.Get().Providers {
			if p.ID == ts.ProviderID {
				providerName = p.Name
				break
			}
		}
	}
	ts.Model = modelName
	if err := f.q.settings.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	return providerName + " · " + modelName
}

// TestTranslateAppendixAfterModelSwitch: translating body with model A (without
// appendix), then switching to model B and calling TranslateAppendix only sends
// appendix blocks, preserves body translations verbatim, sets Model to B, and
// logs the carry-over note.
func TestTranslateAppendixAfterModelSwitch(t *testing.T) {
	f := newResumeFixture(t)
	f.prefix = func(m string) string { return fmt.Sprintf("译[%s] ", m) }
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), appendixTestLayout()); err != nil {
		t.Fatal(err)
	}
	modelA := f.switchModel(t, "", "model-a")
	f.q.Start()

	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t1.ID); done.Status != StatusCompleted {
		t.Fatalf("model A run status %s: %s", done.Status, done.Message)
	}
	resA := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if resA == nil || resA.Model != modelA || len(resA.Items) != 2 {
		t.Fatalf("after model A: %+v", resA)
	}
	body0, body1 := resA.Items[0], resA.Items[1]

	// Switch to a different provider and model B.
	modelB := f.switchModel(t, "ProviderB", "model-b")
	f.mu.Lock()
	f.asked = nil
	f.mu.Unlock()

	t2, err := f.q.TranslateAppendix(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t2.ID); done.Status != StatusCompleted {
		t.Fatalf("appendix run status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "2,3" {
		t.Fatalf("TranslateAppendix after model switch asked %q, want 2,3", asked)
	}
	resB := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if resB == nil || !resB.Appendix || !resB.Complete || len(resB.Items) != 4 {
		t.Fatalf("after TranslateAppendix: %+v", resB)
	}
	if resB.Items[0] != body0 || resB.Items[1] != body1 {
		t.Errorf("body translations changed: got (%q, %q), want (%q, %q)", resB.Items[0], resB.Items[1], body0, body1)
	}
	if !strings.HasPrefix(resB.Items[2], "译[model-b] ") || !strings.HasPrefix(resB.Items[3], "译[model-b] ") {
		t.Errorf("appendix items not translated by model B: %q, %q", resB.Items[2], resB.Items[3])
	}
	if resB.Model != modelB {
		t.Errorf("res.Model = %q, want %q", resB.Model, modelB)
	}
	p, err := f.lib.Get(f.paperID)
	if err != nil {
		t.Fatal(err)
	}
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Model != modelB {
		t.Errorf("library translation = %+v, want Model %q", tr, modelB)
	}
	logData, err := os.ReadFile(LogFile(f.q.logs, f.paperID))
	if err != nil {
		t.Fatal(err)
	}
	wantLog := fmt.Sprintf("沿用 %s 的 2 段译文，用 %s 补译", modelA, modelB)
	if !strings.Contains(string(logData), wantLog) {
		t.Errorf("log missing %q:\n%s", wantLog, logData)
	}
}

// TestResumeAfterModelSwitchOnlyTranslatesFailed: switching models before
// Resume only sends the failed paragraphs, preserves existing items, updates
// Model to the new model, and logs the carry-over note.
func TestResumeAfterModelSwitchOnlyTranslatesFailed(t *testing.T) {
	f := newResumeFixture(t)
	f.prefix = func(m string) string { return fmt.Sprintf("译[%s] ", m) }
	f.translated(t) // Items: 0="已有 0", 2="已有 2", Failed: [1], Model: "Mock · m"
	modelB := f.switchModel(t, "", "model-b")
	f.q.Start()

	task, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("resume status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "1" {
		t.Fatalf("Resume after model switch asked %q, want 1", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || res.Items[0] != "已有 0" || res.Items[2] != "已有 2" || !strings.HasPrefix(res.Items[1], "译[model-b] ") {
		t.Fatalf("items = %+v", res)
	}
	if res.Model != modelB || len(res.Failed) != 0 || !res.Complete {
		t.Errorf("result = %+v, want Model %q, no failed, complete", res, modelB)
	}
	p, _ := f.lib.Get(f.paperID)
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Model != modelB {
		t.Errorf("library translation = %+v, want Model %q", tr, modelB)
	}
	logData, err := os.ReadFile(LogFile(f.q.logs, f.paperID))
	if err != nil {
		t.Fatal(err)
	}
	wantLog := fmt.Sprintf("沿用 %s 的 2 段译文，用 %s 补译", f.model, modelB)
	if !strings.Contains(string(logData), wantLog) {
		t.Errorf("log missing %q:\n%s", wantLog, logData)
	}
}

// TestRetryCancelledTaskAfterModelSwitch: cancelling a translation partway
// through, switching to model B, and calling Retry keeps the paragraphs
// translated by model A and only sends the remaining ones to model B.
func TestRetryCancelledTaskAfterModelSwitch(t *testing.T) {
	f := newResumeFixture(t)
	f.prefix = func(m string) string { return fmt.Sprintf("译[%s] ", m) }
	// Use paragraphs long enough that BatchChars=1000 puts one block per batch,
	// so we can cancel cleanly after block 0 finishes.
	longText := strings.Repeat("Attention mechanisms allow modeling of dependencies without regard to distance. ", 10)
	layout := &engine.Layout{Version: engine.LayoutVersion, Pages: []engine.Page{{W: 612, H: 792}}}
	for i := range 3 {
		layout.Blocks = append(layout.Blocks, engine.Block{
			ID: i, Page: 1, Kind: "text", X: 72, Y: float64(100 + 100*i), W: 400, H: 60,
			Text: fmt.Sprintf("Paragraph %d: %s", i, longText),
		})
	}
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), layout); err != nil {
		t.Fatal(err)
	}
	ts := f.q.settings.Get().Translation
	ts.BatchChars = 1000
	ts.Concurrency = 1
	if err := f.q.settings.SaveTranslation(ts); err != nil {
		t.Fatal(err)
	}
	modelA := f.switchModel(t, "", "model-a")

	secondStarted := make(chan struct{})
	var taskID string
	f.onRequest = func(r *http.Request, _ string, ids []string) {
		if len(ids) == 1 && ids[0] == "1" {
			close(secondStarted)
			<-r.Context().Done()
		}
	}
	f.q.Start()
	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	taskID = t1.ID
	select {
	case <-secondStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("second batch never started")
	}
	f.q.Cancel(taskID)
	if done := f.wait(t, taskID); done.Status != StatusCancelled {
		t.Fatalf("after cancel: status %s (%s), want cancelled", done.Status, done.Message)
	}
	partial := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if partial == nil || !strings.HasPrefix(partial.Items[0], "译[model-a] ") || len(partial.Items) != 1 {
		t.Fatalf("partial result after cancel = %+v, want only block 0 by model A", partial)
	}
	kept0 := partial.Items[0]

	// Remove cancel hook, switch to model B, and Retry.
	f.mu.Lock()
	f.onRequest = nil
	f.asked = nil
	f.mu.Unlock()
	modelB := f.switchModel(t, "ProviderB", "model-b")

	if err := f.q.Retry(taskID); err != nil {
		t.Fatal(err)
	}
	done := f.wait(t, taskID)
	if done.Status != StatusCompleted || done.Model != modelB {
		t.Fatalf("retried task = %+v, want completed with model %q", done, modelB)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "1,2" {
		t.Fatalf("Retry after model switch asked %q, want 1,2", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || res.Items[0] != kept0 || !strings.HasPrefix(res.Items[1], "译[model-b] ") || !strings.HasPrefix(res.Items[2], "译[model-b] ") {
		t.Fatalf("final result = %+v", res)
	}
	if res.Model != modelB {
		t.Errorf("res.Model = %q, want %q", res.Model, modelB)
	}
	p, _ := f.lib.Get(f.paperID)
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Model != modelB {
		t.Errorf("library translation = %+v, want Model %q", tr, modelB)
	}
	logData, err := os.ReadFile(LogFile(f.q.logs, f.paperID))
	if err != nil {
		t.Fatal(err)
	}
	wantLog := fmt.Sprintf("沿用 %s 的 1 段译文，用 %s 补译", modelA, modelB)
	if !strings.Contains(string(logData), wantLog) {
		t.Errorf("log missing %q:\n%s", wantLog, logData)
	}
}

// TestResumeIncompatibleLayoutHashPreservesFile: when a non-empty saved
// translation has a different LayoutHash, Resume/TranslateAppendix/Retry fail
// with the outdated-layout message and leave translation.<lang>.json byte-for-byte
// untouched without sending any requests.
func TestResumeIncompatibleLayoutHashPreservesFile(t *testing.T) {
	f := newResumeFixture(t)
	old := &engine.Result{
		Language:   "zh-Hans",
		Model:      f.model,
		LayoutHash: "older-layout-hash",
		Items:      map[int]string{0: "旧版译文 0", 1: "旧版译文 1"},
		Complete:   true,
	}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), old); err != nil {
		t.Fatal(err)
	}
	if _, err := f.lib.SetTranslation(f.paperID, library.Translation{
		Language: "zh-Hans", Model: f.model, Message: "已完成 2 段", CreatedAt: time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	resPath := filepath.Join(f.lib.Dir(f.paperID), engine.ResultFile("zh-Hans"))
	beforeBytes, err := os.ReadFile(resPath)
	if err != nil {
		t.Fatal(err)
	}

	const wantMsg = "译文基于旧版段落识别，请使用“重新翻译”"
	f.q.Start()

	// 1. Resume fails and preserves file bytes.
	t1, err := f.q.Resume(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	done1 := f.wait(t, t1.ID)
	if done1.Status != StatusFailed || done1.Message != wantMsg {
		t.Fatalf("Resume task = %+v, want failed with %q", done1, wantMsg)
	}

	// 2. Retry on the failed task fails with the same message.
	if err := f.q.Retry(t1.ID); err != nil {
		t.Fatal(err)
	}
	done2 := f.wait(t, t1.ID)
	if done2.Status != StatusFailed || done2.Message != wantMsg {
		t.Fatalf("Retry task = %+v, want failed with %q", done2, wantMsg)
	}

	// 3. TranslateAppendix fails with the same message.
	t3, err := f.q.TranslateAppendix(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	done3 := f.wait(t, t3.ID)
	if done3.Status != StatusFailed || done3.Message != wantMsg {
		t.Fatalf("TranslateAppendix task = %+v, want failed with %q", done3, wantMsg)
	}

	f.mu.Lock()
	askedCount := len(f.asked)
	f.mu.Unlock()
	if askedCount != 0 {
		t.Errorf("sent %d segments to LLM, want 0", askedCount)
	}
	afterBytes, err := os.ReadFile(resPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("translation file changed!\nbefore: %s\nafter:  %s", beforeBytes, afterBytes)
	}
	p, _ := f.lib.Get(f.paperID)
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Partial || tr.Model != f.model || tr.Message != "已完成 2 段" {
		t.Errorf("library translation metadata was altered: %+v", tr)
	}
}

// TestResumeEmptyOldResultWithDifferentHashStartsOver: when an old result file
// has a different LayoutHash but zero translated items, Resume starts over cleanly.
func TestResumeEmptyOldResultWithDifferentHashStartsOver(t *testing.T) {
	f := newResumeFixture(t)
	emptyOld := &engine.Result{
		Language:   "zh-Hans",
		Model:      f.model,
		LayoutHash: "older-layout-hash",
		Items:      map[int]string{},
	}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), emptyOld); err != nil {
		t.Fatal(err)
	}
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
	if asked != "0,1,2" {
		t.Fatalf("asked %q, want 0,1,2", asked)
	}
	res := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if res == nil || len(res.Items) != 3 || res.LayoutHash != engine.LoadLayout(f.lib.Dir(f.paperID)).Hash() {
		t.Fatalf("result = %+v", res)
	}
}

// TestAddRetranslateAfterModelSwitchStartsOver: Add (重新翻译) still translates
// all paragraphs from scratch and replaces the old translation after switching models.
func TestAddRetranslateAfterModelSwitchStartsOver(t *testing.T) {
	f := newResumeFixture(t)
	f.prefix = func(m string) string { return fmt.Sprintf("译[%s] ", m) }
	modelA := f.switchModel(t, "", "model-a")
	f.q.Start()

	t1, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t1.ID); done.Status != StatusCompleted {
		t.Fatalf("first run status %s: %s", done.Status, done.Message)
	}
	resA := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if resA == nil || resA.Model != modelA {
		t.Fatalf("after model A: %+v", resA)
	}

	modelB := f.switchModel(t, "ProviderB", "model-b")
	f.mu.Lock()
	f.asked = nil
	f.mu.Unlock()

	t2, err := f.q.Add(f.paperID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, t2.ID); done.Status != StatusCompleted {
		t.Fatalf("retranslate status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "0,1,2" {
		t.Fatalf("Add after model switch asked %q, want 0,1,2", asked)
	}
	resB := engine.LoadResult(f.lib.Dir(f.paperID), "zh-Hans")
	if resB == nil || resB.Model != modelB || len(resB.Items) != 3 {
		t.Fatalf("after retranslate: %+v", resB)
	}
	for i := range 3 {
		if !strings.HasPrefix(resB.Items[i], "译[model-b] ") {
			t.Errorf("item %d = %q, want model-b translation", i, resB.Items[i])
		}
	}
	p, _ := f.lib.Get(f.paperID)
	if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.Model != modelB {
		t.Errorf("library translation = %+v, want Model %q", tr, modelB)
	}
	logData, err := os.ReadFile(LogFile(f.q.logs, f.paperID))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(logData), "沿用") {
		t.Errorf("retranslate log should not mention carry-over:\n%s", logData)
	}
}
