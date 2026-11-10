package assistant

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"infiarxiv/internal/library"
)

func TestConversationsOutliveTheirPaper(t *testing.T) {
	lib, err := library.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	pdf := filepath.Join(t.TempDir(), "My Paper.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.7"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := lib.Import(pdf)
	if err != nil {
		t.Fatal(err)
	}
	a := New(lib, t.TempDir())
	if err := a.store(p.ID, []Thread{{ID: "t1", PaperID: p.ID, Turns: []Turn{}}}); err != nil {
		t.Fatal(err)
	}
	// Conversations are not in the library folder.
	if _, err := os.Stat(filepath.Join(lib.Dir(p.ID), "threads.json")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("threads written into the paper's folder: %v", err)
	}
	if got := a.Count(p.ID); got != 1 {
		t.Fatalf("count %d, want 1", got)
	}
	if os, err := a.Orphans(); err != nil || len(os) != 0 {
		t.Fatalf("orphans while the paper is there: %+v, %v", os, err)
	}

	// The paper goes; its conversations stay, named by its title.
	if err := a.KeepTitle(p.ID, p.Title); err != nil {
		t.Fatal(err)
	}
	if err := lib.Delete(p.ID); err != nil {
		t.Fatal(err)
	}
	orphans, err := a.Orphans()
	if err != nil || len(orphans) != 1 || orphans[0].Title != "My Paper" || orphans[0].Threads != 1 {
		t.Fatalf("orphans after deleting the paper: %+v, %v", orphans, err)
	}
	if ts, err := a.Threads(p.ID); err != nil || len(ts) != 1 {
		t.Errorf("threads of the deleted paper: %+v, %v", ts, err)
	}

	if err := a.DeleteAll(p.ID); err != nil {
		t.Fatal(err)
	}
	if orphans, _ := a.Orphans(); len(orphans) != 0 {
		t.Errorf("orphans after deleting them: %+v", orphans)
	}
	if _, err := a.Threads("../escape"); err == nil {
		t.Error("paper ID with a path accepted")
	}
}
