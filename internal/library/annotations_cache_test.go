package library

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// libWithAnnotations makes a library of n papers with per annotations each,
// written as annotations.json the way sync or the app leaves them.
func libWithAnnotations(tb testing.TB, n, per int) *Library {
	tb.Helper()
	l, err := Open(tb.TempDir())
	if err != nil {
		tb.Fatal(err)
	}
	now := time.Now().UTC()
	l.mu.Lock()
	for i := range n {
		id := fmt.Sprintf("p%04d", i)
		if err := os.MkdirAll(l.Dir(id), 0o700); err != nil {
			tb.Fatal(err)
		}
		l.papers[id] = &Paper{ID: id, Title: id, File: "paper.pdf", AddedAt: now.Add(-time.Duration(i) * time.Minute), Translations: []Translation{}}
		writeAnnotationsForTest(tb, l, id, per, now)
	}
	l.mu.Unlock()
	return l
}

func writeAnnotationsForTest(tb testing.TB, l *Library, id string, per int, at time.Time) {
	tb.Helper()
	f := AnnotationsFileData{Version: AnnotationsVersion, Items: make([]Annotation, 0, per)}
	for j := range per {
		f.Items = append(f.Items, Annotation{
			ID: fmt.Sprintf("%s-a%03d", id, j), Kind: "highlight", Color: "yellow", Side: "original", Page: 1 + j%10,
			Rects: [][4]float64{{10, 20, 300, 32}}, Text: "a highlighted passage of some length to make the file realistic",
			CreatedAt: at, ModifiedAt: at,
		})
	}
	data, err := EncodeAnnotations(f)
	if err != nil {
		tb.Fatal(err)
	}
	if err := WriteAnnotationsAtomic(filepath.Join(l.Dir(id), AnnotationsFile), data); err != nil {
		tb.Fatal(err)
	}
}

func TestAnnotationCountCache(t *testing.T) {
	l := libWithAnnotations(t, 3, 5)
	for _, p := range l.List() {
		if p.AnnotationCount != 5 {
			t.Fatalf("%s: count %d, want 5", p.ID, p.AnnotationCount)
		}
	}
	decoded := l.annDecodes.Load()
	// Listing again reads no file whose size and time are unchanged.
	l.List()
	if got := l.annDecodes.Load(); got != decoded {
		t.Fatalf("second List decoded %d files, want 0", got-decoded)
	}

	// A file rewritten from outside, as by sync or the CLI, is read again.
	writeAnnotationsForTest(t, l, "p0001", 7, time.Now().UTC())
	if p, _ := l.Get("p0001"); p.AnnotationCount != 7 {
		t.Fatalf("after external rewrite: count %d, want 7", p.AnnotationCount)
	}

	// Saving and deleting through the library updates the count.
	a, err := l.SaveAnnotation("p0002", Annotation{Kind: "highlight", Color: "green", Side: "original", Page: 2, Rects: [][4]float64{{1, 2, 3, 4}}, Text: "x"})
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := l.Get("p0002"); p.AnnotationCount != 6 {
		t.Fatalf("after save: count %d, want 6", p.AnnotationCount)
	}
	if _, err := l.DeleteAnnotation("p0002", a.ID); err != nil {
		t.Fatal(err)
	}
	if p, _ := l.Get("p0002"); p.AnnotationCount != 5 {
		t.Fatalf("after delete: count %d, want 5", p.AnnotationCount)
	}

	// A removed file counts as none.
	if err := os.Remove(filepath.Join(l.Dir("p0000"), AnnotationsFile)); err != nil {
		t.Fatal(err)
	}
	if p, _ := l.Get("p0000"); p.AnnotationCount != 0 {
		t.Fatalf("after remove: count %d, want 0", p.AnnotationCount)
	}
}

// BenchmarkListWithAnnotations is List over 1000 papers of 200 annotations
// each, after the first List has read them.
func BenchmarkListWithAnnotations(b *testing.B) {
	l := libWithAnnotations(b, 1000, 200)
	l.List()
	b.ResetTimer()
	for b.Loop() {
		l.List()
	}
}
