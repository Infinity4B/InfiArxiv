package library

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"infiarxiv/internal/arxiv"
)

func testLibWithPaper(t *testing.T) (*Library, Paper) {
	t.Helper()
	root := t.TempDir()
	lib, err := Open(root)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	pdf := filepath.Join(t.TempDir(), "src.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.4\n%%EOF\n"), 0o600); err != nil {
		t.Fatalf("write pdf: %v", err)
	}
	p, err := lib.AddArxiv(arxiv.Paper{
		ID:    "2306.14048",
		Title: "Attention: Is / All * You? Need",
	}, pdf)
	if err != nil {
		t.Fatalf("AddArxiv: %v", err)
	}
	return lib, p
}

func TestIsNoteConflictNameNumbered(t *testing.T) {
	for _, name := range []string{
		"notes (冲突 Mac-mini 2026-11-10 150405).md",
		"notes (冲突 远端 2026-11-10 150405) 2.md",
	} {
		if !IsNoteConflictName(name) {
			t.Errorf("IsNoteConflictName(%q) = false", name)
		}
	}
	for _, name := range []string{"notes.md", "notes (冲突 ).md", "notes (冲突 host).md/extra"} {
		if IsNoteConflictName(name) {
			t.Errorf("IsNoteConflictName(%q) = true", name)
		}
	}
}

