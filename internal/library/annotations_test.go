package library

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func annTime(min int) time.Time {
	return time.Date(2026, 11, 20, 10, min, 0, 0, time.UTC)
}

func TestAnnotationsCRUDAndTombstonePruning(t *testing.T) {
	lib, p := testLibWithPaper(t)

	// Empty initially.
	list, err := lib.Annotations(p.ID)
	if err != nil {
		t.Fatalf("Annotations: %v", err)
	}
	if len(list) != 0 || p.AnnotationCount != 0 {
		t.Fatalf("initial list=%+v count=%d", list, p.AnnotationCount)
	}

	// Save an original-side highlight.
	t1 := annTime(1)
	saved, err := lib.saveAnnotationAt(p.ID, Annotation{
		ID:      "ann-1",
		Kind:    "highlight",
		Color:   "yellow",
		Side:    "original",
		Page:    3,
		Rects:   [][4]float64{{10, 20, 110, 35}},
		Segment: "12",
		Text:    "attention is all you need",
		Comment: "核心句",
	}, t1)
	if err != nil {
		t.Fatalf("saveAnnotationAt: %v", err)
	}
	if saved.ID != "ann-1" || !saved.CreatedAt.Equal(t1) || !saved.ModifiedAt.Equal(t1) || saved.Deleted {
		t.Fatalf("saved = %+v", saved)
	}

	// Paper.AnnotationCount reflects disk, and EncodeIndex omits it.
	gotPaper, err := lib.Get(p.ID)
	if err != nil || gotPaper.AnnotationCount != 1 {
		t.Fatalf("Get AnnotationCount=%d err=%v", gotPaper.AnnotationCount, err)
	}
	idxBytes, err := EncodeIndex(lib.List())
	if err != nil {
		t.Fatalf("EncodeIndex: %v", err)
	}
	if bytes.Contains(idxBytes, []byte("annotationCount")) {
		t.Fatalf("library.json should omit annotationCount:\n%s", idxBytes)
	}

	// Update preserves CreatedAt and updates ModifiedAt.
	t2 := annTime(5)
	updated, err := lib.saveAnnotationAt(p.ID, Annotation{
		ID:      "ann-1",
		Kind:    "underline",
		Color:   "blue",
		Side:    "original",
		Page:    3,
		Rects:   [][4]float64{{10, 20, 110, 35}},
		Segment: "12",
		Text:    "attention is all you need",
		Comment: "修改后的批注",
	}, t2)
	if err != nil {
		t.Fatalf("update saveAnnotationAt: %v", err)
	}
	if !updated.CreatedAt.Equal(t1) || !updated.ModifiedAt.Equal(t2) || updated.Kind != "underline" || updated.Color != "blue" {
		t.Fatalf("updated = %+v", updated)
	}

	// Soft delete creates a tombstone and drops count to 0.
	t3 := annTime(10)
	del, err := lib.deleteAnnotationAt(p.ID, "ann-1", t3)
	if err != nil {
		t.Fatalf("deleteAnnotationAt: %v", err)
	}
	if !del.Deleted || !del.ModifiedAt.Equal(t3) {
		t.Fatalf("deleted = %+v", del)
	}
	active, err := lib.Annotations(p.ID)
	if err != nil || len(active) != 0 {
		t.Fatalf("active after delete = %+v, err=%v", active, err)
	}
	all, err := lib.AllAnnotations(p.ID)
	if err != nil || len(all.Items) != 1 || !all.Items[0].Deleted {
		t.Fatalf("all after delete = %+v, err=%v", all, err)
	}
	if got := lib.AnnotationCount(p.ID); got != 0 {
		t.Fatalf("AnnotationCount after delete = %d, want 0", got)
	}

	// Tombstones older than 90 days are pruned on next save.
	tOld := t3.Add(91 * 24 * time.Hour)
	if _, err := lib.saveAnnotationAt(p.ID, Annotation{
		ID:       "ann-2",
		Kind:     "note",
		Color:    "green",
		Side:     "translation",
		Page:     1,
		Segment:  "0",
		Range:    &[2]int{0, 5},
		Language: "zh-Hans",
		Text:     "注意力机制",
		Comment:  "笔记",
	}, tOld); err != nil {
		t.Fatalf("save after 91d: %v", err)
	}
	allAfterPrune, err := lib.AllAnnotations(p.ID)
	if err != nil {
		t.Fatalf("AllAnnotations: %v", err)
	}
	if len(allAfterPrune.Items) != 1 || allAfterPrune.Items[0].ID != "ann-2" {
		t.Fatalf("expected old tombstone pruned, got %+v", allAfterPrune.Items)
	}
	if _, err := os.Stat(lib.AnnotationsPath(p.ID)); err != nil {
		t.Fatalf("annotations.json missing: %v", err)
	}
}

