package engine

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"

	"infiarxiv/internal/llm"
)

// pagedLayout has pages of perPage blocks each, numbered in reading order.
// Block 3 of page 7 goes on as the first block of page 8, as a paragraph
// broken by the page.
func pagedLayout(pages, perPage int) *Layout {
	l := &Layout{Version: LayoutVersion}
	for p := 1; p <= pages; p++ {
		l.Pages = append(l.Pages, Page{W: 612, H: 792})
		for i := range perPage {
			id := len(l.Blocks)
			kind := "text"
			if i == 0 {
				kind = "heading"
			}
			l.Blocks = append(l.Blocks, Block{ID: id, Page: p, Kind: kind,
				Text: fmt.Sprintf("Page %d paragraph %d says something about attention and transformers.", p, i)})
		}
	}
	if pages >= 8 {
		last7 := 7*perPage - 1
		l.Blocks[last7].Next = last7 + 1
		l.Blocks[last7+1].Kind = "text"
	}
	return l
}

func allIDs(l *Layout) []int {
	var ids []int
	for _, b := range l.Blocks {
		ids = append(ids, b.ID)
	}
	return ids
}

func TestFromPageStartsAtThePageAndGoesRound(t *testing.T) {
	l := pagedLayout(10, 4)
	ids := allIDs(l)
	runs := fromPage(l.Blocks, ids, 8)
	if len(runs) != 2 {
		t.Fatalf("got %d runs, want 2", len(runs))
	}
	// The paragraph broken from page 7 onto page 8 leads, whole.
	if runs[0][0] != 27 || runs[0][1] != 28 {
		t.Fatalf("first run starts %v, want the broken paragraph 27, 28", runs[0][:4])
	}
	if runs[1][0] != 0 || runs[1][len(runs[1])-1] != 26 {
		t.Fatalf("second run is %v, want 0 … 26", runs[1])
	}
	got := slices.Concat(runs...)
	slices.Sort(got)
	if !slices.Equal(got, ids) {
		t.Fatalf("runs do not cover every block once: %v", got)
	}
	for _, start := range []int{0, 1, 11, 99} {
		if runs := fromPage(l.Blocks, ids, start); len(runs) != 1 || !slices.Equal(runs[0], ids) {
			t.Fatalf("start %d: got %v, want the blocks as they are", start, runs)
		}
	}
	// A page with nothing to translate starts at the next that has.
	var some []int
	for _, id := range ids {
		if p := l.Blocks[id].Page; p != 5 && p != 6 {
			some = append(some, id)
		}
	}
	if runs := fromPage(l.Blocks, some, 5); l.Blocks[runs[0][0]].Page != 7 {
		t.Fatalf("start 5 with pages 5, 6 done: first block on page %d, want 7", l.Blocks[runs[0][0]].Page)
	}
}

func TestPlanFromKeepsBatchesWithinRuns(t *testing.T) {
	l := pagedLayout(10, 4)
	batches := planFrom(l.Blocks, allIDs(l), 100000, 8)
	if len(batches) != 2 {
		t.Fatalf("got %d batches, want 2: the end of the paper and its beginning apart", len(batches))
	}
	for _, b := range batches {
		for i := 1; i < len(b.ids); i++ {
			if b.ids[i] < b.ids[i-1] {
				t.Fatalf("batch %v is out of reading order", b.ids)
			}
		}
	}
}

// Translating from page 8 sends page 8 first, then the rest of the paper,
// then its beginning, and translates every paragraph exactly once; the
// progress counts it all.
func TestRunStartsAtStartPage(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := pagedLayout(12, 5)
	res := &Result{Items: map[int]string{}}
	var order []int
	counts := map[int]int{}
	var last Progress
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		// About one page a request, one request at a time.
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 400, Concurrency: 1, StartPage: 8},
		OnSegments: func(segs []Segment) {
			mu.Lock()
			defer mu.Unlock()
			for _, s := range segs {
				order = append(order, s.ID)
				counts[s.ID]++
			}
		},
		OnProgress: func(p Progress) {
			mu.Lock()
			last = p
			mu.Unlock()
		},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	// The first request is of page 8, led by the paragraph that goes on
	// onto it from page 7.
	first := segIn.FindAllStringSubmatch(bodies[0], -1)
	if len(first) == 0 {
		t.Fatal("first request has no segments")
	}
	for i, m := range first {
		id, _ := strconv.Atoi(m[1])
		page := l.Blocks[id].Page
		if i == 0 && id != 34 {
			t.Fatalf("first segment sent is %d, want 34, the paragraph from page 7 onto 8", id)
		}
		if i > 0 && page != 8 {
			t.Fatalf("first request has block %d of page %d, want page 8", id, page)
		}
	}
	if p := l.Blocks[order[0]].Page; p != 7 && p != 8 || l.Blocks[order[2]].Page != 8 {
		t.Fatalf("first segments arrived from pages %d, %d, want page 8's", l.Blocks[order[0]].Page, l.Blocks[order[2]].Page)
	}
	// Page by page from 8 to the end, then from the beginning.
	pages := []int{}
	for _, id := range order {
		p := l.Blocks[id].Page
		if l.Blocks[id].Next != 0 {
			p = l.Blocks[l.Blocks[id].Next].Page
		}
		if len(pages) == 0 || pages[len(pages)-1] != p {
			pages = append(pages, p)
		}
	}
	want := []int{8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6, 7}
	if !slices.Equal(pages, want) {
		t.Fatalf("pages translated in the order %v, want %v", pages, want)
	}
	if len(counts) != len(l.Blocks) {
		t.Fatalf("translated %d blocks, want %d", len(counts), len(l.Blocks))
	}
	for id, n := range counts {
		if n != 1 {
			t.Fatalf("block %d arrived %d times", id, n)
		}
	}
	if last.Done != last.Total || last.DoneChars != last.TotalChars || last.Total != len(l.Blocks) {
		t.Fatalf("progress ends at %+v, want all %d blocks done", last, len(l.Blocks))
	}
}

// What a resumed translation lacks is also sent from the start page on.
func TestRunResumesFromStartPage(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := pagedLayout(10, 4)
	res := &Result{Items: map[int]string{}}
	// Pages 1 to 3 and 9 are done.
	for _, b := range l.Blocks {
		if b.Page <= 3 || b.Page == 9 {
			res.Items[b.ID] = "旧"
		}
	}
	before := len(res.Items)
	var first []int
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 300, Concurrency: 1, StartPage: 9},
		OnSegments: func(segs []Segment) {
			mu.Lock()
			defer mu.Unlock()
			for _, s := range segs {
				first = append(first, s.ID)
			}
		},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if p := l.Blocks[first[0]].Page; p != 10 {
		t.Fatalf("first segment is of page %d, want 10, the first after 9 with paragraphs to translate", p)
	}
	if len(first) != len(l.Blocks)-before || len(res.Items) != len(l.Blocks) {
		t.Fatalf("translated %d, have %d of %d", len(first), len(res.Items), len(l.Blocks))
	}
	for id, text := range res.Items {
		if p := l.Blocks[id].Page; (p <= 3 || p == 9) && text != "旧" {
			t.Fatalf("block %d of page %d was translated again", id, p)
		}
	}
}
