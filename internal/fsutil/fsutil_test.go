package fsutil

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func put(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestMoveFile(t *testing.T) {
	dir := t.TempDir()
	src, dest := filepath.Join(dir, "a"), filepath.Join(dir, "sub", "b")
	put(t, src, "hello")
	if err := MoveFile(src, dest); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(src); !errors.Is(err, os.ErrNotExist) {
		t.Error("source kept after move")
	}
	// Onto the same bytes: the source just goes.
	put(t, src, "hello")
	if err := MoveFile(src, dest); err != nil {
		t.Fatal(err)
	}
	// Onto other bytes: both stay.
	put(t, src, "other")
	if err := MoveFile(src, dest); !errors.Is(err, ErrConflict) {
		t.Errorf("conflicting move: %v, want ErrConflict", err)
	}
	if data, _ := os.ReadFile(src); string(data) != "other" {
		t.Error("source lost in a conflicting move")
	}
	if data, _ := os.ReadFile(dest); string(data) != "hello" {
		t.Error("destination overwritten in a conflicting move")
	}
}

func TestCopyTreeAndRemoveFiles(t *testing.T) {
	src, dest := t.TempDir(), filepath.Join(t.TempDir(), "copy")
	put(t, filepath.Join(src, "library.json"), "[]")
	put(t, filepath.Join(src, "p1", "paper.pdf"), "%PDF")
	put(t, filepath.Join(src, "p1", "translation.zh-Hans.json.tmp"), "half written")
	copied, err := CopyTree(src, dest, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(copied) != 2 {
		t.Errorf("copied %v, want the index and the PDF without the temporary file", copied)
	}
	if data, _ := os.ReadFile(filepath.Join(dest, "p1", "paper.pdf")); string(data) != "%PDF" {
		t.Error("PDF not copied")
	}
	if err := RemoveFiles(src, copied); err != nil {
		t.Fatal(err)
	}
	// What was not copied stays, with its folders.
	if _, err := os.Stat(filepath.Join(src, "p1", "translation.zh-Hans.json.tmp")); err != nil {
		t.Errorf("uncopied file removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(src, "library.json")); !errors.Is(err, os.ErrNotExist) {
		t.Error("copied file kept")
	}
}

func TestWithin(t *testing.T) {
	dir := t.TempDir()
	if !Within(filepath.Join(dir, "a", "b"), dir) || !Within(dir, dir) {
		t.Error("paths inside not seen as within")
	}
	if Within(dir+"-other", dir) || Within(filepath.Dir(dir), dir) {
		t.Error("paths outside seen as within")
	}
}

func TestReplaceAndDesktopMetadata(t *testing.T) {
	dir := t.TempDir()
	dest, tmp := filepath.Join(dir, "desktop.ini"), filepath.Join(dir, "new")
	put(t, dest, "old")
	put(t, tmp, "new")
	if err := ReplaceFile(tmp, dest); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(dest); err != nil || string(data) != "new" {
		t.Fatal(string(data), err)
	}
	put(t, filepath.Join(dir, "Thumbs.db"), "cache")
	if !IsEmptyDir(dir) {
		t.Fatal("metadata counted as user files")
	}
	removeIfEmpty(dir)
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("metadata directory remained", err)
	}
}
