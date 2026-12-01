package library

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestCopyFileAtomicAndAddMoveFallback(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "source")
	dest := filepath.Join(dir, "nested", "dest")
	if err := os.WriteFile(src, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := copyFileAtomic(src, dest); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dest); string(got) != "payload" {
		t.Fatalf("copy = %q", got)
	}
	l, _ := Open(filepath.Join(t.TempDir(), "library"))
	pdf := filepath.Join(t.TempDir(), "paper.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.7"), 0o600); err != nil {
		t.Fatal(err)
	}
	original := renameFile
	renameFile = func(_, _ string) error { return errors.New("invalid cross-device link") }
	defer func() { renameFile = original }()
	p, err := l.add(&Paper{ID: "move", File: "paper.pdf"}, pdf, true)
	if err != nil || p.ID != "move" {
		t.Fatalf("add fallback: %+v %v", p, err)
	}
	if _, err := os.Stat(pdf); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("source remains: %v", err)
	}
}

func TestTagsPreserveDerivedFields(t *testing.T) {
	l, p := sample(t)
	if _, err := l.SaveNote(p.ID, "note", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SaveAnnotation(p.ID, Annotation{Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "x"}); err != nil {
		t.Fatal(err)
	}
	for _, fn := range []func() (Paper, error){func() (Paper, error) { return l.SetTags(p.ID, []string{"x"}) }, func() (Paper, error) { return l.AddTag(p.ID, "y") }} {
		got, err := fn()
		if err != nil {
			t.Fatal(err)
		}
		if !got.HasNotes || got.AnnotationCount != 1 {
			t.Fatalf("derived fields lost: %+v", got)
		}
	}
}

func TestDeleteDoesNotLeavePaperDirectoryAfterConcurrentWrites(t *testing.T) {
	l, p := sample(t)
	var wg sync.WaitGroup
	wg.Add(4)
	go func() { defer wg.Done(); _ = l.Delete(p.ID) }()
	go func() { defer wg.Done(); _, _ = l.SaveNote(p.ID, "note", "") }()
	go func() { defer wg.Done(); _, _ = l.AddNoteImage(p.ID, []byte("not-an-image"), "image/png") }()
	go func() {
		defer wg.Done()
		_, _ = l.SaveAnnotation(p.ID, Annotation{Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "x"})
	}()
	wg.Wait()
	if _, err := os.Stat(l.Dir(p.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("paper directory remains: %v", err)
	}
}

func TestConcurrentAtomicWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "file")
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); _ = writeFileAtomic(path, []byte{byte(i)}, 0o600) }(i)
	}
	wg.Wait()
	data, err := os.ReadFile(path)
	if err != nil || len(data) != 1 {
		t.Fatalf("atomic result: %q %v", data, err)
	}
}