func TestMergeAnnotationsCases(t *testing.T) {
	// 1. Disjoint items on both sides are all kept; delete vs newer modify keeps newer;
	// older modify vs newer delete keeps tombstone.
	local := AnnotationsFileData{
		Version: 1,
		Items: []Annotation{
			{ID: "only-a", Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "A", CreatedAt: annTime(1), ModifiedAt: annTime(1)},
			{ID: "del-vs-mod", Kind: "highlight", Color: "yellow", Side: "original", Page: 2, Text: "X", Comment: "old", CreatedAt: annTime(1), ModifiedAt: annTime(3), Deleted: true},
			{ID: "mod-vs-del", Kind: "highlight", Color: "pink", Side: "original", Page: 3, Text: "Y", Comment: "edited-before-del", CreatedAt: annTime(1), ModifiedAt: annTime(4)},
			{ID: "same-clock", Kind: "highlight", Color: "blue", Side: "original", Page: 4, Text: "Z", Comment: "alpha", CreatedAt: annTime(1), ModifiedAt: annTime(6)},
		},
	}
	remote := AnnotationsFileData{
		Version: 1,
		Items: []Annotation{
			{ID: "only-b", Kind: "underline", Color: "green", Side: "translation", Page: 2, Segment: "5", Range: &[2]int{2, 8}, Text: "B", CreatedAt: annTime(2), ModifiedAt: annTime(2)},
			{ID: "del-vs-mod", Kind: "highlight", Color: "purple", Side: "original", Page: 2, Text: "X", Comment: "modified-later", CreatedAt: annTime(1), ModifiedAt: annTime(5)},
			{ID: "mod-vs-del", Kind: "highlight", Color: "pink", Side: "original", Page: 3, Text: "Y", CreatedAt: annTime(1), ModifiedAt: annTime(7), Deleted: true},
			{ID: "same-clock", Kind: "highlight", Color: "green", Side: "original", Page: 4, Text: "Z", Comment: "beta", CreatedAt: annTime(1), ModifiedAt: annTime(6)},
		},
	}

	m1 := MergeAnnotations(local, remote)
	m2 := MergeAnnotations(remote, local)

	// Deterministic and commutative even with identical timestamps.
	b1, _ := json.Marshal(m1)
	b2, _ := json.Marshal(m2)
	if !bytes.Equal(b1, b2) {
		t.Fatalf("merge not deterministic/commutative:\nm1=%s\nm2=%s", b1, b2)
	}
	byID := map[string]Annotation{}
	for _, it := range m1.Items {
		byID[it.ID] = it
	}
	if len(byID) != 5 {
		t.Fatalf("merged count = %d, want 5", len(byID))
	}
	if _, ok := byID["only-a"]; !ok {
		t.Error("missing only-a")
	}
	if _, ok := byID["only-b"]; !ok {
		t.Error("missing only-b")
	}
	if got := byID["del-vs-mod"]; got.Deleted || got.Comment != "modified-later" {
		t.Errorf("del-vs-mod = %+v, want non-deleted modified-later", got)
	}
	if got := byID["mod-vs-del"]; !got.Deleted {
		t.Errorf("mod-vs-del = %+v, want Deleted=true", got)
	}
}
