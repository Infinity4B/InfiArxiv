package fsutil

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestReplaceSharingViolation(t *testing.T) {
	dir := t.TempDir()
	if !Within(filepath.Join(dir, "MISSING", "child"), filepath.Join(dir, "missing")) {
		t.Fatal("case-sensitive comparison")
	}
	tmp, dest := filepath.Join(dir, "new"), filepath.Join(dir, "existing")
	put(t, tmp, "new")
	put(t, dest, "old")
	path, err := windows.UTF16PtrFromString(dest)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(path, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Hold a reader without FILE_SHARE_DELETE through the retry budget.
	start := time.Now()
	err = ReplaceFile(tmp, dest)
	elapsed := time.Since(start)
	if closeErr := windows.CloseHandle(handle); closeErr != nil {
		t.Fatal(closeErr)
	}
	if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		t.Fatal(err)
	}
	if elapsed < 100*time.Millisecond {
		t.Fatalf("sharing violation returned without retry budget: %s", elapsed)
	}
	if err := ReplaceFile(tmp, dest); err != nil {
		t.Fatal(err)
	}
}
