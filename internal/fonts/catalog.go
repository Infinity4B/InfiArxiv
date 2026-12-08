package fonts

import (
	"os"
	"path/filepath"
	"runtime"
)

// candidates are the fonts tried, Songti and STHeiti first in the order
// the family asks for (order), and Arial Unicode as the last fallback. All
// have TrueType outlines, which subset reliably.
var macPairs = []Pair{
	// STSongti-SC-Black (usWeightClass 900) matches English bold contrast at
	// paper body sizes; STSongti-SC-Bold (700) is kept as fallback.
	{
		Prefix:       "songtisc",
		Regular:      Face{"/System/Library/Fonts/Supplemental/Songti.ttc", "STSongti-SC-Regular"},
		Bold:         Face{"/System/Library/Fonts/Supplemental/Songti.ttc", "STSongti-SC-Black"},
		BoldFallback: Face{"/System/Library/Fonts/Supplemental/Songti.ttc", "STSongti-SC-Bold"},
	},
	// The Simplified Chinese faces, Heiti SC's, as the reader shows: the
	// collections' first are the Traditional ones.
	{
		Prefix:  "heitisc",
		Regular: Face{"/System/Library/Fonts/STHeiti Light.ttc", "STHeitiSC-Light"},
		Bold:    Face{"/System/Library/Fonts/STHeiti Medium.ttc", "STHeitiSC-Medium"},
	},
	{
		Prefix:  "font2",
		Regular: Face{"/System/Library/Fonts/Supplemental/Arial Unicode.ttf", ""},
		Bold:    Face{"/System/Library/Fonts/Supplemental/Arial Unicode.ttf", ""},
	},
}

// symbols are the fonts tried in order for the symbols of formulas the
// Chinese fonts lack: ⊂ ⊆ ℝ ⊤ ∅ ∘ ⟨ ⟩ ≫ ⪰ ≔ and more. Apple Symbols has
// nearly all of them; Arial Unicode most. STIX's fonts have more, but CFF
// outlines, which the PDF writer's subsets break.
var macSymbols = []Face{
	{"/System/Library/Fonts/Apple Symbols.ttf", ""},
	{"/System/Library/Fonts/Supplemental/Arial Unicode.ttf", ""},
}

var candidates, symbols, symbolPrefix = catalog()

func catalog() ([]Pair, []Face, string) {
	if runtime.GOOS != "windows" {
		return macPairs, macSymbols, "symbols"
	}
	var dirs []string
	if root := os.Getenv("WINDIR"); root != "" {
		dirs = append(dirs, filepath.Join(root, "Fonts"))
	}
	if root := os.Getenv("LOCALAPPDATA"); root != "" {
		dirs = append(dirs, filepath.Join(root, "Microsoft", "Windows", "Fonts"))
	}
	return windowsCatalog(dirs)
}

func windowsCatalog(dirs []string) ([]Pair, []Face, string) {
	face := func(file, name string) Face {
		for _, dir := range dirs {
			path := filepath.Join(dir, file)
			if st, err := os.Stat(path); err == nil && st.Mode().IsRegular() {
				return Face{path, name}
			}
		}
		return Face{}
	}
	return []Pair{
		{Prefix: "winsongti", Regular: face("simsun.ttc", "SimSun")},
		{Prefix: "winyahei", Regular: face("msyh.ttc", "MicrosoftYaHei"), Bold: face("msyhbd.ttc", "MicrosoftYaHei-Bold")},
		{Prefix: "windeng", Regular: face("deng.ttf", ""), Bold: face("dengb.ttf", "")},
		{Prefix: "winheiti", Regular: face("simhei.ttf", "")},
	}, []Face{face("seguisym.ttf", ""), face("cambria.ttc", "CambriaMath"), face("arialuni.ttf", "")}, "winsymbols"
}
