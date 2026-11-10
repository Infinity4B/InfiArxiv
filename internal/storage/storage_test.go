package storage

import (
	"os"
	"path/filepath"
	"testing"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/library"
)

const paperID = "2306.14048"

const index = `[{"id": "2306.14048", "arxivId": "2306.14048", "title": "A Paper", "authors": [], "abstract": "",
  "categories": [], "file": "paper.pdf", "starred": true, "addedAt": "2026-11-01T10:00:00Z",
  "translations": [{"language": "zh-Hans", "review": false, "message": "", "model": "m", "createdAt": "2026-11-01T11:00:00Z"}]}]`

const threads = `[{"id": "t1", "paperId": "2306.14048", "selection": {"text": "", "page": 1, "view": "original", "before": "", "after": ""},
  "model": "m", "turns": [{"role": "user", "content": "这段在讲什么？", "at": "2026-11-01T10:00:00Z"}],
  "createdAt": "2026-11-01T10:00:00Z", "updatedAt": "2026-11-01T10:00:00Z"}]`

// paperFiles are what an earlier version kept in a paper's folder that
// belongs to the library.
var paperFiles = map[string]string{
	"paper.pdf":                "%PDF-1.7 original",
	"layout.json":              `{"version": 1}`,
	"text-original.json":       `["page 1"]`,
	"translation.zh-Hans.json": `{"language": "zh-Hans"}`,
	"translated.zh-Hans.pdf":   "%PDF-1.7 translated",
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// oldLayout writes a data folder as earlier versions left it.
func oldLayout(t *testing.T) Paths {
	t.Helper()
	p := New(t.TempDir(), "")
	write(t, filepath.Join(p.Library, "library.json"), index)
	dir := filepath.Join(p.Library, "papers", paperID)
	for name, content := range paperFiles {
		write(t, filepath.Join(dir, name), content)
	}
	write(t, filepath.Join(dir, "threads.json"), threads)
	write(t, filepath.Join(dir, "translation.log"), "2026-11-01 11:00:00 开始翻译\n")
	return p
}

// checkMigrated checks that the library folder holds only the library's
// files and the conversations and log moved intact.
func checkMigrated(t *testing.T, p Paths) {
	t.Helper()
	dir := filepath.Join(p.Library, paperID)
	for name, content := range paperFiles {
		if got := read(t, filepath.Join(dir, name)); got != content {
			t.Errorf("%s holds %q, want %q", name, got, content)
		}
	}
	for _, gone := range []string{
		filepath.Join(p.Library, "papers"),
		filepath.Join(dir, "threads.json"),
		filepath.Join(dir, "translation.log"),
	} {
		if exists(gone) {
			t.Errorf("%s is still there", gone)
		}
	}
	entries, err := os.ReadDir(p.Library)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Errorf("library folder holds %d entries, want library.json and the paper's folder", len(entries))
	}
	if got := read(t, assistant.ConversationFile(p.Conversations, paperID)); got != threads {
		t.Errorf("conversation file holds %q, want the old threads.json", got)
	}
	if got := read(t, filepath.Join(p.Logs, paperID+".log")); got != "2026-11-01 11:00:00 开始翻译\n" {
		t.Errorf("translation log holds %q", got)
	}

	lib, err := library.Open(p.Library)
	if err != nil {
		t.Fatal(err)
	}
	paper, err := lib.Get(paperID)
	if err != nil || !paper.Starred || len(paper.Translations) != 1 {
		t.Fatalf("library has %+v, %v; want the starred paper with its translation", paper, err)
	}
	a := assistant.New(lib, p.Conversations)
	ts, err := a.Threads(paperID)
	if err != nil || len(ts) != 1 || ts[0].Turns[0].Content != "这段在讲什么？" {
		t.Errorf("threads after migration: %+v, %v", ts, err)
	}
}

