package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWindowsLaunchOrder(t *testing.T) {
	root := t.TempDir()
	portable := filepath.Join(root, "portable")
	local := filepath.Join(root, "Local")
	installed := filepath.Join(local, "Programs", "InfiArxiv")
	registered := filepath.Join(root, "registered")
	cli := filepath.Join(portable, "bin", "infiarxiv.exe")
	for _, dir := range []string{registered, installed, portable} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "InfiArxiv.exe")
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if got := windowsDesktopPath(cli, local, func() string { return registered }); got != path {
			t.Fatalf("got %q, want %q", got, path)
		}
	}
}
