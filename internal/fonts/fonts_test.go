package fonts

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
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
	r, b, err := Prepare(dir, Songti)
	if err != nil || r == "" || b == "" {
		t.Fatalf("prepare: %v %q %q", err, r, b)
	}
	if st, err := os.Stat(filepath.Join(dir, r)); err != nil || st.Size() < 1<<20 {
		t.Fatalf("regular face: %v", err)
	}
}

func TestConcurrentPrepare(t *testing.T) {
	if _, err := os.Stat(candidates[0].Regular.File); err != nil {
		t.Skip("no Songti on this system")
	}
	dir := t.TempDir()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, _, _ = Prepare(dir, Songti) }()
	}
	wg.Wait()
	for _, name := range []string{"font0-regular.ttf", "font0-bold.ttf"} {
		st, err := os.Stat(filepath.Join(dir, name))
		if err != nil || st.Size() == 0 {
			t.Fatalf("font %s: %v", name, err)
		}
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

func TestOrderTriesEveryCandidateOnce(t *testing.T) {
	for _, family := range []string{Songti, Heiti, ""} {
		seen := map[int]bool{}
		for _, i := range order(family) {
			if i < 0 || i >= len(candidates) || seen[i] {
				t.Fatalf("%q: order %v", family, order(family))
			}
			seen[i] = true
		}
		if len(seen) != len(candidates) {
			t.Fatalf("%q: order %v misses candidates", family, order(family))
		}
	}
	if !strings.Contains(candidates[order(Songti)[0]].Regular.File, "Songti") {
		t.Fatal("Songti does not come first for Songti")
	}
	if !strings.Contains(candidates[order(Heiti)[0]].Regular.File, "STHeiti") {
		t.Fatal("STHeiti does not come first for Heiti")
	}
	if order("")[0] != order(Songti)[0] {
		t.Fatal("an unknown family is not Songti")
	}
}

func TestPrepareHeiti(t *testing.T) {
	if _, err := os.Stat(candidates[1].Regular.File); err != nil {
		t.Skip("no STHeiti on this system")
	}
	dir := t.TempDir()
	// A Traditional Chinese face an earlier version wrote goes.
	if err := os.WriteFile(filepath.Join(dir, "font1-regular.ttf"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, b, err := Prepare(dir, Heiti)
	if err != nil {
		t.Fatal(err)
	}
	if r != "heitisc-regular.ttf" || b != "heitisc-bold.ttf" {
		t.Fatalf("prepared %q %q", r, b)
	}
	// The Simplified Chinese faces, which the reader's Heiti SC is.
	for name, want := range map[string]string{r: "STHeitiSC-Light", b: "STHeitiSC-Medium"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if ps := postScriptName(data, 0); ps != want {
			t.Fatalf("%s is %q, want %q", name, ps, want)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "font1-regular.ttf")); !os.IsNotExist(err) {
		t.Fatalf("obsolete face kept: %v", err)
	}
	// Songti's files are apart from STHeiti's: switching back and forth
	// never mixes them up.
	if _, err := os.Stat(candidates[0].Regular.File); err == nil {
		rs, _, err := Prepare(dir, Songti)
		if err != nil || rs == r {
			t.Fatalf("songti: %v %q", err, rs)
		}
	}
}