func TestMigrateMovesOldFilesOutOfTheLibrary(t *testing.T) {
	p := oldLayout(t)
	if err := Migrate(p); err != nil {
		t.Fatal(err)
	}
	checkMigrated(t, p)
	// Running again at the next start changes nothing.
	if err := Migrate(p); err != nil {
		t.Fatal(err)
	}
	checkMigrated(t, p)
}

func TestMigrateFinishesAnInterruptedRun(t *testing.T) {
	p := oldLayout(t)
	// A run stopped after copying the threads and the log, before removing
	// them, and before moving the paper's folder up.
	write(t, assistant.ConversationFile(p.Conversations, paperID), threads)
	write(t, filepath.Join(p.Logs, paperID+".log"), "")
	if err := Migrate(p); err != nil {
		t.Fatal(err)
	}
	// The log was appended to the empty one; the threads were the same.
	checkMigrated(t, p)
}

func TestMigrateDoesNotRepeatACopiedLog(t *testing.T) {
	p := oldLayout(t)
	// A run stopped after copying the log, before removing the original.
	write(t, filepath.Join(p.Logs, paperID+".log"), "2026-11-01 11:00:00 开始翻译\n")
	if err := Migrate(p); err != nil {
		t.Fatal(err)
	}
	checkMigrated(t, p)
}

func TestMigrateMergesThreadsAndKeepsConflictingFiles(t *testing.T) {
	p := oldLayout(t)
	// The paper's new folder exists already with a different PDF, and the
	// conversation file has a thread of its own.
	newDir := filepath.Join(p.Library, paperID)
	write(t, filepath.Join(newDir, "paper.pdf"), "%PDF-1.7 other")
	write(t, filepath.Join(newDir, "layout.json"), paperFiles["layout.json"])
	write(t, assistant.ConversationFile(p.Conversations, paperID), `[{"id": "t2", "paperId": "2306.14048",
	  "selection": {"text": "", "page": 2, "view": "original", "before": "", "after": ""}, "model": "m", "turns": [],
	  "createdAt": "2026-11-02T10:00:00Z", "updatedAt": "2026-11-02T10:00:00Z"}]`)

	if err := Migrate(p); err == nil {
		t.Error("migration reported no conflict")
	}
	oldDir := filepath.Join(p.Library, "papers", paperID)
	// The differing PDF stays in the old folder; nothing is lost.
	if got := read(t, filepath.Join(oldDir, "paper.pdf")); got != paperFiles["paper.pdf"] {
		t.Errorf("old paper.pdf holds %q", got)
	}
	if got := read(t, filepath.Join(newDir, "paper.pdf")); got != "%PDF-1.7 other" {
		t.Errorf("new paper.pdf holds %q", got)
	}
	// The rest moved, the same layout.json only once.
	for _, name := range []string{"layout.json", "translation.zh-Hans.json", "translated.zh-Hans.pdf"} {
		if exists(filepath.Join(oldDir, name)) || !exists(filepath.Join(newDir, name)) {
			t.Errorf("%s did not move", name)
		}
	}
	// Both threads are kept.
	lib, err := library.Open(p.Library)
	if err != nil {
		t.Fatal(err)
	}
	ts, err := assistant.New(lib, p.Conversations).Threads(paperID)
	if err != nil || len(ts) != 2 {
		t.Fatalf("threads after merge: %d, %v; want t1 and t2", len(ts), err)
	}
	if exists(filepath.Join(oldDir, "threads.json")) || exists(filepath.Join(newDir, "threads.json")) {
		t.Error("threads.json left behind after merging")
	}
}

func TestMigrateLeavesUnreadableThreadsInPlace(t *testing.T) {
	p := oldLayout(t)
	write(t, assistant.ConversationFile(p.Conversations, paperID), threads)
	write(t, filepath.Join(p.Library, "papers", paperID, "threads.json"), "{broken")
	if err := Migrate(p); err == nil {
		t.Error("migration reported no error for unreadable threads")
	}
	if got := read(t, filepath.Join(p.Library, paperID, "threads.json")); got != "{broken" {
		t.Errorf("unreadable threads.json became %q, want it kept", got)
	}
}
