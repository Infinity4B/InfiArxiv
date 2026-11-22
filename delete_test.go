package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/library"
)

// deleteFixture is a library of three papers, the first with two
// conversations, and the assistant keeping them.
func deleteFixture(t *testing.T) (*library.Library, *assistant.Assistant, string, []library.Paper) {
	t.Helper()
	dir := t.TempDir()
	lib, err := library.Open(filepath.Join(dir, "lib"))
	if err != nil {
		t.Fatal(err)
	}
	var ps []library.Paper
	for _, name := range []string{"First Paper", "Second Paper", "Third Paper"} {
		file := filepath.Join(dir, name+".pdf")
		if err := os.WriteFile(file, []byte("%PDF-1.7\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		p, err := lib.Import(file)
		if err != nil {
			t.Fatal(err)
		}
		ps = append(ps, p)
	}
	threads := filepath.Join(dir, "assistant")
	data, _ := json.Marshal([]assistant.Thread{{ID: "t1", PaperID: ps[0].ID, Turns: []assistant.Turn{}}, {ID: "t2", PaperID: ps[0].ID, Turns: []assistant.Turn{}}})
	file := assistant.ConversationFile(threads, ps[0].ID)
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, data, 0o600); err != nil {
		t.Fatal(err)
	}
	a := assistant.New(lib, threads)
	if a.Count(ps[0].ID) != 2 {
		t.Fatalf("fixture has %d threads, want 2", a.Count(ps[0].ID))
	}
	return lib, a, threads, ps
}

func TestRemovePapersKeepsConversations(t *testing.T) {
	lib, a, _, ps := deleteFixture(t)
	var gone []string
	n, err := removePapers(lib, a, ps[:2], false, func(id string) { gone = append(gone, id) })
	if err != nil || n != 2 {
		t.Fatalf("removePapers = %d, %v; want 2, nil", n, err)
	}
	if want := []string{ps[0].ID, ps[1].ID}; !slices.Equal(gone, want) {
		t.Errorf("gone %v, want %v, each once, in order", gone, want)
	}
	for _, p := range ps[:2] {
		if lib.Has(p.ID) {
			t.Errorf("%s still in the library", p.Title)
		}
		if _, err := os.Stat(lib.Dir(p.ID)); !os.IsNotExist(err) {
			t.Errorf("%s's folder is still there: %v", p.Title, err)
		}
	}
	if !lib.Has(ps[2].ID) {
		t.Error("the paper not asked for was removed")
	}
	// As with one paper deleted: its conversations stay, named by its title.
	orphans, err := a.Orphans()
	if err != nil || len(orphans) != 1 || orphans[0].PaperID != ps[0].ID || orphans[0].Title != "First Paper" || orphans[0].Threads != 2 {
		t.Errorf("orphans = %+v, %v; want First Paper's 2 threads", orphans, err)
	}
}

func TestRemovePapersDropsConversations(t *testing.T) {
	lib, a, _, ps := deleteFixture(t)
	n, err := removePapers(lib, a, ps, true, func(string) {})
	if err != nil || n != 3 {
		t.Fatalf("removePapers = %d, %v; want 3, nil", n, err)
	}
	if len(lib.List()) != 0 {
		t.Errorf("library still has %d papers", len(lib.List()))
	}
	if a.Count(ps[0].ID) != 0 {
		t.Errorf("%d threads left", a.Count(ps[0].ID))
	}
	if orphans, _ := a.Orphans(); len(orphans) != 0 {
		t.Errorf("orphans = %+v, want none", orphans)
	}
}

func TestRemovePapersGoesOnPastAMissingOne(t *testing.T) {
	lib, a, _, ps := deleteFixture(t)
	if err := lib.Delete(ps[1].ID); err != nil {
		t.Fatal(err)
	}
	// Library.Delete passes over a paper already gone, so all go through.
	n, err := removePapers(lib, a, ps, false, func(string) {})
	if err != nil || n != 3 {
		t.Fatalf("removePapers = %d, %v; want 3, nil", n, err)
	}
	if len(lib.List()) != 0 {
		t.Errorf("library still has %d papers", len(lib.List()))
	}
}

func TestDeleteQuestion(t *testing.T) {
	one := []library.Paper{{ID: "a", Title: "Attention"}}
	q := deleteQuestion(one, 0)
	if q.Message != "从文献库删除这篇论文？" || !strings.HasPrefix(q.Detail, "Attention\n") || q.Checkbox != "" {
		t.Errorf("one paper, no threads: %+v", q)
	}
	q = deleteQuestion(one, 3)
	if !strings.Contains(q.Detail, "3 个对话") || q.Checkbox != "同时删除这篇论文的对话" {
		t.Errorf("one paper, 3 threads: %+v", q)
	}

	var many []library.Paper
	for _, c := range "abcdefg" {
		many = append(many, library.Paper{ID: string(c), Title: "Paper " + string(c)})
	}
	q = deleteQuestion(many, 0)
	if q.Message != "从文献库删除这 7 篇论文？" || q.Checkbox != "" {
		t.Errorf("7 papers, no threads: %+v", q)
	}
	if !strings.Contains(q.Detail, "Paper e") || strings.Contains(q.Detail, "Paper f") || !strings.Contains(q.Detail, "等 7 篇") {
		t.Errorf("7 papers name the first five, then how many: %q", q.Detail)
	}
	q = deleteQuestion(many[:2], 4)
	if q.Message != "从文献库删除这 2 篇论文？" || strings.Contains(q.Detail, "等") || !strings.Contains(q.Detail, "共有 4 个对话") || q.Checkbox != "同时删除这些论文的对话" {
		t.Errorf("2 papers, 4 threads: %+v", q)
	}
}
