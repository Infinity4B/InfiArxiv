package library

import (
	"bytes"
	"cmp"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// AnnotationsFile is the filename of a paper's highlights and annotations
// inside its folder. It lives at the top level so WebDAV sync picks it up.
const AnnotationsFile = "annotations.json"

// AnnotationsVersion is the current schema version of annotations.json.
const AnnotationsVersion = 1

// AnnotationTombstoneTTL is how long soft-deleted annotation tombstones are
// retained before being pruned on save so WebDAV sync propagates deletions.
const AnnotationTombstoneTTL = 90 * 24 * time.Hour

// Allowed values for Annotation.Kind, Annotation.Color, and Annotation.Side.
var (
	AnnotationKinds  = []string{"highlight", "underline", "note"}
	AnnotationColors = []string{"yellow", "green", "blue", "pink", "purple"}
	AnnotationSides  = []string{"original", "translation"}
)

// AnnotationSpan identifies a character range within a single translated block
// when a selection spans multiple blocks.
type AnnotationSpan struct {
	Segment string `json:"segment"`
	Range   [2]int `json:"range"`
	Text    string `json:"text,omitempty"`
}

// Annotation represents a highlight, underline, or note on either the original
// PDF (by scale-1 top-left page rects) or a translation (by segment + range).
type Annotation struct {
	ID         string           `json:"id"`
	Kind       string           `json:"kind"`
	Color      string           `json:"color"`
	Side       string           `json:"side"`
	Page       int              `json:"page"`
	Rects      [][4]float64     `json:"rects,omitempty"`
	Segment    string           `json:"segment,omitempty"`
	Range      *[2]int          `json:"range,omitempty"`
	Spans      []AnnotationSpan `json:"spans,omitempty"`
	Language   string           `json:"language,omitempty"`
	Text       string           `json:"text"`
	Comment    string           `json:"comment,omitempty"`
	CreatedAt  time.Time        `json:"createdAt"`
	ModifiedAt time.Time        `json:"modifiedAt"`
	Deleted    bool             `json:"deleted"`
}

// AnnotationsFileData is the JSON structure persisted in annotations.json.
type AnnotationsFileData struct {
	Version int          `json:"version"`
	Items   []Annotation `json:"items"`
}

func newAnnotationID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return "ann-" + hex.EncodeToString(b)
}

func cloneAnnotation(a Annotation) Annotation {
	c := a
	c.Rects = slices.Clone(a.Rects)
	if a.Range != nil {
		r := *a.Range
		c.Range = &r
	}
	c.Spans = slices.Clone(a.Spans)
	return c
}

// DecodeAnnotations parses annotations.json bytes. Empty input returns an empty
// v1 structure.
func DecodeAnnotations(data []byte) (AnnotationsFileData, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return AnnotationsFileData{Version: AnnotationsVersion, Items: []Annotation{}}, nil
	}
	var f AnnotationsFileData
	if err := json.Unmarshal(data, &f); err != nil {
		return AnnotationsFileData{}, fmt.Errorf("批注文件无法读取：%w", err)
	}
	if f.Version == 0 {
		f.Version = AnnotationsVersion
	}
	if f.Items == nil {
		f.Items = []Annotation{}
	}
	out := f.Items[:0]
	for _, it := range f.Items {
		if strings.TrimSpace(it.ID) == "" {
			continue
		}
		out = append(out, it)
	}
	f.Items = out
	return f, nil
}

