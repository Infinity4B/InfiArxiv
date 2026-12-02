package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"infiarxiv/internal/arxiv"
)

func addPaper(t *testing.T, l *Library, id string) Paper {
	t.Helper()
	src := filepath.Join(t.TempDir(), "paper.pdf")
	if err := os.WriteFile(src, []byte("%PDF-1.4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := l.AddArxiv(arxiv.Paper{ID: id, Version: "v1", Title: "Paper " + id}, src)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestAddArxivRejectsUnsafeIDs(t *testing.T) {
	l, err := Open(filepath.Join(t.TempDir(), "library"))
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"..", ".", "", "library.json", "../escape", "a/b"} {
		src := filepath.Join(t.TempDir(), "paper.pdf")
		if err := os.WriteFile(src, []byte("%PDF-1.4\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := l.AddArxiv(arxiv.Paper{ID: id, Title: "unsafe"}, src); err == nil {
			t.Errorf("AddArxiv(%q) succeeded", id)
		}
	}
}

func tagsOf(t *testing.T, l *Library, id string) []string {
	t.Helper()
	p, err := l.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	return p.Tags
}

func wantList(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if want == nil {
		want = []string{}
	}
	if got == nil {
		got = []string{}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("%s = %q, want %q", what, got, want)
	}
}

func TestOldIndexHasNoCategories(t *testing.T) {
	root := t.TempDir()
	old := `[{"id":"2401.00001","title":"Old","authors":[],"abstract":"","categories":[],"file":"paper.pdf","starred":true,"addedAt":"2024-01-01T00:00:00Z","translations":[]}]`
	if err := os.WriteFile(filepath.Join(root, "library.json"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "categories", l.Categories())
	wantList(t, "tags", tagsOf(t, l, "2401.00001"))
	if p, _ := l.Get("2401.00001"); !p.Starred {
		t.Fatal("old paper lost its star")
	}
}

func TestSetTagsPersists(t *testing.T) {
	root := t.TempDir()
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	addPaper(t, l, "2401.00001")
	addPaper(t, l, "2401.00002")
	if _, err := l.SetTags("2401.00001", []string{" KV  Cache ", "推理加速", "KV Cache"}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.AddTag("2401.00002", "推理加速"); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetTags("2401.00001", []string{""}); err == nil {
		t.Fatal("empty category name accepted")
	}
	if _, err := l.SetTags("missing", []string{"x"}); err == nil {
		t.Fatal("tags set on a missing paper")
	}

	l, err = Open(root)
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "tags of 1", tagsOf(t, l, "2401.00001"), "KV Cache", "推理加速")
	wantList(t, "tags of 2", tagsOf(t, l, "2401.00002"), "推理加速")
	wantList(t, "categories", l.Categories(), "KV Cache", "推理加速")

	// Clearing a paper's tags keeps the category, now empty.
	if _, err := l.SetTags("2401.00002", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetTags("2401.00001", []string{}); err != nil {
		t.Fatal(err)
	}
	wantList(t, "categories", l.Categories(), "KV Cache", "推理加速")
	data, _ := os.ReadFile(filepath.Join(root, "library.json"))
	var raw []map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	for _, p := range raw {
		if _, ok := p["tags"]; ok {
			t.Fatalf("empty tags written: %v", p["tags"])
		}
	}
}

func TestReAddKeepsTags(t *testing.T) {
	l, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	addPaper(t, l, "2401.00001")
	if _, err := l.AddTag("2401.00001", "KV Cache"); err != nil {
		t.Fatal(err)
	}
	addPaper(t, l, "2401.00001")
	wantList(t, "tags", tagsOf(t, l, "2401.00001"), "KV Cache")
}

func TestCreateRenameDeleteReorder(t *testing.T) {
	root := t.TempDir()
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	addPaper(t, l, "a")
	addPaper(t, l, "b")
	for _, n := range []string{"KV Cache", "推理加速", "Agents", "KV Cache"} {
		if _, err := l.CreateCategory(n); err != nil {
			t.Fatal(err)
		}
	}
	wantList(t, "categories", l.Categories(), "KV Cache", "推理加速", "Agents")
	if _, err := l.CreateCategory("   "); err == nil {
		t.Fatal("blank category created")
	}
	if _, err := l.SetTags("a", []string{"KV Cache", "Agents"}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetTags("b", []string{"KV Cache", "推理加速"}); err != nil {
		t.Fatal(err)
	}

	// Rename keeps the place and updates every paper.
	list, err := l.RenameCategory("KV Cache", "缓存")
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "after rename", list, "缓存", "推理加速", "Agents")
	wantList(t, "tags of a", tagsOf(t, l, "a"), "缓存", "Agents")
	wantList(t, "tags of b", tagsOf(t, l, "b"), "缓存", "推理加速")
	if _, err := l.RenameCategory("nope", "x"); err == nil {
		t.Fatal("renamed a missing category")
	}

	// Renaming onto an existing category merges the two.
	list, err = l.RenameCategory("推理加速", "缓存")
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "after merge", list, "缓存", "Agents")
	wantList(t, "tags of b", tagsOf(t, l, "b"), "缓存")

	list, err = l.ReorderCategories([]string{"Agents", "unknown"})
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "after reorder", list, "Agents", "缓存")

	// Deleting keeps the papers.
	list, err = l.DeleteCategory("缓存")
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "after delete", list, "Agents")
	wantList(t, "tags of a", tagsOf(t, l, "a"), "Agents")
	wantList(t, "tags of b", tagsOf(t, l, "b"))
	if len(l.List()) != 2 {
		t.Fatal("deleting a category removed papers")
	}

	l, err = Open(root)
	if err != nil {
		t.Fatal(err)
	}
	wantList(t, "after reopen", l.Categories(), "Agents")
	wantList(t, "tags of a", tagsOf(t, l, "a"), "Agents")
}

func TestCategoriesWithoutListFile(t *testing.T) {
	root := t.TempDir()
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	addPaper(t, l, "a")
	if _, err := l.SetTags("a", []string{"Zeta", "Alpha"}); err != nil {
		t.Fatal(err)
	}
	// A library copied without the list still shows its papers' categories.
	if err := os.Remove(filepath.Join(root, CategoriesFile)); err != nil {
		t.Fatal(err)
	}
	wantList(t, "categories", l.Categories(), "Alpha", "Zeta")
	// A broken list is ignored, not fatal.
	if err := os.WriteFile(filepath.Join(root, CategoriesFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	wantList(t, "categories", l.Categories(), "Alpha", "Zeta")
}

func TestTagColorsLifecycle(t *testing.T) {
	root := t.TempDir()
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(l.TagColors()) != 0 {
		t.Fatalf("expected empty tag colors, got %v", l.TagColors())
	}
	if _, err := l.CreateCategory("KV Cache"); err != nil {
		t.Fatal(err)
	}
	if _, err := l.CreateCategory("推理加速"); err != nil {
		t.Fatal(err)
	}
	colors, err := l.SetTagColor("KV Cache", "Blue")
	if err != nil {
		t.Fatal(err)
	}
	if colors["KV Cache"] != "blue" {
		t.Fatalf("color = %q, want blue", colors["KV Cache"])
	}
	if _, err := l.SetTagColor("推理加速", "#3b82f6"); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetTagColor("KV Cache", "bad color!"); err == nil {
		t.Fatal("invalid color accepted")
	}

	// categories.json remains a plain string array for older app versions.
	catBytes, err := os.ReadFile(filepath.Join(root, CategoriesFile))
	if err != nil {
		t.Fatal(err)
	}
	var oldCats []string
	if err := json.Unmarshal(catBytes, &oldCats); err != nil {
		t.Fatalf("categories.json no longer a []string: %v", err)
	}

	// Renaming carries the color over.
	if _, err := l.RenameCategory("KV Cache", "缓存"); err != nil {
		t.Fatal(err)
	}
	colors = l.TagColors()
	if colors["缓存"] != "blue" || colors["KV Cache"] != "" {
		t.Fatalf("after rename: %v", colors)
	}

	// Deleting removes the color entry.
	if _, err := l.DeleteCategory("缓存"); err != nil {
		t.Fatal(err)
	}
	colors = l.TagColors()
	if _, exists := colors["缓存"]; exists {
		t.Fatalf("after delete: %v", colors)
	}

	// Clearing a color removes it from the map.
	colors, err = l.SetTagColor("推理加速", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(colors) != 0 {
		t.Fatalf("after clear: %v", colors)
	}

	// Reopening tolerates missing or malformed tagcolors.json.
	if err := os.WriteFile(filepath.Join(root, TagColorsFile), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	l2, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(l2.TagColors()) != 0 {
		t.Fatalf("broken tagcolors.json not ignored: %v", l2.TagColors())
	}
}
