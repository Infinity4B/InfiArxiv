// Package fonts finds the system's Chinese fonts for exported PDFs and
// writes each face as a standalone TrueType file, which the PDF writer
// subsets: only the glyphs a document uses are embedded.
package fonts

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"unicode/utf16"
)

var prepareMu sync.Mutex

// Face is a font face inside a file: a TrueType collection holds several.
type Face struct {
	File string
	// Name is the face's PostScript name, or "" for the collection's
	// first face.
	Name string
}

// Pair is a regular face for body text and a bold one for headings.
type Pair struct {
	// Prefix names the pair's files in the folder they are written to,
	// which keeps them: it changes whenever the faces do.
	Prefix        string
	Regular, Bold Face
	// BoldFallback is tried when Bold is absent from the font file, before
	// falling back to Regular.
	BoldFallback Face
}

// The families translations may be set in: Songti, a serif face that
// suits papers, and STHeiti, a sans-serif one.
const (
	Songti = "songti"
	Heiti  = "heiti"
)

// candidates are the fonts tried, Songti and STHeiti first in the order
// the family asks for (order), and Arial Unicode as the last fallback. All
// have TrueType outlines, which subset reliably.
var candidates = []Pair{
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

// obsolete are files earlier versions wrote, of faces no longer used:
// Songti's lighter STSongti-SC-Bold pair (font0) and the Traditional Chinese
// faces of STHeiti (font1).
var obsolete = []string{
	"font0-regular.ttf", "font0-bold.ttf",
	"font1-regular.ttf", "font1-bold.ttf",
}

// order is the indexes of candidates in the order tried for family:
// Songti first, unless STHeiti is asked for. An unknown family is Songti.
func order(family string) []int {
	if family == Heiti {
		return []int{1, 0, 2}
	}
	return []int{0, 1, 2}
}

// Prepare writes the regular and bold faces of family (Songti or Heiti)
// into dir, unless there already, and returns their file names in dir.
// Where the system lacks the family's fonts, another is used.
func Prepare(dir, family string) (regular, bold string, err error) {
	prepareMu.Lock()
	defer prepareMu.Unlock()
	idxs := order(family)
	ordered := make([]Pair, len(idxs))
	for i, idx := range idxs {
		ordered[i] = candidates[idx]
	}
	return prepare(dir, ordered, obsolete)
}

func prepare(dir string, pairs []Pair, stale []string) (regular, bold string, err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", "", err
	}
	for _, name := range stale {
		_ = os.Remove(filepath.Join(dir, name))
	}
	for _, c := range pairs {
		if _, err := os.Stat(c.Regular.File); err != nil {
			continue
		}
		regular = c.Prefix + "-regular.ttf"
		bold = c.Prefix + "-bold.ttf"
		if err := write(c.Regular, filepath.Join(dir, regular)); err != nil {
			continue
		}
		if err := write(c.Bold, filepath.Join(dir, bold)); err != nil {
			if c.BoldFallback.File == "" || write(c.BoldFallback, filepath.Join(dir, bold)) != nil {
				bold = regular
			}
		}
		return regular, bold, nil
	}
	return "", "", errors.New("没有找到可嵌入 PDF 的中文字体（宋体、黑体或 Arial Unicode）")
}

// symbols are the fonts tried in order for the symbols of formulas the
// Chinese fonts lack: ⊂ ⊆ ℝ ⊤ ∅ ∘ ⟨ ⟩ ≫ ⪰ ≔ and more. Apple Symbols has
// nearly all of them; Arial Unicode most. STIX's fonts have more, but CFF
// outlines, which the PDF writer's subsets break.
var symbols = []Face{
	{"/System/Library/Fonts/Apple Symbols.ttf", ""},
	{"/System/Library/Fonts/Supplemental/Arial Unicode.ttf", ""},
}

// PrepareSymbols writes the face for the symbols of formulas into dir,
// unless there already, and returns its file name in dir, or "" when the
// system has none: exported PDFs then use stand-ins for those symbols.
func PrepareSymbols(dir string) string {
	prepareMu.Lock()
	defer prepareMu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}
	for i, f := range symbols {
		if _, err := os.Stat(f.File); err != nil {
			continue
		}
		name := fmt.Sprintf("symbols%d.ttf", i)
		if write(f, filepath.Join(dir, name)) == nil {
			return name
		}
	}
	return ""
}