// EncodeAnnotations encodes annotations deterministically (sorted by CreatedAt,
// then ID) so identical sets produce identical bytes.
func EncodeAnnotations(f AnnotationsFileData) ([]byte, error) {
	out := AnnotationsFileData{
		Version: AnnotationsVersion,
		Items:   make([]Annotation, len(f.Items)),
	}
	for i, it := range f.Items {
		out.Items[i] = cloneAnnotation(it)
	}
	slices.SortFunc(out.Items, func(a, b Annotation) int {
		if c := a.CreatedAt.Compare(b.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return json.MarshalIndent(out, "", "  ")
}

// PruneAnnotationTombstones drops soft-deleted items whose ModifiedAt is older
// than AnnotationTombstoneTTL relative to now.
func PruneAnnotationTombstones(items []Annotation, now time.Time) []Annotation {
	out := make([]Annotation, 0, len(items))
	for _, it := range items {
		if it.Deleted && !it.ModifiedAt.IsZero() && now.Sub(it.ModifiedAt) > AnnotationTombstoneTTL {
			continue
		}
		out = append(out, cloneAnnotation(it))
	}
	return out
}

// MergeAnnotations merges two copies of annotations.json item by item:
//   - items present on only one side are kept;
//   - items with the same ID keep the one with the later ModifiedAt;
//   - when ModifiedAt is identical, a deterministic canonical comparison breaks ties
//     so every device converges to the exact same result regardless of sync order.
func MergeAnnotations(local, remote AnnotationsFileData) AnnotationsFileData {
	byID := make(map[string]Annotation, len(local.Items)+len(remote.Items))
	for _, it := range local.Items {
		if it.ID == "" {
			continue
		}
		byID[it.ID] = cloneAnnotation(it)
	}
	for _, r := range remote.Items {
		if r.ID == "" {
			continue
		}
		l, ok := byID[r.ID]
		if !ok {
			byID[r.ID] = cloneAnnotation(r)
			continue
		}
		byID[r.ID] = pickNewerAnnotation(l, r)
	}
	merged := make([]Annotation, 0, len(byID))
	for _, it := range byID {
		merged = append(merged, it)
	}
	slices.SortFunc(merged, func(a, b Annotation) int {
		if c := a.CreatedAt.Compare(b.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return AnnotationsFileData{Version: AnnotationsVersion, Items: merged}
}

func pickNewerAnnotation(a, b Annotation) Annotation {
	if a.ModifiedAt.After(b.ModifiedAt) {
		return cloneAnnotation(a)
	}
	if b.ModifiedAt.After(a.ModifiedAt) {
		return cloneAnnotation(b)
	}
	// Deterministic commutative tie-breaker when clocks match.
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if bytes.Compare(ja, jb) >= 0 {
		return cloneAnnotation(a)
	}
	return cloneAnnotation(b)
}

func normalizeAnnotationInput(a *Annotation, existing *Annotation, now time.Time) error {
	a.ID = strings.TrimSpace(a.ID)
	if a.ID == "" {
		a.ID = newAnnotationID()
	}
	if strings.ContainsAny(a.ID, `/\`) {
		return errors.New("批注 ID 无效")
	}
	if a.Kind == "" {
		a.Kind = "highlight"
	}
	if !slices.Contains(AnnotationKinds, a.Kind) {
		return fmt.Errorf("无效的批注类型：%s", a.Kind)
	}
	if a.Color == "" {
		a.Color = "yellow"
	}
	if !slices.Contains(AnnotationColors, a.Color) {
		return fmt.Errorf("无效的批注颜色：%s", a.Color)
	}
	if !slices.Contains(AnnotationSides, a.Side) {
		return fmt.Errorf("无效的批注视图侧：%s", a.Side)
	}
	if a.Page < 1 {
		return errors.New("批注页码必须大于 0")
	}
	if existing != nil && !existing.CreatedAt.IsZero() {
		a.CreatedAt = existing.CreatedAt
	} else if a.CreatedAt.IsZero() {
		a.CreatedAt = now
	}
	a.ModifiedAt = now
	a.Deleted = false
	return nil
}

// AnnotationsPath returns the absolute path to a paper's annotations.json file.
func (l *Library) AnnotationsPath(id string) string {
	return filepath.Join(l.Dir(id), AnnotationsFile)
}

func readAnnotationsInDir(dir string) (AnnotationsFileData, error) {
	path := filepath.Join(dir, AnnotationsFile)
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return AnnotationsFileData{Version: AnnotationsVersion, Items: []Annotation{}}, nil
	}
	if err != nil {
		return AnnotationsFileData{}, err
	}
	return DecodeAnnotations(data)
}

// annCount is a paper's count of annotations, and the size and time of the
// annotations.json it was counted from.
type annCount struct {
	size  int64
	mtime time.Time
	n     int
}

// annotationCount is how many annotations of the paper are not deleted. The
// file is read again only when its size or time changed since it was last
// counted: every write replaces it (WriteAnnotationsAtomic), which gives it
// a new time, so a count is never kept past a change.
func (l *Library) annotationCount(id string) int {
	path := filepath.Join(l.Dir(id), AnnotationsFile)
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		l.annCacheMu.Lock()
		delete(l.annCounts, id)
		l.annCacheMu.Unlock()
		return 0
	}
	l.annCacheMu.Lock()
	c, ok := l.annCounts[id]
	l.annCacheMu.Unlock()
	if ok && c.size == info.Size() && c.mtime.Equal(info.ModTime()) {
		return c.n
	}
	l.annDecodes.Add(1)
	f, err := readAnnotationsInDir(l.Dir(id))
	if err != nil {
		return 0
	}
	n := 0
	for _, it := range f.Items {
		if !it.Deleted {
			n++
		}
	}
	l.annCacheMu.Lock()
	if l.annCounts == nil {
		l.annCounts = map[string]annCount{}
	}
	l.annCounts[id] = annCount{size: info.Size(), mtime: info.ModTime(), n: n}
	l.annCacheMu.Unlock()
	return n
}

// AnnotationCount reports how many non-deleted annotations a paper currently has.
func (l *Library) AnnotationCount(id string) int {
	if !validID(id) {
		return 0
	}
	return l.annotationCount(id)
}

// AllAnnotations returns the full annotations.json content for id, including tombstones.
func (l *Library) AllAnnotations(id string) (AnnotationsFileData, error) {
	if !l.Has(id) {
		return AnnotationsFileData{}, errors.New("文献库中没有这篇论文")
	}
	var out AnnotationsFileData
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		var rerr error
		out, rerr = readAnnotationsInDir(dir)
		return rerr
	})
	return out, err
}

// Annotations returns all non-deleted annotations for id, sorted by page then creation time.
func (l *Library) Annotations(id string) ([]Annotation, error) {
	f, err := l.AllAnnotations(id)
	if err != nil {
		return nil, err
	}
	out := make([]Annotation, 0, len(f.Items))
	for _, it := range f.Items {
		if !it.Deleted {
			out = append(out, cloneAnnotation(it))
		}
	}
	slices.SortFunc(out, func(a, b Annotation) int {
		if c := cmp.Compare(a.Page, b.Page); c != 0 {
			return c
		}
		if c := a.CreatedAt.Compare(b.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return out, nil
}

// SaveAnnotation creates or updates an annotation in <id>/annotations.json atomically.
func (l *Library) SaveAnnotation(id string, item Annotation) (Annotation, error) {
	return l.saveAnnotationAt(id, item, time.Now().UTC())
}

func (l *Library) saveAnnotationAt(id string, item Annotation, now time.Time) (Annotation, error) {
	if !l.Has(id) {
		return Annotation{}, errors.New("文献库中没有这篇论文")
	}
	l.annMu.Lock()
	defer l.annMu.Unlock()

	var saved Annotation
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		f, err := readAnnotationsInDir(dir)
		if err != nil {
			return err
		}
		idx := -1
		var existing *Annotation
		if item.ID != "" {
			for i := range f.Items {
				if f.Items[i].ID == item.ID {
					idx = i
					existing = &f.Items[i]
					break
				}
			}
		}
		if err := normalizeAnnotationInput(&item, existing, now); err != nil {
			return err
		}
		saved = cloneAnnotation(item)
		if idx >= 0 {
			f.Items[idx] = saved
		} else {
			f.Items = append(f.Items, saved)
		}
		f.Items = PruneAnnotationTombstones(f.Items, now)
		data, err := EncodeAnnotations(f)
		if err != nil {
			return err
		}
		return writeFileAtomic(filepath.Join(dir, AnnotationsFile), data, 0o600)
	})
	return saved, err
}

// DeleteAnnotation soft-deletes an annotation by setting deleted=true and updating
// modifiedAt as a tombstone so WebDAV sync propagates the deletion.
func (l *Library) DeleteAnnotation(id, annID string) (Annotation, error) {
	return l.deleteAnnotationAt(id, annID, time.Now().UTC())
}

func (l *Library) deleteAnnotationAt(id, annID string, now time.Time) (Annotation, error) {
	if !l.Has(id) {
		return Annotation{}, errors.New("文献库中没有这篇论文")
	}
	annID = strings.TrimSpace(annID)
	if annID == "" {
		return Annotation{}, errors.New("批注 ID 不能为空")
	}
	l.annMu.Lock()
	defer l.annMu.Unlock()

	var deleted Annotation
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		f, err := readAnnotationsInDir(dir)
		if err != nil {
			return err
		}
		idx := -1
		for i := range f.Items {
			if f.Items[i].ID == annID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return errors.New("找不到该批注")
		}
		f.Items[idx].Deleted = true
		f.Items[idx].ModifiedAt = now
		deleted = cloneAnnotation(f.Items[idx])
		f.Items = PruneAnnotationTombstones(f.Items, now)
		data, err := EncodeAnnotations(f)
		if err != nil {
			return err
		}
		return writeFileAtomic(filepath.Join(dir, AnnotationsFile), data, 0o600)
	})
	return deleted, err
}

// WriteAnnotationsAtomic writes raw annotations bytes to path using a temp file + rename.
func WriteAnnotationsAtomic(path string, data []byte) error {
	return writeFileAtomic(path, data, 0o600)
}
