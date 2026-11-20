package translate

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"infiarxiv/internal/engine"
)

// pagedPaper gives the fixture's paper one paragraph on each of n pages:
// paragraph i is on page i+1.
func (f *resumeFixture) pagedPaper(t *testing.T, n int) {
	t.Helper()
	l := &engine.Layout{Version: engine.LayoutVersion}
	for i := range n {
		l.Pages = append(l.Pages, engine.Page{W: 612, H: 792})
		l.Blocks = append(l.Blocks, engine.Block{ID: i, Page: i + 1, Kind: "text", X: 72, Y: 100, W: 400, H: 60,
			Text: fmt.Sprintf("Paragraph %d says something about attention.", i)})
	}
	if err := engine.SaveLayout(f.lib.Dir(f.paperID), l); err != nil {
		t.Fatal(err)
	}
}

// TestAddStartsAtStartPage: a translation asked for on page 3 sends page
// 3 first, then the rest, then the beginning; the task keeps its start
// page.
func TestAddStartsAtStartPage(t *testing.T) {
	f := newResumeFixture(t)
	f.pagedPaper(t, 5)
	f.q.Start()
	task, err := f.q.Add(f.paperID, 3)
	if err != nil {
		t.Fatal(err)
	}
	if task.StartPage != 3 {
		t.Fatalf("start page %d, want 3", task.StartPage)
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "2,3,4,0,1" {
		t.Errorf("asked to translate %q, want 2,3,4,0,1", asked)
	}
}

// TestStartPageIsKept: a task's start page is saved with it, read back
// after a restart, kept by Retry and replaced by a Resume from another
// page; tasks saved before it was kept start at the beginning.
func TestStartPageIsKept(t *testing.T) {
	f := newResumeFixture(t)
	f.q.tasks = []*Task{
		{ID: "a", PaperID: f.paperID, Target: "zh-Hans", Status: StatusRunning, StartPage: 8},
		{ID: "b", PaperID: "other", Target: "zh-Hans", Status: StatusFailed},
	}
	f.q.persistLocked()
	data, err := os.ReadFile(f.q.path)
	if err != nil {
		t.Fatal(err)
	}
	var raw []map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	if raw[0]["startPage"] != float64(8) {
		t.Fatalf("saved %v, want startPage 8", raw[0])
	}
	if _, ok := raw[1]["startPage"]; ok {
		t.Fatalf("saved a start page of 0: %v", raw[1])
	}
	// As saved before start pages were kept.
	old := regexp.MustCompile(`,\s*"startPage": 8`).ReplaceAllString(string(data), "")
	if old == string(data) {
		t.Fatal("no start page to take out")
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(f.q.path), "old.json"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}

	q, err := NewQueue(f.q.path, f.q.logs, f.q.settings, f.lib)
	if err != nil {
		t.Fatal(err)
	}
	a := q.find("a")
	if a.Status != StatusInterrupted || a.StartPage != 8 {
		t.Fatalf("after a restart: %+v", a)
	}
	if err := q.Retry("a"); err != nil {
		t.Fatal(err)
	}
	if a.StartPage != 8 || !a.resume {
		t.Fatalf("retried: start page %d, resume %v", a.StartPage, a.resume)
	}
	a.Status = StatusInterrupted
	if _, err := q.Resume(f.paperID, 5); err != nil {
		t.Fatal(err)
	}
	if a.StartPage != 5 {
		t.Fatalf("resumed from page 5: start page %d", a.StartPage)
	}
	a.Status = StatusInterrupted
	if _, err := q.Resume(f.paperID, 0); err != nil {
		t.Fatal(err)
	}
	if a.StartPage != 5 {
		t.Fatalf("resumed with no page: start page %d, want 5 kept", a.StartPage)
	}

	q2, err := NewQueue(filepath.Join(filepath.Dir(f.q.path), "old.json"), f.q.logs, f.q.settings, f.lib)
	if err != nil {
		t.Fatal(err)
	}
	if a := q2.find("a"); a == nil || a.StartPage != 0 {
		t.Fatalf("old task: %+v, want start page 0", a)
	}
}

// TestResumeFromStartPage: 补译 from a page sends what is left from that
// page on.
func TestResumeFromStartPage(t *testing.T) {
	f := newResumeFixture(t)
	f.pagedPaper(t, 5)
	l := engine.LoadLayout(f.lib.Dir(f.paperID))
	res := &engine.Result{Language: "zh-Hans", Model: f.model, LayoutHash: l.Hash(),
		Items: map[int]string{2: "已有 2"}, Failed: []int{0, 1, 3, 4}, Complete: true}
	if err := engine.SaveResult(f.lib.Dir(f.paperID), res); err != nil {
		t.Fatal(err)
	}
	f.q.Start()
	task, err := f.q.Resume(f.paperID, 4)
	if err != nil {
		t.Fatal(err)
	}
	if done := f.wait(t, task.ID); done.Status != StatusCompleted {
		t.Fatalf("status %s: %s", done.Status, done.Message)
	}
	f.mu.Lock()
	asked := strings.Join(f.asked, ",")
	f.mu.Unlock()
	if asked != "3,4,0,1" {
		t.Errorf("asked to translate %q, want 3,4,0,1", asked)
	}
}
