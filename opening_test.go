package main

import (
	"reflect"
	"testing"
	"time"
)

// testInbox is an inbox whose nudges are counted on nudges.
func testInbox(delay time.Duration) (*inbox, chan struct{}) {
	nudges := make(chan struct{}, 16)
	return &inbox{delay: delay, nudge: func() { nudges <- struct{}{} }}, nudges
}

func TestInboxKeepsFilesUntilTaken(t *testing.T) {
	b, _ := testInbox(time.Hour)
	if got := b.take(); !reflect.DeepEqual(got, Opened{Files: []string{}}) {
		t.Fatalf("empty take = %+v", got)
	}
	// Launched with files: they wait, however long the page takes.
	b.addFile("/a/one.pdf")
	b.addFile("/a/two.pdf")
	b.addFile("/a/one.pdf")
	b.addFile("")
	want := Opened{Files: []string{"/a/one.pdf", "/a/two.pdf"}}
	if got := b.take(); !reflect.DeepEqual(got, want) {
		t.Fatalf("take = %+v, want %+v", got, want)
	}
	if got := b.take(); len(got.Files) != 0 || got.Paper != "" {
		t.Fatalf("second take = %+v, want nothing", got)
	}
}

func TestInboxNudgesOncePerBatch(t *testing.T) {
	b, nudges := testInbox(20 * time.Millisecond)
	b.addFile("/a/one.pdf")
	b.addFile("/a/two.pdf")
	b.addFile("/a/three.pdf")
	select {
	case <-nudges:
	case <-time.After(2 * time.Second):
		t.Fatal("no nudge")
	}
	select {
	case <-nudges:
		t.Fatal("a batch nudged twice")
	case <-time.After(60 * time.Millisecond):
	}
	if got := b.take(); len(got.Files) != 3 {
		t.Fatalf("take = %+v, want the three files", got)
	}
	// A later file is a new batch.
	b.addFile("/a/four.pdf")
	select {
	case <-nudges:
	case <-time.After(2 * time.Second):
		t.Fatal("no nudge for a later file")
	}
}

func TestInboxKeepsLastNotedPaper(t *testing.T) {
	b, nudges := testInbox(time.Hour)
	b.openPaper("2401.00001")
	b.openPaper("2401.00002")
	if len(nudges) != 2 {
		t.Errorf("nudges = %d, want one per click", len(nudges))
	}
	b.addFile("/a/one.pdf")
	want := Opened{Files: []string{"/a/one.pdf"}, Paper: "2401.00002"}
	if got := b.take(); !reflect.DeepEqual(got, want) {
		t.Fatalf("take = %+v, want %+v", got, want)
	}
	if got := b.take(); got.Paper != "" || got.Page != 0 {
		t.Errorf("paper taken twice: %+v", got)
	}
}

func TestInboxOpenPaperAtPage(t *testing.T) {
	b, nudges := testInbox(time.Hour)
	b.openPaperAt("2306.14048", 7)
	if len(nudges) != 1 {
		t.Fatalf("nudges = %d, want 1", len(nudges))
	}
	want := Opened{Files: []string{}, Paper: "2306.14048", Page: 7}
	if got := b.take(); !reflect.DeepEqual(got, want) {
		t.Fatalf("take = %+v, want %+v", got, want)
	}
	if got := b.take(); got.Paper != "" || got.Page != 0 {
		t.Fatalf("second take = %+v, want empty", got)
	}
}
