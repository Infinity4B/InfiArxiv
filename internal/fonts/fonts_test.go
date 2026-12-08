package fonts

import (
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func os2WeightClass(data []byte) (uint16, error) {
	ts, err := tables(data, 0)
	if err != nil {
		return 0, err
	}
	for _, tb := range ts {
		if string(tb.tag[:]) == "OS/2" && tb.length >= 6 {
			return binary.BigEndian.Uint16(data[tb.offset+4:]), nil
		}
	}
	return 0, fmt.Errorf("no OS/2 table")
}

func checkTablesAligned(t *testing.T, data []byte) {
	t.Helper()
	ts, err := tables(data, 0)
	if err != nil || len(ts) < 8 {
		t.Fatalf("tables: %v, %d", err, len(ts))
	}
	for _, tb := range ts {
		if tb.offset%4 != 0 {
			t.Fatalf("table %s not aligned (offset %d)", tb.tag, tb.offset)
		}
	}
}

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
	checkTablesAligned(t, out)

	dir := t.TempDir()
	// Earlier versions wrote font0-regular.ttf / font0-bold.ttf with lighter
	// STSongti-SC-Bold; Prepare must remove them on migration.
	for _, stale := range []string{"font0-regular.ttf", "font0-bold.ttf"} {
		if err := os.WriteFile(filepath.Join(dir, stale), []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	r, b, err := Prepare(dir, Songti)
	if err != nil || r != "songtisc-regular.ttf" || b != "songtisc-bold.ttf" {
		t.Fatalf("prepare: %v %q %q", err, r, b)
	}
	regData, err := os.ReadFile(filepath.Join(dir, r))
	if err != nil || len(regData) < 1<<20 {
		t.Fatalf("regular face: %v (%d bytes)", err, len(regData))
	}
	boldData, err := os.ReadFile(filepath.Join(dir, b))
	if err != nil || len(boldData) < 1<<20 {
		t.Fatalf("bold face: %v (%d bytes)", err, len(boldData))
	}
	checkTablesAligned(t, regData)
	checkTablesAligned(t, boldData)
	if got := postScriptName(regData, 0); got != "STSongti-SC-Regular" {
		t.Fatalf("regular PostScript name = %q, want STSongti-SC-Regular", got)
	}
	if got := postScriptName(boldData, 0); got != "STSongti-SC-Black" {
		t.Fatalf("bold PostScript name = %q, want STSongti-SC-Black", got)
	}
	regW, err := os2WeightClass(regData)
	if err != nil {
		t.Fatalf("regular OS/2 weight: %v", err)
	}
	boldW, err := os2WeightClass(boldData)
	if err != nil {
		t.Fatalf("bold OS/2 weight: %v", err)
	}
	if boldW <= regW || regW != 400 || boldW != 900 {
		t.Fatalf("OS/2 usWeightClass regular=%d bold=%d, want 400 and 900 (bold > regular)", regW, boldW)
	}
	for _, stale := range []string{"font0-regular.ttf", "font0-bold.ttf"} {
		if _, err := os.Stat(filepath.Join(dir, stale)); !os.IsNotExist(err) {
			t.Fatalf("obsolete face %s kept: %v", stale, err)
		}
	}
}

func TestConcurrentPrepare(t *testing.T) {
	if _, err := os.Stat(macPairs[0].Regular.File); err != nil {
		t.Skip("no Songti on this system")
	}
	dir := t.TempDir()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, _, _ = Prepare(dir, Songti) }()
	}
	wg.Wait()
	for _, name := range []string{"songtisc-regular.ttf", "songtisc-bold.ttf"} {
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
	if name != symbolPrefix+"0.ttf" {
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
	if first := candidates[order(Songti)[0]].Prefix; first != "songtisc" && first != "winsongti" {
		t.Fatal("Songti does not come first for Songti")
	}
	if first := candidates[order(Heiti)[0]].Prefix; first != "heitisc" && first != "winyahei" {
		t.Fatal("STHeiti does not come first for Heiti")
	}
	if order("")[0] != order(Songti)[0] {
		t.Fatal("an unknown family is not Songti")
	}
}

func TestPrepareHeiti(t *testing.T) {
	if _, err := os.Stat(macPairs[1].Regular.File); err != nil {
		t.Skip("no STHeiti on this system")
	}
	dir := t.TempDir()
	// Traditional Chinese faces an earlier version wrote go.
	for _, stale := range []string{"font1-regular.ttf", "font1-bold.ttf"} {
		if err := os.WriteFile(filepath.Join(dir, stale), []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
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
		checkTablesAligned(t, data)
		if ps := postScriptName(data, 0); ps != want {
			t.Fatalf("%s is %q, want %q", name, ps, want)
		}
	}
	for _, stale := range []string{"font1-regular.ttf", "font1-bold.ttf"} {
		if _, err := os.Stat(filepath.Join(dir, stale)); !os.IsNotExist(err) {
			t.Fatalf("obsolete face %s kept: %v", stale, err)
		}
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

func TestPrepareBoldFallbackAndDegradation(t *testing.T) {
	// Cross-platform degradation test: when Bold and BoldFallback are absent,
	// Regular still succeeds and bold degrades cleanly to regular.
	t.Run("missing bold falls back to regular", func(t *testing.T) {
		srcDir := t.TempDir()
		fakeReg := filepath.Join(srcDir, "regular.ttf")
		// Plain (non-ttcf) sfnt bytes of at least 12 bytes pass Extract untouched.
		payload := make([]byte, 28)
		binary.BigEndian.PutUint16(payload[4:], 1)
		copy(payload[12:], "glyf")
		if err := os.WriteFile(fakeReg, payload, 0o600); err != nil {
			t.Fatal(err)
		}
		outDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(outDir, "font0-regular.ttf"), []byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
		pairs := []Pair{{
			Prefix:       "degrade",
			Regular:      Face{File: fakeReg},
			Bold:         Face{File: filepath.Join(srcDir, "missing-bold.ttf")},
			BoldFallback: Face{File: filepath.Join(srcDir, "missing-fallback.ttf")},
		}}
		r, b, err := prepare(outDir, pairs, []string{"font0-regular.ttf"})
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if r != "degrade-regular.ttf" || b != "degrade-regular.ttf" {
			t.Fatalf("got (%q, %q), want both degrade-regular.ttf", r, b)
		}
		if _, err := os.Stat(filepath.Join(outDir, "degrade-bold.ttf")); !os.IsNotExist(err) {
			t.Fatalf("unexpected bold file left behind: %v", err)
		}
		if _, err := os.Stat(filepath.Join(outDir, "font0-regular.ttf")); !os.IsNotExist(err) {
			t.Fatalf("stale file kept: %v", err)
		}
	})

	// macOS Songti TTC degradation: missing STSongti-SC-Black falls back to
	// STSongti-SC-Bold without breaking Regular extraction.
	t.Run("songti missing black falls back to bold", func(t *testing.T) {
		const path = "/System/Library/Fonts/Supplemental/Songti.ttc"
		if _, err := os.Stat(path); err != nil {
			t.Skip("no Songti on this system")
		}
		outDir := t.TempDir()
		pairs := []Pair{{
			Prefix:       "songtifb",
			Regular:      Face{File: path, Name: "STSongti-SC-Regular"},
			Bold:         Face{File: path, Name: "STSongti-SC-NonExistentBlack"},
			BoldFallback: Face{File: path, Name: "STSongti-SC-Bold"},
		}}
		r, b, err := prepare(outDir, pairs, nil)
		if err != nil {
			t.Fatalf("prepare: %v", err)
		}
		if r != "songtifb-regular.ttf" || b != "songtifb-bold.ttf" {
			t.Fatalf("got (%q, %q), want songtifb-regular/bold.ttf", r, b)
		}
		regData, err := os.ReadFile(filepath.Join(outDir, r))
		if err != nil {
			t.Fatal(err)
		}
		boldData, err := os.ReadFile(filepath.Join(outDir, b))
		if err != nil {
			t.Fatal(err)
		}
		if ps := postScriptName(regData, 0); ps != "STSongti-SC-Regular" {
			t.Fatalf("regular = %q, want STSongti-SC-Regular", ps)
		}
		if ps := postScriptName(boldData, 0); ps != "STSongti-SC-Bold" {
			t.Fatalf("bold fallback = %q, want STSongti-SC-Bold", ps)
		}
		regW, err := os2WeightClass(regData)
		if err != nil {
			t.Fatal(err)
		}
		boldW, err := os2WeightClass(boldData)
		if err != nil {
			t.Fatal(err)
		}
		if boldW <= regW {
			t.Fatalf("fallback weight %d not greater than regular %d", boldW, regW)
		}
	})
}

func TestWindowsFaces(t *testing.T) {
	system, user := t.TempDir(), t.TempDir()
	for _, file := range []string{"simsun.ttc", "msyh.ttc", "seguisym.ttf"} {
		if err := os.WriteFile(filepath.Join(system, file), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(user, "msyhbd.ttc"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	pairs, syms, _ := windowsCatalog([]string{system, user})
	if pairs[0].Regular.Name != "SimSun" || pairs[0].Bold.File != "" || pairs[1].Bold.File != filepath.Join(user, "msyhbd.ttc") || syms[0].File != filepath.Join(system, "seguisym.ttf") {
		t.Fatal(pairs, syms)
	}
	for _, tc := range []struct {
		r, b string
		want bool
	}{{"r", "r", true}, {"r", "heitisc-bold.ttf", true}, {"r", "winyahei-bold.ttf", false}, {"r", "songtisc-bold.ttf", false}} {
		if NeedsSyntheticBold(tc.r, tc.b) != tc.want {
			t.Fatal(tc)
		}
	}
}

func TestWindowsTTCName(t *testing.T) {
	const name = "MicrosoftYaHei"
	data := make([]byte, 62+2*len(name))
	copy(data, "ttcf")
	put16 := binary.BigEndian.PutUint16
	put32 := binary.BigEndian.PutUint32
	put32(data[8:], 1)
	put32(data[12:], 16)
	put16(data[20:], 1)
	copy(data[28:], "name")
	put32(data[36:], 44)
	put32(data[40:], uint32(len(data)-44))
	put16(data[46:], 1)
	put16(data[48:], 18)
	put16(data[50:], 3)
	put16(data[56:], 6)
	put16(data[58:], uint16(2*len(name)))
	for i, c := range name {
		put16(data[62+2*i:], uint16(c))
	}
	out, err := Extract(data, name)
	if err != nil || postScriptName(out, 0) != name {
		t.Fatal(err)
	}
}
