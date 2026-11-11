package fonts

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExtractSongti(t *testing.T) {
	const path = "/System/Library/Fonts/Supplemental/Songti.ttc"
	data, err := os.ReadFile(path)
	if err != nil {
		t.Skip("no Songti on this system")
	}
	out, err := Extract(data, "STSongti-SC-Regular")
	if err != nil {
		t.Fatal(err)
	}
	if got := postScriptName(out, 0); got != "STSongti-SC-Regular" {
		t.Fatalf("extracted %q", got)
	}
	ts, err := tables(out, 0)
	if err != nil || len(ts) < 8 {
		t.Fatalf("tables: %v, %d", err, len(ts))
	}
	for _, tb := range ts {
		if tb.offset%4 != 0 {
			t.Fatalf("table %s not aligned", tb.tag)
		}
	}
	dir := t.TempDir()
	r, b, err := Prepare(dir)
	if err != nil || r == "" || b == "" {
		t.Fatalf("prepare: %v %q %q", err, r, b)
	}
	if st, err := os.Stat(filepath.Join(dir, r)); err != nil || st.Size() < 1<<20 {
		t.Fatalf("regular face: %v", err)
	}
}

func TestPrepareSymbols(t *testing.T) {
	if _, err := os.Stat(symbols[0].File); err != nil {
		t.Skip("no Apple Symbols on this system")
	}
	dir := t.TempDir()
	name := PrepareSymbols(dir)
	if name != "symbols0.ttf" {
		t.Fatalf("prepared %q", name)
	}
	data, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	// TrueType outlines, which the PDF writer subsets.
	ts, err := tables(data, 0)
	if err != nil {
		t.Fatal(err)
	}
	glyf := false
	for _, tb := range ts {
		glyf = glyf || string(tb.tag[:]) == "glyf"
	}
	if !glyf {
		t.Fatal("no glyf table")
	}
	if again := PrepareSymbols(dir); again != name {
		t.Fatalf("prepared again %q", again)
	}
}
