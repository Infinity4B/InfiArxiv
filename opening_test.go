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

func TestParseDeepLink(t *testing.T) {
	cases := []struct {
		raw  string
		id   string
		page int
		ann  string
		ok   bool
	}{
		{"infiarxiv://paper/2306.14048?page=3", "2306.14048", 3, "", true},
		{"infiarxiv://paper/2306.14048?page=5&annotation=ann-42", "2306.14048", 5, "ann-42", true},
		{"INFIARXIV://PAPER/local-abc123", "local-abc123", 0, "", true},
		{"infiarxiv://paper/2306.14048?page=-2", "2306.14048", 0, "", true},
		{"https://arxiv.org/abs/2306.14048", "", 0, "", false},
		{"infiarxiv://other/2306.14048", "", 0, "", false},
		{"infiarxiv://paper/", "", 0, "", false},
	}
	for _, tc := range cases {
		id, page, ann, ok := parseDeepLink(tc.raw)
		if ok != tc.ok || id != tc.id || page != tc.page || ann != tc.ann {
			t.Errorf("parseDeepLink(%q) = (%q, %d, %q, %v), want (%q, %d, %q, %v)",
				tc.raw, id, page, ann, ok, tc.id, tc.page, tc.ann, tc.ok)
		}
	}
}

func TestInboxOpenPaperTarget(t *testing.T) {
	b, nudges := testInbox(time.Hour)
	b.openPaperTarget("2306.14048", 4, "ann-1")
	if len(nudges) != 1 {
		t.Fatalf("nudges = %d, want 1", len(nudges))
	}
	want := Opened{Files: []string{}, Paper: "2306.14048", Page: 4, Annotation: "ann-1"}
	if got := b.take(); !reflect.DeepEqual(got, want) {
		t.Fatalf("take = %+v, want %+v", got, want)
	}
}
