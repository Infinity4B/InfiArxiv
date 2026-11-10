package engine

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"infiarxiv/internal/llm"
)

func TestPromptTextKeepsBoldAndEscapesTheRest(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"<b>Main Results.</b> We find a < b and c > d.", "<b>Main Results.</b> We find a &lt; b and c &gt; d."},
		{"No bold <here>.", "No bold &lt;here&gt;."},
		// Only <b> and </b> are tags: anything like them is text.
		{"<B>x</B> <strong>y</strong> <b >z</b >", "&lt;B&gt;x&lt;/B&gt; &lt;strong&gt;y&lt;/strong&gt; &lt;b &gt;z&lt;/b &gt;"},
		// Spans only white space parts are one.
		{"<b>Q1: Can</b> <b>it go?</b> Yes.", "<b>Q1: Can it go?</b> Yes."},
	} {
		if got := promptText(c.in); got != c.want {
			t.Errorf("promptText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestUserPromptKeepsBoldAcrossBrokenParagraphs(t *testing.T) {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}, {W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "<b>Q1: Can the cache</b>", Next: 1},
		{ID: 1, Page: 2, Kind: "text", Text: "<b>shrink? A1: Yes.</b> It does, as x < y shows."},
		{ID: 2, Page: 2, Kind: "heading", Text: "6 Conclusion"},
	}
	p := userPrompt(l, []int{0, 1, 2})
	want := `<seg id="0"><b>Q1: Can the cache shrink? A1: Yes.</b> It does, as x &lt; y shows.</seg>`
	if !strings.Contains(p, want) {
		t.Fatalf("prompt lacks %q:\n%s", want, p)
	}
}

func TestCleanSegmentRepairsBoldTags(t *testing.T) {
	for _, c := range []struct {
		in   string
		bold bool
		want string
	}{
		{"<b>主要结果。</b>我们评估了模型。", true, "<b>主要结果。</b>我们评估了模型。"},
		// Escaped as the prompt was, or in other spellings.
		{"&lt;b&gt;分析。&lt;/b&gt;由于", true, "<b>分析。</b>由于"},
		{"<strong>设置</strong> 我们", true, "<b>设置</b> 我们"},
		{"<B >设置</ B> 我们", true, "<b>设置</b> 我们"},
		// Unbalanced, nested or empty tags are dropped, never shown.
		{"<b>没有闭合的粗体", true, "没有闭合的粗体"},
		{"多余的</b>闭合<b>标签</b>", true, "多余的闭合<b>标签</b>"},
		{"<b>外<b>内</b>尾</b>后", true, "<b>外内</b>尾后"},
		{"<b></b>空的<b> </b>", true, "空的"},
		// White space at a span's edges goes outside it.
		{"<b> 问题一： </b>答案", true, "<b>问题一：</b> 答案"},
		// Never inside math.
		{"公式 $<b>x</b> + y$ 与 <b>粗体</b>", true, "公式 $x + y$ 与 <b>粗体</b>"},
		// A source without bold keeps none the model added.
		{"<b>多出来的</b>粗体", false, "多出来的粗体"},
		// Other angle brackets are the text's.
		{"当 a &lt; b 且 c > d", false, "当 a < b 且 c > d"},
		{"当 a < b 时 <b>成立</b>", true, "当 a < b 时 <b>成立</b>"},
	} {
		if got := cleanSegment(c.in, c.bold); got != c.want {
			t.Errorf("cleanSegment(%q, %v) = %q, want %q", c.in, c.bold, got, c.want)
		}
	}
}

// wellFormed reports whether s has whole, unnested, non-empty bold spans.
func wellFormed(s string) bool {
	open := false
	for i := 0; i < len(s); i++ {
		switch {
		case strings.HasPrefix(s[i:], boldOpen):
			if open || strings.HasPrefix(s[i+len(boldOpen):], boldClose) {
				return false
			}
			open = true
		case strings.HasPrefix(s[i:], boldClose):
			if !open {
				return false
			}
			open = false
		}
	}
	return !open
}

func TestSplitTranslationKeepsBoldSpans(t *testing.T) {
	for _, c := range []struct {
		name    string
		text    string
		weights []int
		want    []string
	}{
		{
			"a span the cut goes through is closed and opened again",
			"<b>问题一：缓存能否缩小到原来的五分之一？回答一：可以，而且质量不变。</b>",
			[]int{1, 1},
			[]string{"<b>问题一：缓存能否缩小到原来的五分之一？</b>", "<b>回答一：可以，而且质量不变。</b>"},
		},
		{
			"a span before the cut stays whole",
			"<b>主要结果。</b>我们在下游任务上评估了模型。结果总结在图四和表一中。",
			[]int{1, 1},
			[]string{"<b>主要结果。</b>我们在下游任务上评估了模型。", "结果总结在图四和表一中。"},
		},
		{
			"spaced text",
			"<b>Main Results.</b> We evaluate the models on many tasks. <b>Analysis.</b> Since the evicted entries are gone.",
			[]int{1, 1},
			[]string{"<b>Main Results.</b> We evaluate the models on many tasks.", "<b>Analysis.</b> Since the evicted entries are gone."},
		},
	} {
		got := splitTranslation(c.text, c.weights)
		if strings.Join(got, "|") != strings.Join(c.want, "|") {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	// Wherever the cuts fall, every part is well formed, and the parts make
	// up the text.
	text := "前文<b>粗体的一段话，中间有逗号，还有句号。继续粗体。</b>后文也很长，有好几句。最后一句。"
	for k := 2; k <= 5; k++ {
		for w := 1; w <= 6; w++ {
			weights := make([]int, k)
			for i := range weights {
				weights[i] = 1 + (i*w)%5
			}
			parts := splitTranslation(text, weights)
			for _, p := range parts {
				if !wellFormed(p) {
					t.Fatalf("weights %v: part %q not well formed in %q", weights, p, parts)
				}
			}
			if Plain(strings.Join(parts, "")) != Plain(text) {
				t.Fatalf("weights %v: parts %q do not make up the text", weights, parts)
			}
		}
	}
}

func TestPageTextsAndTranslatableIgnoreTags(t *testing.T) {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "<b>Setup.</b> We use one GPU."},
		{ID: 1, Page: 1, Kind: "text", Text: "<b>Analysis.</b> It works."},
		{ID: 2, Page: 1, Kind: "text", Text: "<b>1</b>"},
	}
	res := &Result{Items: map[int]string{0: "<b>设置。</b>我们使用一块 GPU。"}}
	got := PageTexts(l, res)[0]
	if want := "设置。我们使用一块 GPU。\nAnalysis. It works.\n1\n"; got != want {
		t.Fatalf("PageTexts = %q, want %q", got, want)
	}
	// The letters of a tag are not the text's.
	if Translatable(l.Blocks[2], false) {
		t.Fatal("a bold digit is translatable")
	}
	if chars(l.Blocks[1]) != len("Analysis. It works.") {
		t.Fatalf("chars = %d", chars(l.Blocks[1]))
	}
}

func TestSystemPromptAsksToKeepBold(t *testing.T) {
	p := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if !strings.Contains(p, "<b>…</b>") || !strings.Contains(p, "never add <b>") {
		t.Fatalf("system prompt says nothing of bold:\n%s", p)
	}
}

func TestRunKeepsBoldThroughBrokenParagraphs(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}, {W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "<b>Q2: Does the number of shots matter? A2: Effective across zero-shot to ten-shot inference.</b> We further examine", Next: 1},
		{ID: 1, Page: 2, Kind: "text", Text: "the cache under different numbers of shots, and report the results in Table 10."},
		{ID: 2, Page: 2, Kind: "text", Text: "Plain text, a < b, with no bold at all in it."},
	}
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bodies[0], `<b>Q2: Does the number of shots matter?`) || !strings.Contains(bodies[0], `a &lt; b`) {
		t.Fatalf("request %s", bodies[0])
	}
	// The mock echoes the segment after "译": the span opens the chain's
	// first part and stays whole in it.
	if !strings.HasPrefix(res.Items[0], "译<b>Q2: Does the number of shots matter?") || !wellFormed(res.Items[0]) || !wellFormed(res.Items[1]) {
		t.Fatalf("parts %q / %q", res.Items[0], res.Items[1])
	}
	if strings.Contains(res.Items[1], "<b>") {
		t.Fatalf("bold leaked into the second part: %q", res.Items[1])
	}
	if res.Items[2] != "译Plain text, a < b, with no bold at all in it." {
		t.Fatalf("item 2 = %q", res.Items[2])
	}
}
