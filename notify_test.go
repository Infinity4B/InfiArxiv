package main

import (
	"os"
	"path/filepath"
	"testing"

	"infiarxiv/internal/translate"
)

func TestBadgeLabel(t *testing.T) {
	for n, want := range map[int]string{-1: "", 0: "", 1: "1", 12: "12"} {
		if got := badgeLabel(n); got != want {
			t.Errorf("badgeLabel(%d) = %q, want %q", n, got, want)
		}
	}
}

func TestEndNote(t *testing.T) {
	task := translate.Task{Title: "Attention Is All You Need", Message: "3 段未能翻译，已保留原文"}
	for status, want := range map[translate.Status]struct {
		title, body string
		ok          bool
	}{
		translate.StatusCompleted:   {"翻译完成", "Attention Is All You Need", true},
		translate.StatusReview:      {"翻译完成（需检查）", "Attention Is All You Need\n3 段未能翻译，已保留原文", true},
		translate.StatusFailed:      {"翻译失败", "Attention Is All You Need\n3 段未能翻译，已保留原文", true},
		translate.StatusRunning:     {"", "", false},
		translate.StatusCancelled:   {"", "", false},
		translate.StatusInterrupted: {"", "", false},
	} {
		task.Status = status
		title, body, ok := endNote(task)
		if title != want.title || body != want.body || ok != want.ok {
			t.Errorf("%s: got %q %q %v, want %q %q %v", status, title, body, ok, want.title, want.body, want.ok)
		}
	}
}

func TestPlainTitle(t *testing.T) {
	for in, want := range map[string]string{
		"Plain title":                   "Plain title",
		"Sorting in $O(n\\log n)$ time": "Sorting in O(n log n) time",
		"$^{13}$C NMR of H$_2$O":        "13C NMR of H2O",
		"A $\\beta$-VAE":                "A beta-VAE",
	} {
		if got := plainTitle(in); got != want {
			t.Errorf("plainTitle(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNotedPaper(t *testing.T) {
	if p, ok := notedPaper("paper:abc123"); !ok || p != "abc123" {
		t.Errorf("notedPaper(paper:abc123) = %q, %v", p, ok)
	}
	for _, id := range []string{"", "paper:", "mygo-xyz", "abc123"} {
		if _, ok := notedPaper(id); ok {
			t.Errorf("notedPaper(%q) took it for a paper's", id)
		}
	}
}

func TestLogTarget(t *testing.T) {
	logs := t.TempDir()
	if err := os.WriteFile(translate.LogFile(logs, "p1"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A folder where a log would be is not a log.
	if err := os.Mkdir(filepath.Join(logs, "p3.log"), 0o700); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{
		"p1":      translate.LogFile(logs, "p1"),
		"p2":      logs, // no log yet
		"p3":      logs,
		"":        logs,
		"../p1":   logs,
		"a/b":     logs,
		"..":      logs,
		".hidden": logs,
	} {
		if got := logTarget(logs, id); got != want {
			t.Errorf("logTarget(%q) = %q, want %q", id, got, want)
		}
	}
}
