package library

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func at(min int) time.Time { return time.Date(2026, 11, 10, 12, min, 0, 0, time.UTC) }

func TestMergeIndexKeepsNewerPaperAndMergesTranslations(t *testing.T) {
	local := []Paper{
		{ID: "a", Title: "local a", Version: "v1", ModifiedAt: at(5), OpenedAt: at(9), LastPage: 3,
			Translations: []Translation{{Language: "zh-Hans", CreatedAt: at(4), Partial: true}}},
		{ID: "b", Title: "local b", ModifiedAt: at(1)},
		{ID: "only-local", ModifiedAt: at(1)},
	}
	remote := []Paper{
		{ID: "a", Title: "remote a", Version: "v1", ModifiedAt: at(6), OpenedAt: at(2), LastPage: 1,
			Translations: []Translation{{Language: "zh-Hans", CreatedAt: at(4), File: "translated.zh-Hans.pdf"}, {Language: "ja", CreatedAt: at(3)}}},
		{ID: "b", Title: "remote b", ModifiedAt: at(0)},
		{ID: "only-remote", ModifiedAt: at(1)},
	}
	got := map[string]Paper{}
	for _, p := range MergeIndex(local, remote, nil) {
		got[p.ID] = p
	}
	if len(got) != 4 {
		t.Fatalf("merged %d papers", len(got))
	}
	a := got["a"]
	if a.Title != "remote a" || a.LastPage != 3 || !a.OpenedAt.Equal(at(9)) || len(a.Translations) != 2 {
		t.Errorf("a = %+v", a)
	}
	if tr := a.TranslationFor("zh-Hans"); tr.Partial || tr.File == "" {
		t.Errorf("a's zh-Hans translation is not the finished one: %+v", tr)
	}
	if got["b"].Title != "local b" {
		t.Errorf("b = %q", got["b"].Title)
	}
}

func TestMergeIndexDropsDeletedPapers(t *testing.T) {
	local := []Paper{{ID: "old", ModifiedAt: at(1)}, {ID: "edited", ModifiedAt: at(8)}, {ID: "legacy", AddedAt: at(0)}}
	deleted := map[string]time.Time{"old": at(5), "edited": at(5), "legacy": at(5)}
	merged := MergeIndex(local, nil, deleted)
	if len(merged) != 1 || merged[0].ID != "edited" {
		t.Errorf("merged %+v", merged)
	}
}

func TestMergeIndexTranslationsOfAnotherVersion(t *testing.T) {
	local := []Paper{{ID: "a", Version: "v2", ModifiedAt: at(9), Translations: []Translation{}}}
	remote := []Paper{{ID: "a", Version: "v1", ModifiedAt: at(1), Translations: []Translation{{Language: "zh-Hans", CreatedAt: at(1)}}}}
	if m := MergeIndex(local, remote, nil); len(m[0].Translations) != 0 {
		t.Errorf("translations of v1 kept for v2: %+v", m[0].Translations)
	}
}

func TestEncodeIndexIsStable(t *testing.T) {
	papers := []Paper{{ID: "b", AddedAt: at(1)}, {ID: "a", AddedAt: at(1)}, {ID: "c", AddedAt: at(2)}}
	x, err := EncodeIndex(papers)
	if err != nil {
		t.Fatal(err)
	}
	y, _ := EncodeIndex([]Paper{papers[2], papers[1], papers[0]})
	if string(x) != string(y) {
		t.Error("equal indexes encode differently")
	}
}

func TestIndexWithoutModifiedAtLoads(t *testing.T) {
	root := t.TempDir()
	old := `[{"id":"2401.00001","title":"Old","authors":[],"abstract":"","categories":[],"file":"paper.pdf","starred":true,"addedAt":"2024-01-01T00:00:00Z","translations":null}]`
	if err := os.WriteFile(filepath.Join(root, IndexFile), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	p, err := l.Get("2401.00001")
	if err != nil || !p.Starred || p.Translations == nil || !p.Modified().Equal(time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("paper %+v, %v", p, err)
	}
	// Opening keeps the paper unmodified; changing it does not.
	if err := l.MarkOpened(p.ID, 4, 0); err != nil {
		t.Fatal(err)
	}
	if p, _ = l.Get(p.ID); !p.ModifiedAt.IsZero() || p.LastPage != 4 {
		t.Errorf("after opening: %+v", p)
	}
	if p, _ = l.Update(p.ID, func(p *Paper) { p.Starred = false }); p.ModifiedAt.IsZero() {
		t.Error("Update did not record the change")
	}
}

func TestCommitRemovesFolders(t *testing.T) {
	l, p := sample(t)
	before, after, err := l.Commit(func(root string, cur []Paper) ([]Paper, []string, error) {
		if root != l.Root() || len(cur) != 1 {
			t.Errorf("root %q, %d papers", root, len(cur))
		}
		return nil, []string{p.ID, "../escape"}, nil
	})
	if err != nil || len(before) != 1 || len(after) != 0 {
		t.Fatalf("before %d after %d: %v", len(before), len(after), err)
	}
	if _, err := os.Stat(l.Dir(p.ID)); !os.IsNotExist(err) {
		t.Error("the paper's folder is still there")
	}
	if l.Has(p.ID) {
		t.Error("the paper is still in the library")
	}
}

func TestMergeKeepsPageCountOfEarlierVersions(t *testing.T) {
	// The remote index was last saved by an earlier version, which drops
	// the page count but changed the paper later.
	local := []Paper{{ID: "a", Version: "v1", ModifiedAt: at(1), OpenedAt: at(2), Pages: 30}}
	remote := []Paper{{ID: "a", Version: "v1", ModifiedAt: at(5)}}
	if got := MergeIndex(local, remote, nil)[0]; got.Pages != 30 {
		t.Errorf("pages = %d, want 30", got.Pages)
	}
	// Another version of the paper has other pages.
	remote[0].Version = "v2"
	if got := MergeIndex(local, remote, nil)[0]; got.Pages != 0 {
		t.Errorf("pages = %d, want none for another version", got.Pages)
	}
	// The winner's own count stays.
	remote[0].Version, remote[0].Pages = "v1", 31
	if got := MergeIndex(local, remote, nil)[0]; got.Pages != 31 {
		t.Errorf("pages = %d, want 31", got.Pages)
	}
}
