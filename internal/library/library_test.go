package library

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"infiarxiv/internal/arxiv"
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

func TestUpdateMetadataAndApplyArxiv(t *testing.T) {
	root := t.TempDir()
	l, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(t.TempDir(), "local.pdf")
	if err := os.WriteFile(src, []byte("%PDF-1.4\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := l.Import(src)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := l.AddTag(p.ID, "待读"); err != nil {
		t.Fatal(err)
	}
	beforeMod := p.ModifiedAt
	time.Sleep(2 * time.Millisecond)

	updated, err := l.UpdateMetadata(p.ID, Metadata{
		Title:     "  My   Local\nPaper  ",
		Authors:   []string{" Alice ", "", "Bob  Smith"},
		Published: " 2024 ",
		Abstract:  "  Some abstract  ",
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Title != "My Local Paper" {
		t.Errorf("title = %q", updated.Title)
	}
	if !slices.Equal(updated.Authors, []string{"Alice", "Bob Smith"}) {
		t.Errorf("authors = %q", updated.Authors)
	}
	if updated.Published != "2024" || updated.Abstract != "Some abstract" {
		t.Errorf("published=%q abstract=%q", updated.Published, updated.Abstract)
	}
	if !updated.ModifiedAt.After(beforeMod) {
		t.Errorf("ModifiedAt did not advance: before=%v after=%v", beforeMod, updated.ModifiedAt)
	}
	if _, err := l.UpdateMetadata(p.ID, Metadata{Title: "   "}); err == nil {
		t.Fatal("blank title accepted")
	}

	// Simulate an older app build reading and re-writing library.json:
	// no fields are lost and the new build still loads it cleanly.
	rawData, err := os.ReadFile(filepath.Join(root, IndexFile))
	if err != nil {
		t.Fatal(err)
	}
	var oldIndex []struct {
		ID           string        `json:"id"`
		ArxivID      string        `json:"arxivId,omitempty"`
		Version      string        `json:"version,omitempty"`
		Title        string        `json:"title"`
		Authors      []string      `json:"authors"`
		Abstract     string        `json:"abstract"`
		Categories   []string      `json:"categories"`
		Published    string        `json:"published,omitempty"`
		AbsURL       string        `json:"absUrl,omitempty"`
		File         string        `json:"file"`
		Starred      bool          `json:"starred"`
		AddedAt      time.Time     `json:"addedAt"`
		OpenedAt     time.Time     `json:"openedAt,omitzero"`
		ModifiedAt   time.Time     `json:"modifiedAt,omitzero"`
		LastPage     int           `json:"lastPage,omitempty"`
		Pages        int           `json:"pages,omitempty"`
		Translations []Translation `json:"translations"`
		Tags         []string      `json:"tags,omitempty"`
	}
	if err := json.Unmarshal(rawData, &oldIndex); err != nil {
		t.Fatalf("old reader decode: %v", err)
	}
	rewritten, err := json.MarshalIndent(oldIndex, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, IndexFile), rewritten, 0o600); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(root)
	if err != nil {
		t.Fatal(err)
	}
	got, err := reopened.Get(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Title != "My Local Paper" || got.Published != "2024" || !slices.Equal(got.Tags, []string{"待读"}) {
		t.Fatalf("after old round-trip: %+v", got)
	}

	// Applying arXiv metadata fills fields while preserving local ID, tags, and advancing ModifiedAt.
	prevMod := got.ModifiedAt
	time.Sleep(2 * time.Millisecond)
	enriched, err := reopened.ApplyArxivMetadata(p.ID, arxiv.Paper{
		ID:         "2401.01234",
		Version:    "v2",
		Title:      "Attention Is Still All You Need",
		Authors:    []string{"Jane Doe"},
		Abstract:   "Abstract text.",
		Categories: []string{"cs.CL", "cs.LG"},
		Published:  "2024-01-03T00:00:00Z",
		AbsURL:     "https://arxiv.org/abs/2401.01234v2",
	})
	if err != nil {
		t.Fatal(err)
	}
	if enriched.ID != p.ID || enriched.ArxivID != "2401.01234" || enriched.Version != "v2" {
		t.Errorf("enriched ids: %+v", enriched)
	}
	if !slices.Equal(enriched.Tags, []string{"待读"}) || !slices.Equal(enriched.Categories, []string{"cs.CL", "cs.LG"}) {
		t.Errorf("enriched tags/cats: %+v", enriched)
	}
	if !enriched.ModifiedAt.After(prevMod) {
		t.Errorf("ApplyArxivMetadata did not advance ModifiedAt")
	}
}

func TestSetPDFsRecordsExportVersionAndSyncTieBreak(t *testing.T) {
	l, p := sample(t)
	at := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	if _, err := l.SetTranslation(p.ID, Translation{Language: "zh-Hans", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	updated, err := l.SetPDFs(p.ID, "zh-Hans", at, "translated.zh-Hans.pdf", "", "heiti")
	if err != nil {
		t.Fatal(err)
	}
	tr := updated.TranslationFor("zh-Hans")
	if tr == nil || tr.PDFVersion != PDFExportVersion || tr.PDFFont != "heiti" {
		t.Fatalf("SetPDFs recorded %+v, want pdfVersion=%d pdfFont=heiti", tr, PDFExportVersion)
	}
	reopened, err := Open(l.Root())
	if err != nil {
		t.Fatal(err)
	}
	got, _ := reopened.Get(p.ID)
	if gtr := got.TranslationFor("zh-Hans"); gtr == nil || gtr.PDFVersion != PDFExportVersion {
		t.Fatalf("after reopen: %+v, want pdfVersion=%d", gtr, PDFExportVersion)
	}
	// Legacy translation JSON without pdfVersion unmarshals with PDFVersion == 0,
	// and newerTranslation prefers a higher PDFVersion when CreatedAt and PDF presence tie.
	var legacy Translation
	if err := json.Unmarshal([]byte(`{"language":"zh-Hans","file":"translated.zh-Hans.pdf"}`), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.PDFVersion != 0 {
		t.Fatalf("legacy PDFVersion = %d, want 0", legacy.PDFVersion)
	}
	oldTr := Translation{Language: "zh-Hans", CreatedAt: at, File: "translated.zh-Hans.pdf", PDFVersion: 0}
	newTr := Translation{Language: "zh-Hans", CreatedAt: at, File: "translated.zh-Hans.pdf", PDFVersion: PDFExportVersion}
	if !newerTranslation(newTr, oldTr) || newerTranslation(oldTr, newTr) {
		t.Fatalf("newerTranslation did not prefer higher PDFVersion (%d vs %d)", newTr.PDFVersion, oldTr.PDFVersion)
	}
}