func write(face Face, dest string) error {
	if st, err := os.Stat(dest); err == nil && st.Size() > 0 {
		return nil
	}
	data, err := os.ReadFile(face.File)
	if err != nil {
		return err
	}
	out, err := Extract(data, face.Name)
	if err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(dest), ".infiarxiv-font-*")
	if err != nil {
		return err
	}
	tmp := tmpFile.Name()
	defer os.Remove(tmp)
	if err := tmpFile.Chmod(0o600); err != nil {
		tmpFile.Close()
		return err
	}
	if _, err := tmpFile.Write(out); err != nil {
		tmpFile.Close()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, dest); err != nil {
		return err
	}
	return nil
}

// Extract returns the face named name (a PostScript name; "" for the
// first) of a TrueType collection as a standalone font. A plain font is
// returned as it is.
func Extract(data []byte, name string) ([]byte, error) {
	if len(data) < 12 {
		return nil, errors.New("字体文件无效")
	}
	if string(data[:4]) != "ttcf" {
		return data, nil
	}
	n := int(binary.BigEndian.Uint32(data[8:]))
	if n <= 0 || 12+4*n > len(data) {
		return nil, errors.New("字体集合无效")
	}
	for i := range n {
		off := int(binary.BigEndian.Uint32(data[12+4*i:]))
		if name == "" || postScriptName(data, off) == name {
			return standalone(data, off)
		}
	}
	return nil, fmt.Errorf("字体集合中没有 %s", name)
}

type table struct {
	tag                 [4]byte
	sum, offset, length uint32
}

func tables(data []byte, off int) ([]table, error) {
	if off+12 > len(data) {
		return nil, errors.New("字体无效")
	}
	n := int(binary.BigEndian.Uint16(data[off+4:]))
	if off+12+16*n > len(data) {
		return nil, errors.New("字体无效")
	}
	out := make([]table, n)
	for i := range n {
		r := data[off+12+16*i:]
		copy(out[i].tag[:], r[:4])
		out[i].sum = binary.BigEndian.Uint32(r[4:])
		out[i].offset = binary.BigEndian.Uint32(r[8:])
		out[i].length = binary.BigEndian.Uint32(r[12:])
		if int(out[i].offset)+int(out[i].length) > len(data) {
			return nil, errors.New("字体表越界")
		}
	}
	return out, nil
}

// standalone copies the face at off and its tables into a new font file.
func standalone(data []byte, off int) ([]byte, error) {
	ts, err := tables(data, off)
	if err != nil {
		return nil, err
	}
	n := len(ts)
	head := 12 + 16*n
	size := head
	for _, t := range ts {
		size += int(t.length+3) &^ 3
	}
	out := make([]byte, size)
	copy(out[:4], data[off:off+4]) // sfnt version
	binary.BigEndian.PutUint16(out[4:], uint16(n))
	es := 0
	for 1<<(es+1) <= n {
		es++
	}
	binary.BigEndian.PutUint16(out[6:], uint16(16<<es))
	binary.BigEndian.PutUint16(out[8:], uint16(es))
	binary.BigEndian.PutUint16(out[10:], uint16(16*n-16<<es))
	pos := head
	for i, t := range ts {
		r := out[12+16*i:]
		copy(r[:4], t.tag[:])
		binary.BigEndian.PutUint32(r[4:], t.sum)
		binary.BigEndian.PutUint32(r[8:], uint32(pos))
		binary.BigEndian.PutUint32(r[12:], t.length)
		copy(out[pos:], data[t.offset:t.offset+t.length])
		pos += int(t.length+3) &^ 3
	}
	return out, nil
}

// postScriptName reads name ID 6 of the face at off.
func postScriptName(data []byte, off int) string {
	ts, err := tables(data, off)
	if err != nil {
		return ""
	}
	for _, t := range ts {
		if string(t.tag[:]) != "name" || t.length < 6 {
			continue
		}
		o := int(t.offset)
		count := int(binary.BigEndian.Uint16(data[o+2:]))
		strs := o + int(binary.BigEndian.Uint16(data[o+4:]))
		for j := range count {
			r := o + 6 + 12*j
			if r+12 > len(data) {
				break
			}
			pid := binary.BigEndian.Uint16(data[r:])
			nid := binary.BigEndian.Uint16(data[r+6:])
			l := int(binary.BigEndian.Uint16(data[r+8:]))
			so := strs + int(binary.BigEndian.Uint16(data[r+10:]))
			if nid != 6 || so+l > len(data) {
				continue
			}
			b := data[so : so+l]
			switch pid {
			case 3, 0: // UTF-16BE
				u := make([]uint16, len(b)/2)
				for k := range u {
					u[k] = binary.BigEndian.Uint16(b[2*k:])
				}
				return string(utf16.Decode(u))
			case 1: // Mac Roman, ASCII for PostScript names
				return string(b)
			}
		}
	}
	return ""
}
