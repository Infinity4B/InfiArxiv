package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCLIStatusAndInstall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test is Unix-specific")
	}
	dir := t.TempDir()
	binPath := filepath.Join(dir, "app", "Contents", "Resources", "bin", "infiarxiv")
	linkDir := filepath.Join(dir, "home", ".local", "bin")
	linkPath := filepath.Join(linkDir, "infiarxiv")

	// Before binary exists: unavailable and install fails.
	st := cliStatusAt(binPath, linkPath, "/usr/bin:/bin")
	if st.Available || st.Installed || st.InPath || st.PathHint == "" {
		t.Fatalf("unexpected unavailable status: %+v", st)
	}
	if err := installCLIAt(binPath, linkPath); err == nil {
		t.Fatal("installCLIAt should fail when binary is missing")
	}

	// Create bundled binary.
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := installCLIAt(binPath, linkPath); err != nil {
		t.Fatalf("installCLIAt: %v", err)
	}
	st = cliStatusAt(binPath, linkPath, "/usr/bin:/bin")
	if !st.Available || !st.Installed || st.InPath || st.PathHint == "" {
		t.Fatalf("after install (not in PATH): %+v", st)
	}
	st = cliStatusAt(binPath, linkPath, "/usr/bin:"+linkDir)
	if !st.Available || !st.Installed || !st.InPath || st.PathHint != "" {
		t.Fatalf("after install (in PATH): %+v", st)
	}

	// Re-install succeeds when symlink already exists (even if stale).
	_ = os.Remove(linkPath)
	if err := os.Symlink("/nonexistent/old/infiarxiv", linkPath); err != nil {
		t.Fatal(err)
	}
	if err := installCLIAt(binPath, linkPath); err != nil {
		t.Fatalf("re-install over stale symlink: %v", err)
	}
	if st := cliStatusAt(binPath, linkPath, linkDir); !st.Installed {
		t.Fatalf("re-installed status = %+v, want Installed", st)
	}

	// Regular non-symlink file must NOT be overwritten.
	_ = os.Remove(linkPath)
	if err := os.WriteFile(linkPath, []byte("user file"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := installCLIAt(binPath, linkPath); err == nil {
		t.Fatal("installCLIAt should refuse to overwrite a regular file")
	}
}
