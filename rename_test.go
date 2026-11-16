package main

import (
	"os"
	"path/filepath"
	"testing"

	"infiarxiv/internal/library"
)

func TestRenamePaper(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "2401.01234v2.pdf")
	if err := os.WriteFile(file, []byte("%PDF-1.7\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib, err := library.Open(filepath.Join(dir, "lib"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := lib.Import(file)
	if err != nil {
		t.Fatal(err)
	}

	got, err := renamePaper(lib, p.ID, "  Attention Is\n All  You Need \t")
	if err != nil {
		t.Fatal(err)
	}
	if want := "Attention Is All You Need"; got.Title != want {
		t.Errorf("title = %q, want %q", got.Title, want)
	}
	if again, _ := lib.Get(p.ID); again.Title != got.Title {
		t.Errorf("library keeps %q, want %q", again.Title, got.Title)
	}

	for _, blank := range []string{"", "  \n\t"} {
		if _, err := renamePaper(lib, p.ID, blank); err == nil {
			t.Errorf("renamePaper(%q) succeeded, want an error", blank)
		}
	}
	if again, _ := lib.Get(p.ID); again.Title != got.Title {
		t.Errorf("a blank title changed it to %q", again.Title)
	}
	if _, err := renamePaper(lib, "missing", "Title"); err == nil {
		t.Error("renaming a missing paper succeeded")
	}
}
