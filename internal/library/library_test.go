package library

import (
	"os"
	"path/filepath"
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
	if _, err := l.SetPDFs(p.ID, "zh-Hans", at, "translated.zh-Hans.pdf", "bilingual.zh-Hans.pdf"); err != nil {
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