func TestNoteReadWriteAndConflict(t *testing.T) {
	lib, p := testLibWithPaper(t)

	// No note yet.
	if p.HasNotes {
		t.Fatal("new paper should have HasNotes=false")
	}
	n, err := lib.Note(p.ID)
	if err != nil {
		t.Fatalf("Note: %v", err)
	}
	if n.Exists || n.Hash != "" || n.Text != "" {
		t.Fatalf("initial note = %+v, want empty", n)
	}
	if _, err := os.Stat(lib.NotePath(p.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("notes.md should not exist before first write")
	}

	// First save with baseHash == "".
	saved, err := lib.SaveNote(p.ID, "# 摘要\n\n第一段笔记", "")
	if err != nil {
		t.Fatalf("SaveNote: %v", err)
	}
	if !saved.Exists || saved.Hash == "" || saved.Text != "# 摘要\n\n第一段笔记" {
		t.Fatalf("saved = %+v", saved)
	}
	// No leftover .tmp file.
	if _, err := os.Stat(lib.NotePath(p.ID) + ".tmp"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temp file left behind")
	}
	gotPaper, err := lib.Get(p.ID)
	if err != nil || !gotPaper.HasNotes {
		t.Fatalf("Get after SaveNote: HasNotes=%v err=%v", gotPaper.HasNotes, err)
	}
	list := lib.List()
	if len(list) != 1 || !list[0].HasNotes {
		t.Fatalf("List after SaveNote: %+v", list)
	}
	// EncodeIndex must omit hasNotes so library.json stays clean.
	idxBytes, err := EncodeIndex(list)
	if err != nil {
		t.Fatalf("EncodeIndex: %v", err)
	}
	if bytes.Contains(idxBytes, []byte("hasNotes")) {
		t.Fatalf("library.json should not persist hasNotes:\n%s", idxBytes)
	}

	// External modification causes baseHash conflict.
	if err := os.WriteFile(lib.NotePath(p.ID), []byte("外部编辑的新内容"), 0o600); err != nil {
		t.Fatalf("external write: %v", err)
	}
	cur, err := lib.SaveNote(p.ID, "本地修改", saved.Hash)
	if !errors.Is(err, ErrNoteConflict) {
		t.Fatalf("expected ErrNoteConflict, got err=%v", err)
	}
	if cur.Text != "外部编辑的新内容" || cur.Hash == saved.Hash {
		t.Fatalf("conflict returned unexpected disk state: %+v", cur)
	}
	// Disk file must remain untouched on conflict.
	disk, _ := os.ReadFile(lib.NotePath(p.ID))
	if string(disk) != "外部编辑的新内容" {
		t.Fatalf("disk changed on conflict: %q", disk)
	}

	// Saving with latest hash succeeds; saving empty removes notes.md.
	cleared, err := lib.SaveNote(p.ID, "", cur.Hash)
	if err != nil {
		t.Fatalf("SaveNote clear: %v", err)
	}
	if cleared.Exists || cleared.Hash != "" {
		t.Fatalf("cleared = %+v", cleared)
	}
	if lib.HasNotes(p.ID) {
		t.Fatalf("HasNotes should be false after clearing")
	}
	if _, err := os.Stat(lib.NotePath(p.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("notes.md should be removed when cleared")
	}
}

func TestNoteAppend(t *testing.T) {
	lib, p := testLibWithPaper(t)
	n1, err := lib.AppendNote(p.ID, "第一条")
	if err != nil {
		t.Fatalf("AppendNote 1: %v", err)
	}
	if n1.Text != "第一条\n" {
		t.Fatalf("n1.Text = %q", n1.Text)
	}
	n2, err := lib.AppendNote(p.ID, "> 问题\n\n回答")
	if err != nil {
		t.Fatalf("AppendNote 2: %v", err)
	}
	want := "第一条\n\n> 问题\n\n回答\n"
	if n2.Text != want {
		t.Fatalf("n2.Text = %q, want %q", n2.Text, want)
	}
}

func TestNoteImagesAndCleanAndExportAndDelete(t *testing.T) {
	lib, p := testLibWithPaper(t)

	// Minimal valid PNG header + bytes.
	png1 := []byte("\x89PNG\r\n\x1a\npng-one-content")
	png2 := []byte("\x89PNG\r\n\x1a\npng-two-unused")
	png3 := []byte("\x89PNG\r\n\x1a\npng-three-in-conflict")

	name1, err := lib.AddNoteImage(p.ID, png1, "image/png")
	if err != nil {
		t.Fatalf("AddNoteImage 1: %v", err)
	}
	if !IsNoteImageName(name1) || !strings.HasSuffix(name1, ".png") {
		t.Fatalf("unexpected image name: %q", name1)
	}
	// Duplicate content produces same filename (idempotent).
	name1Dup, err := lib.AddNoteImage(p.ID, png1, "")
	if err != nil || name1Dup != name1 {
		t.Fatalf("duplicate image: got %q, %v; want %q", name1Dup, err, name1)
	}
	name2, err := lib.AddNoteImage(p.ID, png2, "image/png")
	if err != nil {
		t.Fatalf("AddNoteImage 2: %v", err)
	}
	name3, err := lib.AddNoteImage(p.ID, png3, "image/png")
	if err != nil {
		t.Fatalf("AddNoteImage 3: %v", err)
	}
	if _, err := lib.AddNoteImage(p.ID, []byte("plain text"), "text/plain"); err == nil {
		t.Fatal("expected error for unsupported mime")
	}

	// Reference name1 in notes.md and name3 in a WebDAV conflict copy.
	noteText := "# 笔记\n\n![](" + name1 + ")\n"
	if _, err := lib.SaveNote(p.ID, noteText, ""); err != nil {
		t.Fatalf("SaveNote: %v", err)
	}
	conflictName := "notes (冲突 MacBook 2026-01-02 150405).md"
	if err := os.WriteFile(filepath.Join(lib.Dir(p.ID), conflictName), []byte("![]("+name3+")\n"), 0o600); err != nil {
		t.Fatalf("write conflict: %v", err)
	}

	// Note() lists conflict copy.
	got, err := lib.Note(p.ID)
	if err != nil {
		t.Fatalf("Note: %v", err)
	}
	if len(got.Conflicts) != 1 || got.Conflicts[0].Name != conflictName {
		t.Fatalf("conflicts = %+v", got.Conflicts)
	}

	// CleanUnusedNoteImages removes only name2 (name1 in notes.md, name3 in conflict copy).
	removed, err := lib.CleanUnusedNoteImages(p.ID)
	if err != nil {
		t.Fatalf("CleanUnusedNoteImages: %v", err)
	}
	if !slices.Equal(removed, []string{name2}) {
		t.Fatalf("removed = %v, want [%s]", removed, name2)
	}
	if _, err := os.Stat(filepath.Join(lib.Dir(p.ID), name1)); err != nil {
		t.Fatalf("used image %s was deleted", name1)
	}
	if _, err := os.Stat(filepath.Join(lib.Dir(p.ID), name3)); err != nil {
		t.Fatalf("conflict-referenced image %s was deleted", name3)
	}

	// DeleteNoteConflict rejects invalid names and removes valid conflict copy.
	if err := lib.DeleteNoteConflict(p.ID, "notes.md"); err == nil {
		t.Fatal("DeleteNoteConflict should reject notes.md")
	}
	if err := lib.DeleteNoteConflict(p.ID, conflictName); err != nil {
		t.Fatalf("DeleteNoteConflict: %v", err)
	}

	// ExportNote writes sanitized <title>.md + referenced images only.
	outDir := filepath.Join(t.TempDir(), "export")
	exp, err := lib.ExportNote(p.ID, outDir)
	if err != nil {
		t.Fatalf("ExportNote: %v", err)
	}
	if filepath.Base(exp.MarkdownPath) != "Attention Is All You Need.md" {
		t.Fatalf("exported md = %q", exp.MarkdownPath)
	}
	if !slices.Equal(exp.Images, []string{name1}) {
		t.Fatalf("exported images = %v, want [%s]", exp.Images, name1)
	}
	exportedBytes, err := os.ReadFile(exp.MarkdownPath)
	if err != nil || string(exportedBytes) != noteText {
		t.Fatalf("exported md content = %q, err=%v", exportedBytes, err)
	}
	if _, err := os.Stat(filepath.Join(outDir, name1)); err != nil {
		t.Fatalf("exported image missing: %v", err)
	}

	// NoteTexts returns text map.
	texts := lib.NoteTexts()
	if texts[p.ID] != noteText {
		t.Fatalf("NoteTexts = %+v", texts)
	}

	// Delete paper removes notes.md and images along with paper folder.
	paperDir := lib.Dir(p.ID)
	if err := lib.Delete(p.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := os.Stat(paperDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("paper dir still exists after Delete")
	}
}
