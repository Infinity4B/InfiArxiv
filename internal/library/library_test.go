package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestOpenForgetsMissingPDFs(t *testing.T) {
	l, p := sample(t)
	at := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	if _, err := l.SetTranslation(p.ID, Translation{Language: "zh-Hans", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	// sample wrote the translated PDF; the bilingual one is not there.
	if _, err := l.SetPDFs(p.ID, "zh-Hans", at, "translated.zh-Hans.pdf", "bilingual.zh-Hans.pdf", "songti"); err != nil {
		t.Fatal(err)
	}
	again, err := Open(l.Root())
	if err != nil {
		t.Fatal(err)
	}
	got, _ := again.Get(p.ID)
	if tr := got.TranslationFor("zh-Hans"); tr.File != "translated.zh-Hans.pdf" || tr.Bilingual != "" {
		t.Errorf("after reopening: file %q, bilingual %q; want the missing bilingual PDF forgotten", tr.File, tr.Bilingual)
	}
	// The library folder holds the index and the paper's folder only.
	entries, err := os.ReadDir(l.Root())
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || !IsLibrary(l.Root()) {
		t.Errorf("library folder holds %d entries", len(entries))
	}
	if _, err := os.Stat(filepath.Join(l.Root(), p.ID, "paper.pdf")); err != nil {
		t.Error(err)
	}
}

func TestListOrder(t *testing.T) {
	l, err := Open(filepath.Join(t.TempDir(), "library"))
	if err != nil {
		t.Fatal(err)
	}
	day := func(d int) time.Time { return time.Date(2026, 11, d, 10, 0, 0, 0, time.UTC) }
	l.papers = map[string]*Paper{
		// Opened after the others were added: first.
		"old": {ID: "old", AddedAt: day(1), OpenedAt: day(9)},
		"new": {ID: "new", AddedAt: day(5)},
		// Added as late as each other and never opened: by ID.
		"b": {ID: "b", AddedAt: day(3)},
		"a": {ID: "a", AddedAt: day(3)},
		// Starred and translated, yet only the times count.
		"starred": {ID: "starred", AddedAt: day(2), ModifiedAt: day(10), Starred: true},
	}
	var got []string
	for range 20 {
		got = got[:0]
		for _, p := range l.List() {
			got = append(got, p.ID)
		}
		if want := []string{"old", "new", "a", "b", "starred"}; !slices.Equal(got, want) {
			t.Fatalf("List() = %v, want %v", got, want)
		}
	}
}

func TestMarkOpenedKeepsPageCount(t *testing.T) {
	l, p := sample(t)
	if err := l.MarkOpened(p.ID, 4, 30); err != nil {
		t.Fatal(err)
	}
	// Opened without knowing the pages (the paper is still loading): the
	// count noted stays, as does the page.
	if err := l.MarkOpened(p.ID, 0, 0); err != nil {
		t.Fatal(err)
	}
	again, err := Open(l.Root())
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := again.Get(p.ID); got.Pages != 30 || got.LastPage != 4 {
		t.Errorf("after reopening: page %d of %d, want 4 of 30", got.LastPage, got.Pages)
	}
}

// An index with page counts is read by earlier versions, which ignore the
// field, and theirs lacks it: both must load.
func TestPageCountIndexCompatible(t *testing.T) {
	data, err := json.Marshal(Paper{ID: "a", Pages: 12, LastPage: 3})
	if err != nil {
		t.Fatal(err)
	}
	var old struct {
		ID       string `json:"id"`
		LastPage int    `json:"lastPage"`
	}
	if err := json.Unmarshal(data, &old); err != nil || old.LastPage != 3 {
		t.Errorf("earlier reader: %+v, %v", old, err)
	}
	var p Paper
	if err := json.Unmarshal([]byte(`{"id":"a","lastPage":3}`), &p); err != nil || p.Pages != 0 || p.LastPage != 3 {
		t.Errorf("index without pages: %+v, %v", p, err)
	}
	if out, _ := json.Marshal(Paper{ID: "a"}); strings.Contains(string(out), "pages") {
		t.Errorf("unknown page count written: %s", out)
	}
}
