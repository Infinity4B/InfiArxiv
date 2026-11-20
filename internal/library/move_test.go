package library

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// sample makes a library with a paper and its translated PDF.
func sample(t *testing.T) (*Library, Paper) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "library")
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	pdf := filepath.Join(t.TempDir(), "in.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.7 original"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := l.Import(pdf)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Files(p.ID, func(dir string) error {
		return os.WriteFile(filepath.Join(dir, "translated.zh-Hans.pdf"), []byte("%PDF-1.7 translated"), 0o600)
	}); err != nil {
		t.Fatal(err)
	}
	return l, p
}

func content(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestMoveCopiesChecksAndSwitches(t *testing.T) {
	l, p := sample(t)
	src := l.Root()
	dest := filepath.Join(t.TempDir(), "Papers", FolderName)
	committed := false
	var last [2]int64
	err := l.Move(dest, func() error {
		// Everything is in place before the move is recorded.
		if !IsLibrary(dest) {
			t.Error("commit called before the index was copied")
		}
		committed = true
		return nil
	}, func(done, total int64) { last = [2]int64{done, total} })
	if err != nil {
		t.Fatal(err)
	}
	if !committed || l.Root() != dest || l.Dir(p.ID) != filepath.Join(dest, p.ID) {
		t.Fatalf("library at %s after move, committed %v", l.Root(), committed)
	}
	if last[0] != last[1] || last[1] == 0 {
		t.Errorf("progress ended at %v", last)
	}
	if got := content(t, filepath.Join(dest, p.ID, "translated.zh-Hans.pdf")); got != "%PDF-1.7 translated" {
		t.Errorf("moved translation holds %q", got)
	}
	if _, err := os.Stat(src); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("old library folder still there: %v", err)
	}
	// The moved folder opens as the same library.
	again, err := Open(dest)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := again.Get(p.ID); err != nil || got.Title != p.Title {
		t.Errorf("moved library has %+v, %v", got, err)
	}
}

func TestMoveFailureKeepsTheLibraryInPlace(t *testing.T) {
	l, p := sample(t)
	src := l.Root()
	parent := t.TempDir()
	dest := filepath.Join(parent, "new")
	if err := os.Mkdir(dest, 0o700); err != nil {
		t.Fatal(err)
	}
	err := l.Move(dest, func() error { return errors.New("settings not saved") }, nil)
	if err == nil {
		t.Fatal("move succeeded although the commit failed")
	}
	if l.Root() != src {
		t.Errorf("library at %s after a failed move, want %s", l.Root(), src)
	}
	if got := content(t, filepath.Join(src, p.ID, "paper.pdf")); got != "%PDF-1.7 original" {
		t.Errorf("original holds %q after a failed move", got)
	}
	// The empty folder the user picked is left as it was.
	entries, err := os.ReadDir(dest)
	if err != nil || len(entries) != 0 {
		t.Errorf("new folder after a failed move: %d entries, %v", len(entries), err)
	}
}

func TestMoveRefusesUnsafeTargets(t *testing.T) {
	l, p := sample(t)
	full := t.TempDir()
	if err := os.WriteFile(filepath.Join(full, "notes.txt"), []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, dest := range map[string]string{
		"inside":    filepath.Join(l.Root(), p.ID, "sub"),
		"parent":    filepath.Dir(l.Root()),
		"not empty": full,
		"relative":  "library",
	} {
		if err := l.Move(dest, nil, nil); err == nil {
			t.Errorf("%s: move to %s succeeded", name, dest)
		}
	}
	if got := content(t, filepath.Join(full, "notes.txt")); got != "mine" {
		t.Errorf("unrelated file became %q", got)
	}
	if _, err := os.Stat(filepath.Join(l.Root(), p.ID, "paper.pdf")); err != nil {
		t.Errorf("library damaged by refused moves: %v", err)
	}
}

func TestWritesDuringAMoveLandInTheNewPlace(t *testing.T) {
	l, p := sample(t)
	dest := filepath.Join(t.TempDir(), "moved")
	inCommit, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- l.Move(dest, func() error {
			close(inCommit)
			<-release
			return nil
		}, nil)
	}()
	<-inCommit
	saved := make(chan error, 1)
	go func() { saved <- l.SaveText(p.ID, "original", []string{"page 1"}) }()
	select {
	case err := <-saved:
		t.Fatalf("write went through during the move: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := <-saved; err != nil {
		t.Fatal(err)
	}
	if !l.HasText(p.ID, "original") || content(t, filepath.Join(dest, p.ID, "text-original.json")) != `["page 1"]` {
		t.Error("text written during the move is not in the new place")
	}
}

func TestSwitchOpensAnotherLibrary(t *testing.T) {
	l, p := sample(t)
	other, q := sample(t)
	if err := l.Switch(other.Root(), func() error { return errors.New("no") }); err == nil || l.Has(q.ID) || !l.Has(p.ID) {
		t.Fatal("failed switch changed the library")
	}
	if err := l.Switch(other.Root(), nil); err != nil {
		t.Fatal(err)
	}
	if l.Has(p.ID) || !l.Has(q.ID) || l.Root() != other.Root() {
		t.Errorf("after switch: has %s %v, has %s %v", p.ID, l.Has(p.ID), q.ID, l.Has(q.ID))
	}
}

func TestTargetIn(t *testing.T) {
	l, _ := sample(t)
	empty := t.TempDir()
	if tg, err := TargetIn(empty); err != nil || tg.Dir != empty || tg.Existing {
		t.Errorf("empty folder: %+v, %v", tg, err)
	}
	if tg, err := TargetIn(l.Root()); err != nil || !tg.Existing {
		t.Errorf("library folder: %+v, %v", tg, err)
	}
	full := t.TempDir()
	if err := os.WriteFile(filepath.Join(full, "notes.txt"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if tg, err := TargetIn(full); err != nil || tg.Dir != filepath.Join(full, FolderName) || tg.Existing {
		t.Errorf("folder with other files: %+v, %v", tg, err)
	}
	if err := os.WriteFile(filepath.Join(full, FolderName), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := TargetIn(full); err == nil {
		t.Error("folder whose library name is taken accepted")
	}
}

func TestSetPDFsRefusesAReplacedTranslation(t *testing.T) {
	l, p := sample(t)
	at := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	if _, err := l.SetTranslation(p.ID, Translation{Language: "zh-Hans", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetPDFs(p.ID, "zh-Hans", at.Add(time.Second), "translated.zh-Hans.pdf", "", "songti"); !errors.Is(err, ErrStale) {
		t.Errorf("PDFs of another translation: %v, want ErrStale", err)
	}
	got, err := l.SetPDFs(p.ID, "zh-Hans", at, "translated.zh-Hans.pdf", "", "songti")
	if err != nil || got.TranslationFor("zh-Hans").File != "translated.zh-Hans.pdf" {
		t.Errorf("PDFs of the translation: %+v, %v", got.Translations, err)
	}
}
