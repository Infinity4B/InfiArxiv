package engine

import (
	"context"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"infiarxiv/internal/llm"
)

// chainLayout is a page break in the middle of a paragraph, as in
// 2306.14048 p7–8: block 1 goes on in block 3, past a caption; block 4 goes
// on in 5 and 6 ("sim-" / "ilar").
func chainLayout() *Layout {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}, {W: 612, H: 792}}}
	add := func(page int, kind, text string, next int) {
		l.Blocks = append(l.Blocks, Block{ID: len(l.Blocks), Page: page, Kind: kind, Text: text, Next: next})
	}
	add(1, "heading", "5.1 End-to-End Results", 0)
	add(1, "text", "Baselines. We take Sparse Transformers as strong baselines. Also, the full", 3)
	add(2, "caption", "Table 1: Comparison of H2O with the full cache.", 0)
	add(2, "text", "KV cache with fewer shots (0/1-shot) prompts are considered as the baseline.", 0)
	add(2, "text", "Main Results. We evaluate LLMs on downstream tasks. We can draw sim-", 5)
	add(2, "text", "ilar conclusions comparing H2O with other baselines like Sparse Transformer;", 6)
	add(2, "text", "(2) Meanwhile, with less than 20% budget, H2O matches the full cache.", 0)
	add(2, "text", "Enhancing Baseline Techniques. Other sparsification baselines fail.", 0)
	return l
}

func TestUnitsFollowBrokenParagraphs(t *testing.T) {
	l := chainLayout()
	all := []int{0, 1, 2, 3, 4, 5, 6, 7}
	got := units(l.Blocks, all)
	want := [][]int{{0}, {1, 3}, {2}, {4, 5, 6}, {7}}
	if !slices.EqualFunc(got, want, slices.Equal) {
		t.Fatalf("units = %v, want %v", got, want)
	}
	// A part left out breaks the chain there.
	got = units(l.Blocks, []int{1, 4, 6, 7})
	want = [][]int{{1}, {4}, {6}, {7}}
	if !slices.EqualFunc(got, want, slices.Equal) {
		t.Fatalf("units without 3 and 5 = %v, want %v", got, want)
	}
}

func TestPlanKeepsBrokenParagraphsTogether(t *testing.T) {
	l := chainLayout()
	all := []int{0, 1, 2, 3, 4, 5, 6, 7}
	// Batches far smaller than a paragraph: one unit each.
	for _, max := range []int{1, 60, 100, 200} {
		where := map[int]int{}
		for i, b := range plan(l.Blocks, all, max) {
			for _, id := range b.ids {
				if _, dup := where[id]; dup {
					t.Fatalf("max %d: block %d planned twice", max, id)
				}
				where[id] = i
			}
		}
		if len(where) != len(all) {
			t.Fatalf("max %d: planned %d blocks", max, len(where))
		}
		if where[1] != where[3] || where[4] != where[5] || where[5] != where[6] {
			t.Fatalf("max %d: a broken paragraph spans batches: %v", max, where)
		}
	}
	b := plan(l.Blocks, all, 1)
	if len(b) != 5 || !slices.Equal(b[1].ids, []int{1, 3}) || b[1].chars != len(l.Blocks[1].Text)+len(l.Blocks[3].Text) {
		t.Fatalf("batches %v", b)
	}
}

func TestUserPromptJoinsBrokenParagraphs(t *testing.T) {
	l := chainLayout()
	p := userPrompt(l, []int{0, 1, 2, 3, 4, 5, 6, 7})
	for _, want := range []string{
		`<seg id="1">Baselines. We take Sparse Transformers as strong baselines. Also, the full KV cache with fewer shots (0/1-shot) prompts are considered as the baseline.</seg>`,
		`<seg id="2" kind="caption">`,
		`We can draw similar conclusions comparing H2O with other baselines like Sparse Transformer; (2) Meanwhile`,
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("prompt lacks %q:\n%s", want, p)
		}
	}
	for _, id := range []string{"3", "5", "6"} {
		if strings.Contains(p, `<seg id="`+id+`"`) {
			t.Fatalf("block %s has a segment of its own:\n%s", id, p)
		}
	}
	if strings.Index(p, `<seg id="1">`) > strings.Index(p, `<seg id="2"`) {
		t.Fatal("the joined paragraph does not come first, where it starts")
	}
}

func TestSystemPromptJoinsBrokenParagraphs(t *testing.T) {
	p := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if strings.Contains(p, "own segment") || !strings.Contains(p, "joined back into one segment") {
		t.Fatalf("system prompt:\n%s", p)
	}
}

