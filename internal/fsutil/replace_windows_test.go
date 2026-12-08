package fsutil

import (
	"errors"
	"golang.org/x/sys/windows"
	"path/filepath"
	"testing"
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
	err = ReplaceFile(tmp, dest)
	windows.CloseHandle(handle)
	if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		t.Fatal(err)
	}
	if err := ReplaceFile(tmp, dest); err != nil {
		t.Fatal(err)
	}
}