func TestRunSplitsBrokenParagraphsBack(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := chainLayout()
	res := &Result{Items: map[int]string{}}
	var streamed []Segment
	var calls [][]int
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		// Batches of one unit each, so a chain larger than a batch is tried.
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 10, Concurrency: 2},
		OnSegments: func(s []Segment) {
			mu.Lock()
			defer mu.Unlock()
			streamed = append(streamed, s...)
			var ids []int
			for _, sg := range s {
				ids = append(ids, sg.ID)
			}
			calls = append(calls, ids)
		},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 8 || len(res.Failed) != 0 || len(streamed) != 8 {
		t.Fatalf("items %d, failed %v, streamed %d", len(res.Items), res.Failed, len(streamed))
	}
	if requests.Load() != 5 {
		t.Fatalf("%d requests, want one per unit", requests.Load())
	}
	// The parts of a chain arrive together.
	for _, c := range calls {
		if slices.Contains(c, 1) != slices.Contains(c, 3) || slices.Contains(c, 4) != slices.Contains(c, 6) {
			t.Fatalf("parts streamed apart: %v", calls)
		}
	}
	// Each part holds its share of the whole translation.
	whole := "译" + joinParts([]string{l.Blocks[4].Text, l.Blocks[5].Text, l.Blocks[6].Text})
	got := res.Items[4] + " " + res.Items[5] + " " + res.Items[6]
	if strings.ReplaceAll(got, " ", "") != strings.ReplaceAll(whole, " ", "") {
		t.Fatalf("parts %q do not make up %q", got, whole)
	}
	if !strings.HasPrefix(res.Items[4], "译Main Results.") || !strings.Contains(res.Items[4]+res.Items[5], "similar") {
		t.Fatalf("parts %q / %q / %q", res.Items[4], res.Items[5], res.Items[6])
	}
	if !strings.HasSuffix(res.Items[1], "baselines.") && !strings.HasSuffix(res.Items[1], "full") {
		t.Fatalf("part 1 = %q", res.Items[1])
	}
	if res.Items[7] != "译"+l.Blocks[7].Text {
		t.Fatalf("item 7 = %q", res.Items[7])
	}
}

func TestRunRetriesBrokenParagraphsWhole(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	// The first answer leaves out the joined paragraph 4–6.
	srv := mockModel(t, func(n int, ids []string) map[string]bool {
		if n == 1 {
			return map[string]bool{"4": true}
		}
		return nil
	}, &requests, &bodies, &mu)
	defer srv.Close()
	l := chainLayout()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 10000, Concurrency: 1},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 8 || len(res.Failed) != 0 || requests.Load() != 2 {
		t.Fatalf("items %d, failed %v, %d requests", len(res.Items), res.Failed, requests.Load())
	}
	if retry := bodies[1]; !strings.Contains(retry, `<seg id="4">`) || strings.Count(retry, "<seg") != 1 || !strings.Contains(retry, "similar") {
		t.Fatalf("retry = %q", retry)
	}
}

func TestRunFailsBrokenParagraphsWhole(t *testing.T) {
	var requests atomic.Int32
	srv := mockModel(t, func(int, []string) map[string]bool { return map[string]bool{"1": true} }, &requests, nil, nil)
	defer srv.Close()
	l := chainLayout()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", Concurrency: 2},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(res.Failed, []int{1, 3}) || len(res.Items) != 6 {
		t.Fatalf("failed %v, items %d", res.Failed, len(res.Items))
	}
}

// A translation saved before the parts were joined has one part and not
// the other: the whole paragraph is translated again.
func TestRunRetranslatesPartlyTranslatedParagraphs(t *testing.T) {
	var requests atomic.Int32
	srv := mockModel(t, nil, &requests, nil, nil)
	defer srv.Close()
	l := chainLayout()
	res := &Result{Items: map[int]string{0: "已有标题", 1: "旧的前半段", 4: "旧", 5: "旧", 6: "旧"}}
	var prog Progress
	tr := &Translator{
		Endpoint:   llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings:   Settings{Model: "m", TargetLanguage: "zh-Hans"},
		OnProgress: func(p Progress) { prog = p },
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if res.Items[0] != "已有标题" || res.Items[4] != "旧" {
		t.Fatalf("whole translations were redone: %v", res.Items)
	}
	if !strings.HasPrefix(res.Items[1], "译Baselines.") || res.Items[3] == "" {
		t.Fatalf("items 1 and 3 = %q, %q", res.Items[1], res.Items[3])
	}
	if prog.Done != 8 || prog.Total != 8 {
		t.Fatalf("progress %+v", prog)
	}
}

func TestSaveLayoutChecksNext(t *testing.T) {
	dir := t.TempDir()
	for _, c := range []struct {
		next map[int]int
		ok   bool
	}{
		{map[int]int{1: 3, 4: 5}, true},
		{map[int]int{3: 1}, false},            // backwards
		{map[int]int{1: 1}, false},            // itself
		{map[int]int{7: 8}, false},            // past the end
		{map[int]int{1: 3, 2: 3}, false},      // two blocks go on in one
		{map[int]int{4: 5, 5: 6, 6: 7}, true}, // a long chain
	} {
		l := chainLayout()
		for i := range l.Blocks {
			l.Blocks[i].Next = 0
		}
		for a, b := range c.next {
			l.Blocks[a].Next = b
		}
		err := SaveLayout(dir, l)
		if (err == nil) != c.ok {
			t.Fatalf("next %v: err = %v", c.next, err)
		}
	}
	l := chainLayout()
	if err := SaveLayout(dir, l); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(dir + "/" + layoutFile)
	if !strings.Contains(string(data), `"next":3`) || strings.Count(string(data), `"next"`) != 3 {
		t.Fatalf("saved %s", data)
	}
	if got := LoadLayout(dir); got == nil || got.Blocks[1].Next != 3 || got.Blocks[2].Next != 0 {
		t.Fatalf("loaded %+v", got)
	}
}

// The cells of a table (#146) go to the model one segment each, marked as
// cells, and the system prompt asks for each on its own, as a short phrase;
// a cell's alignment is kept with the layout.
func TestTableCellsAreSeparateSegments(t *testing.T) {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	for i, c := range []struct{ kind, align, text string }{
		{"text", "", "Table 5 Results of the harness with additional models."},
		{"cell", "center", "<i>Unseen objects</i>"},
		{"cell", "", "pick up carrot"},
		{"cell", "", "tomato near potato"},
	} {
		l.Blocks = append(l.Blocks, Block{ID: i, Page: 1, Kind: c.kind, Align: c.align, Text: c.text})
	}
	p := userPrompt(l, []int{0, 1, 2, 3})
	for _, want := range []string{
		`<seg id="0">Table 5`,
		`<seg id="1" kind="cell"><i>Unseen objects</i></seg>`,
		`<seg id="2" kind="cell">pick up carrot</seg>`,
		`<seg id="3" kind="cell">tomato near potato</seg>`,
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("prompt lacks %q:\n%s", want, p)
		}
	}
	sys := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if !strings.Contains(sys, `kind="cell"`) || !strings.Contains(sys, "never merge it with its neighbours") {
		t.Fatalf("system prompt does not explain cells:\n%s", sys)
	}
	dir := t.TempDir()
	if err := SaveLayout(dir, l); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(dir + "/" + layoutFile)
	if strings.Count(string(data), `"align"`) != 1 {
		t.Fatalf("saved %s", data)
	}
	if got := LoadLayout(dir); got == nil || got.Blocks[1].Align != "center" || got.Blocks[1].Kind != "cell" || got.Blocks[2].Align != "" {
		t.Fatalf("loaded %+v", got)
	}
}

// A run translates a table's cells (#146) one segment each, beside the
// prose, and each cell gets back its own translation.
func TestRunTranslatesTableCellsApart(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	for i, c := range []struct{ kind, text string }{
		{"text", "We evaluate the harness on seven tasks, as the table below shows."},
		{"cell", "<i>Unseen objects</i>"},
		{"cell", "pick up carrot"},
		{"cell", "tomato near potato"},
		{"cell", "lemon in bin"},
		{"text", "The results show that the harness carries over to new objects."},
	} {
		l.Blocks = append(l.Blocks, Block{ID: i, Page: 1, Kind: c.kind, Text: c.text})
	}
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 6000, Concurrency: 1},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 6 || len(res.Failed) != 0 || requests.Load() != 1 {
		t.Fatalf("translated %d, failed %d, in %d requests", len(res.Items), len(res.Failed), requests.Load())
	}
	for i, b := range l.Blocks {
		if res.Items[i] != "译"+b.Text {
			t.Fatalf("item %d = %q", i, res.Items[i])
		}
	}
	if n := strings.Count(bodies[0], `kind="cell"`); n != 4 {
		t.Fatalf("%d segments marked as cells:\n%s", n, bodies[0])
	}
}
