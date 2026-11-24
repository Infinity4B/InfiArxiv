package engine

import (
	"context"
	"os"
	"regexp"
	"slices"
	"strconv"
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
		keep style
		want string
	}{
		{"<b>主要结果。</b>我们评估了模型。", bold, "<b>主要结果。</b>我们评估了模型。"},
		// Escaped as the prompt was, or in other spellings.
		{"&lt;b&gt;分析。&lt;/b&gt;由于", bold, "<b>分析。</b>由于"},
		{"<strong>设置</strong> 我们", bold, "<b>设置</b> 我们"},
		{"<B >设置</ B> 我们", bold, "<b>设置</b> 我们"},
		// Unbalanced, nested or empty tags are dropped, never shown.
		{"<b>没有闭合的粗体", bold, "没有闭合的粗体"},
		{"多余的</b>闭合<b>标签</b>", bold, "多余的闭合<b>标签</b>"},
		{"<b>外<b>内</b>尾</b>后", bold, "<b>外内</b>尾后"},
		{"<b></b>空的<b> </b>", bold, "空的"},
		// White space at a span's edges goes outside it.
		{"<b> 问题一： </b>答案", bold, "<b>问题一：</b> 答案"},
		// Never inside math.
		{"公式 $<b>x</b> + y$ 与 <b>粗体</b>", bold, "公式 $x + y$ 与 <b>粗体</b>"},
		// A source without bold keeps none the model added.
		{"<b>多出来的</b>粗体", 0, "多出来的粗体"},
		// Other angle brackets are the text's.
		{"当 a &lt; b 且 c > d", 0, "当 a < b 且 c > d"},
		{"当 a < b 时 <b>成立</b>", bold, "当 a < b 时 <b>成立</b>"},
	} {
		if got := cleanSegment(c.in, c.keep, false); got != c.want {
			t.Errorf("cleanSegment(%q, %v, false) = %q, want %q", c.in, c.keep, got, c.want)
		}
	}
}

// wellFormed reports whether s has whole, non-empty spans, each style one
// level deep, nested in the other or not.
func wellFormed(s string) bool {
	var stack []string
	for i := 0; i < len(s); i++ {
		for _, st := range styles {
			switch {
			case strings.HasPrefix(s[i:], st.open):
				if slices.Contains(stack, st.open) || strings.HasPrefix(s[i+len(st.open):], st.close) {
					return false
				}
				stack = append(stack, st.open)
			case strings.HasPrefix(s[i:], st.close):
				if len(stack) == 0 || stack[len(stack)-1] != st.open {
					return false
				}
				stack = stack[:len(stack)-1]
			}
		}
	}
	return len(stack) == 0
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
	if Translatable(l.Blocks[2], false, false) {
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

func TestPromptTextKeepsItalicsAndScripts(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"<i>Heavy-Hitters for low miss rate</i>: named heavy-hitters (H$_{2}$).", "<i>Heavy-Hitters for low miss rate</i>: named heavy-hitters (H$_{2}$)."},
		{"<b>Definition D.2</b> (Monotone). <i>A set f is monotone if T < S.</i>", "<b>Definition D.2</b> (Monotone). <i>A set f is monotone if T &lt; S.</i>"},
		// One inside the other: the longer outside.
		{"<i>Proof. <b>Remark.</b> We remark that.</i>", "<i>Proof. <b>Remark.</b> We remark that.</i>"},
		{"<b><i>Q2:</i> Does it? <i>A2:</i> Yes.</b> We", "<b><i>Q2:</i> Does it? <i>A2:</i> Yes.</b> We"},
		// Only <i> and </i> are tags: <em> and <I> in a source are text.
		{"<em>x</em> <I>y</I>", "&lt;em&gt;x&lt;/em&gt; &lt;I&gt;y&lt;/I&gt;"},
	} {
		if got := promptText(c.in); got != c.want {
			t.Errorf("promptText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestCleanSegmentRepairsItalicTags(t *testing.T) {
	for _, c := range []struct {
		in   string
		keep style
		want string
	}{
		{"<i>重击者</i>：我们发现", italic, "<i>重击者</i>：我们发现"},
		// <em> and other spellings are <i>.
		{"<em>稀疏性</em>：我们", italic, "<i>稀疏性</i>：我们"},
		{"&lt;em&gt;稀疏性&lt;/em&gt;：我们", italic, "<i>稀疏性</i>：我们"},
		{"< I >稀疏性</ EM> 我们", italic, "<i>稀疏性</i> 我们"},
		// Unpaired or nested in their own style: dropped, never shown.
		{"<i>没有闭合的斜体", italic, "没有闭合的斜体"},
		{"多余的</i>闭合<em>标签</em>", italic, "多余的闭合<i>标签</i>"},
		{"<i>外<i>内</i>尾</i>后", italic, "<i>外内</i>尾后"},
		{"<i></i>空的<em> </em>", italic, "空的"},
		{"</em>只有闭合", italic, "只有闭合"},
		// Never inside math.
		{"公式 $<i>x</i>_{2}$ 与 <i>斜体</i>", italic, "公式 $x_{2}$ 与 <i>斜体</i>"},
		// A style the source has none of is dropped, the other kept.
		{"<i>多出来的</i>斜体与<b>粗体</b>", bold, "多出来的斜体与<b>粗体</b>"},
		{"<b>多出来的</b>粗体与<i>斜体</i>", italic, "多出来的粗体与<i>斜体</i>"},
		{"<em>多出来的</em>斜体", 0, "多出来的斜体"},
		// Bold and italics, nested or crossed, come out well formed.
		{"<b><em>问题二：</em>次数重要吗？</b>是的", bold | italic, "<b><i>问题二：</i>次数重要吗？</b>是的"},
		{"<i>定义：<b>单调</b>的集合函数</i>后文", bold | italic, "<i>定义：<b>单调</b>的集合函数</i>后文"},
		{"<b>粗<i>粗斜</b>斜</i>正", bold | italic, "<b>粗<i>粗斜</i></b><i>斜</i>正"},
		{"<b><i>都有</b></i>后", bold | italic, "<b><i>都有</i></b>后"},
	} {
		got := cleanSegment(c.in, c.keep, false)
		if got != c.want {
			t.Errorf("cleanSegment(%q, %v, false) = %q, want %q", c.in, c.keep, got, c.want)
		}
		if !wellFormed(got) {
			t.Errorf("cleanSegment(%q) = %q, not well formed", c.in, got)
		}
	}
}

func TestSplitTranslationKeepsNestedSpans(t *testing.T) {
	got := splitTranslation("<b>粗体开头，<i>斜体跨过切点。斜体还在继续</i>，粗体结尾。</b>正文后面还有一句话。", []int{1, 1})
	want := []string{"<b>粗体开头，<i>斜体跨过切点。</i></b>", "<b><i>斜体还在继续</i>，粗体结尾。</b>正文后面还有一句话。"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("got %q, want %q", got, want)
	}
	text := "前文<i>斜体的一段话，<b>中间粗体，</b>还有句号。继续斜体。</i>后文<b>也很长</b>，有<i>好几句</i>。最后一句是H$_{2}$。"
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

func TestPlainDropsItalics(t *testing.T) {
	if got := Plain("<i>Sparsity</i>: <b>bold <i>both</i></b> H$_{2}$"); got != "Sparsity: bold both H$_{2}$" {
		t.Fatalf("Plain = %q", got)
	}
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	l.Blocks = []Block{{ID: 0, Page: 1, Kind: "text", Text: "<i>abc</i>"}}
	if chars(l.Blocks[0]) != 3 {
		t.Fatalf("chars = %d", chars(l.Blocks[0]))
	}
	if got := PageTexts(l, &Result{Items: map[int]string{0: "<i>甲乙</i>丙"}})[0]; got != "甲乙丙\n" {
		t.Fatalf("PageTexts = %q", got)
	}
}

func TestSystemPromptAsksToKeepItalicsAndScripts(t *testing.T) {
	p := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if !strings.Contains(p, "<i>…</i>") || !strings.Contains(p, "<u>…</u>") || !strings.Contains(p, "never add <b>, <i>, <u>, <code> or <c=…>") || !strings.Contains(p, "H$_{2}$") {
		t.Fatalf("system prompt says nothing of italics, underlines or scripts:\n%s", p)
	}
}

func TestPromptTextKeepsUnderlines(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		// The lead-ins of 2306.14048, p2: in italics and underlined.
		{"<i><u>Sparsity for small cache size</u></i>: We observe", "<i><u>Sparsity for small cache size</u></i>: We observe"},
		{"<u>Heavy-Hitters</u> and <b><u>bold</u> too</b>, a < b", "<u>Heavy-Hitters</u> and <b><u>bold</u> too</b>, a &lt; b"},
		// Only <u> and </u> are tags: <U> and <ins> in a source are text.
		{"<U>x</U> <ins>y</ins>", "&lt;U&gt;x&lt;/U&gt; &lt;ins&gt;y&lt;/ins&gt;"},
	} {
		if got := promptText(c.in); got != c.want {
			t.Errorf("promptText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := stylesOf("<i><u>Sparsity</u></i>: x"); got != italic|underline {
		t.Errorf("stylesOf = %v", got)
	}
	if got := Plain("<i><u>Sparsity</u></i>: <u>x</u>"); got != "Sparsity: x" {
		t.Errorf("Plain = %q", got)
	}
}

func TestCleanSegmentRepairsUnderlineTags(t *testing.T) {
	for _, c := range []struct {
		in   string
		keep style
		want string
	}{
		{"<i><u>小缓存的稀疏性</u></i>：我们", italic | underline, "<i><u>小缓存的稀疏性</u></i>：我们"},
		// <ins>, other cases and stray spaces are <u>.
		{"<ins>稀疏性</ins>：我们", underline, "<u>稀疏性</u>：我们"},
		{"&lt;u&gt;稀疏性&lt;/u&gt;：我们", underline, "<u>稀疏性</u>：我们"},
		{"< U >稀疏性</ INS> 我们", underline, "<u>稀疏性</u> 我们"},
		// Unpaired, nested in itself, empty, or in math: dropped.
		{"<u>没有闭合的下划线", underline, "没有闭合的下划线"},
		{"<u>外<u>内</u>尾</u>后", underline, "<u>外内</u>尾后"},
		{"<u> </u>空的", underline, "空的"},
		{"公式 $<u>x</u>_{2}$ 与 <u>下划线</u>", underline, "公式 $x_{2}$ 与 <u>下划线</u>"},
		// Where the source has none, dropped; the others kept.
		{"<u>多出来的</u>下划线与<i>斜体</i>", italic, "多出来的下划线与<i>斜体</i>"},
		{"<i>斜体</i>与<u>下划线</u>", underline, "斜体与<u>下划线</u>"},
		// Nested or crossed with italics and bold, they come out well formed.
		{"<u><i>都有</u></i>后", italic | underline, "<i><u>都有</u></i>后"},
		{"<i>斜<u>斜下</i>下</u>正", italic | underline, "<i>斜<u>斜下</u></i><u>下</u>正"},
		{"<b><i><u>三者</u></i>粗</b>", bold | italic | underline, "<b><i><u>三者</u></i>粗</b>"},
	} {
		got := cleanSegment(c.in, c.keep, false)
		if got != c.want {
			t.Errorf("cleanSegment(%q, %v, false) = %q, want %q", c.in, c.keep, got, c.want)
		}
		if !wellFormed(got) {
			t.Errorf("cleanSegment(%q) = %q, not well formed", c.in, got)
		}
	}
}

func TestSplitTranslationKeepsUnderlines(t *testing.T) {
	text := "前文。<i><u>下划线的一段话，还有句号。继续下划线。再来一句。</u></i>后文<u>也有</u>。最后一句。"
	reopened := false
	for k := 2; k <= 4; k++ {
		for w := 1; w <= 6; w++ {
			weights := make([]int, k)
			for i := range weights {
				weights[i] = 1 + (i*w)%5
			}
			parts := splitTranslation(text, weights)
			for i, p := range parts {
				if !wellFormed(p) {
					t.Fatalf("weights %v: part %q not well formed in %q", weights, p, parts)
				}
				// A cut through the span closes it and opens it again.
				reopened = reopened || (i > 0 && strings.HasPrefix(p, "<i><u>") && !strings.HasPrefix(p, "<i><u>下划线的"))
			}
			if Plain(strings.Join(parts, "")) != Plain(text) {
				t.Fatalf("weights %v: parts %q do not make up the text", weights, parts)
			}
		}
	}
	if !reopened {
		t.Error("no cut went through the underlined span")
	}
}

func TestRunKeepsUnderlines(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "<i><u>Sparsity for small cache size</u></i>: We observe that even when trained densely."},
		{ID: 1, Page: 1, Kind: "text", Text: "No underline here, a < b."},
	}
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bodies[0], `<i><u>Sparsity for small cache size</u></i>: We observe`) {
		t.Fatalf("request %s", bodies[0])
	}
	if res.Items[0] != "译<i><u>Sparsity for small cache size</u></i>: We observe that even when trained densely." {
		t.Fatalf("item 0 = %q", res.Items[0])
	}
	if res.Items[1] != "译No underline here, a < b." {
		t.Fatalf("item 1 = %q", res.Items[1])
	}
}

func TestRunKeepsItalicsAndScripts(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}, {W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "<i>Heavy-Hitters for low miss rate</i>: a small set of tokens, named heavy-hitters (H$_{2}$). <i>H$_{2}$ provides an", Next: 1},
		{ID: 1, Page: 2, Kind: "text", Text: "opportunity to step away</i> from the problem$^{1}$."},
		{ID: 2, Page: 2, Kind: "text", Text: "$^{1}$Belady’s Algorithm is optimal for standard cache."},
	}
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bodies[0], `<i>Heavy-Hitters for low miss rate</i>: a small set`) || !strings.Contains(bodies[0], `<i>H$_{2}$ provides an opportunity to step away</i>`) {
		t.Fatalf("request %s", bodies[0])
	}
	for _, id := range []int{0, 1, 2} {
		if !wellFormed(res.Items[id]) {
			t.Fatalf("item %d = %q not well formed", id, res.Items[id])
		}
	}
	if !strings.HasPrefix(res.Items[0], "译<i>Heavy-Hitters for low miss rate</i>:") || !strings.Contains(res.Items[0]+res.Items[1], "(H$_{2}$)") {
		t.Fatalf("parts %q / %q", res.Items[0], res.Items[1])
	}
	if res.Items[2] != "译$^{1}$Belady’s Algorithm is optimal for standard cache." {
		t.Fatalf("item 2 = %q", res.Items[2])
	}
}

func TestUserPromptMarksLineListSegments(t *testing.T) {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "$^{1}$University of Maryland\n$^{2}$University of Waterloo"},
		{ID: 1, Page: 1, Kind: "text", Text: "Ordinary prose paragraph stays on one line."},
		{ID: 2, Page: 1, Kind: "text", Text: "<b>Date:</b> June 18, 2026\n<b>Code:</b> https://example.com"},
	}
	p := userPrompt(l, []int{0, 1, 2})
	want0 := "<seg id=\"0\" lines=\"preserve\">\n$^{1}$University of Maryland\n$^{2}$University of Waterloo\n</seg>"
	if !strings.Contains(p, want0) {
		t.Fatalf("prompt lacks multiline seg 0:\n%s", p)
	}
	want1 := `<seg id="1">Ordinary prose paragraph stays on one line.</seg>`
	if !strings.Contains(p, want1) {
		t.Fatalf("prompt lacks single-line seg 1:\n%s", p)
	}
	// Bold tags on separate lines are not merged across a newline.
	want2 := "<seg id=\"2\" lines=\"preserve\">\n<b>Date:</b> June 18, 2026\n<b>Code:</b> https://example.com\n</seg>"
	if !strings.Contains(p, want2) {
		t.Fatalf("prompt lacks multiline seg 2:\n%s", p)
	}
	sys := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if !strings.Contains(sys, `lines="preserve"`) {
		t.Fatalf("system prompt lacks lines=\"preserve\" instruction:\n%s", sys)
	}
}

func TestCleanSegmentPreservesOrJoinsLines(t *testing.T) {
	for _, c := range []struct {
		in        string
		keep      style
		keepLines bool
		want      string
	}{
		// Preserved line lists normalize line endings, <br>, and blank lines.
		{"\n$^{1}$马里兰大学\r\n\n$^{2}$滑铁卢大学\n", 0, true, "$^{1}$马里兰大学\n$^{2}$滑铁卢大学"},
		{"日期：2026年6月18日<br/>代码：https://example.com", 0, true, "日期：2026年6月18日\n代码：https://example.com"},
		{"<b>日期：</b>2026年<br><b>代码：</b>https://example.com", bold, true, "<b>日期：</b>2026年\n<b>代码：</b>https://example.com"},
		// Ordinary prose joins accidental line breaks without adding CJK spaces.
		{"第一句中文。\n第二句中文。", 0, false, "第一句中文。第二句中文。"},
		{"First line of\nEnglish prose.", 0, false, "First line of English prose."},
	} {
		if got := cleanSegment(c.in, c.keep, c.keepLines); got != c.want {
			t.Errorf("cleanSegment(%q, %v, %v) = %q, want %q", c.in, c.keep, c.keepLines, got, c.want)
		}
	}
}

func TestRunPreservesLineListBreaks(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	l.Blocks = []Block{
		{ID: 0, Page: 1, Kind: "text", Text: "Date: June 18, 2026\nCode: https://github.com/hdacnw/guava-release"},
		{ID: 1, Page: 1, Kind: "text", Text: "Ordinary paragraph without line breaks."},
	}
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bodies[0], `lines="preserve"`) {
		t.Fatalf("request lacked lines=\"preserve\": %s", bodies[0])
	}
	if got, want := res.Items[0], "译\nDate: June 18, 2026\nCode: https://github.com/hdacnw/guava-release"; got != want {
		t.Fatalf("item 0 = %q, want %q", got, want)
	}
	if got, want := res.Items[1], "译Ordinary paragraph without line breaks."; got != want {
		t.Fatalf("item 1 = %q, want %q", got, want)
	}
	// Older layout versions still load for display, while Current() is false.
	dir := t.TempDir()
	old := &Layout{Version: LayoutVersion - 1, Pages: []Page{{W: 612, H: 792}}, Blocks: l.Blocks}
	if err := writeJSON(dir+"/"+layoutFile, old); err != nil {
		t.Fatal(err)
	}
	loaded := LoadLayout(dir)
	if loaded == nil || loaded.Version != LayoutVersion-1 || loaded.Current() {
		t.Fatalf("LoadLayout(old) = %+v", loaded)
	}
}

func TestPromptTextWritesCodeAndColours(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"<b>Prev tool output</b>:\n<code><c=#7aa044>aligned above</c></code>", "<b>Prev tool output</b>:\n<code><c=#7aa044>aligned above</c></code>"},
		{"<code><c=#70ad47>grasp(“</c><c=#c00000>red cube</c><c=#70ad47>”)</c></code>", "<code><c=#70ad47>grasp(“</c><c=#c00000>red cube</c><c=#70ad47>”)</c></code>"},
		// A $ in code is no math, so the tags after it are kept.
		{"<code>echo $HOME</code> and <i>x$</i>", "<code>echo $HOME</code> and <i>x$</i>"},
		// A colour's tag without a colour is the text's own (the reader
		// writes a </c> of the text's as ‹/c›).
		{"a <c>b</c>", "a &lt;c&gt;b"},
	} {
		if got := promptText(c.in); got != c.want {
			t.Errorf("promptText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := Plain("<b>Tool</b>: <code><c=#70ad47>grasp()</c></code>"); got != "Tool: grasp()" {
		t.Errorf("Plain = %q", got)
	}
	if got := stylesOf("<code><c=#70ad47>x</c></code>"); got != code|colored {
		t.Errorf("stylesOf = %v", got)
	}
	if got := colorsOf("<c=#70ad47>a</c><c=#C00000>b</c><c=#70ad47>c</c>"); !slices.Equal(got, []string{"#70ad47", "#c00000"}) {
		t.Errorf("colorsOf = %v", got)
	}
}

func TestCleanSegmentKeepsCodeAndTheSourcesColours(t *testing.T) {
	keep := bold | code | colored
	src := []string{"#7aa044"}
	for _, c := range []struct{ in, want string }{
		{"<b>上一工具输出</b>：\n<code><c=#7aa044>aligned above</c></code>", "<b>上一工具输出</b>：\n<code><c=#7aa044>aligned above</c></code>"},
		// Loosely written: <tt>, quotes and spaces, upper case.
		{`<tt><c = "#7AA044">aligned</c></tt>`, "<code><c=#7aa044>aligned</c></code>"},
		// A colour the source has not is dropped, its text kept.
		{"<c=#ff0000>红</c>色", "红色"},
		// Code written as math is code again.
		{"状态：<code>$[x,y,z]$</code>", "状态：<code>[x,y,z]</code>"},
		{"状态：$<code>[x,y,z]</code>$", "状态：<code>[x,y,z]</code>"},
		{"状态：<code><c=#7aa044>$[x,y,z]$</c></code>。", "状态：<code><c=#7aa044>[x,y,z]</c></code>。"},
		// A $ of the code's own stays.
		{"<code>echo $HOME</code> 与 $x$", "<code>echo $HOME</code> 与 $x$"},
	} {
		if got := cleanSegment(c.in, keep, true, src...); got != c.want {
			t.Errorf("cleanSegment(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	// Without code in the source, a translation's <code> goes.
	if got := cleanSegment("<code>x</code> 与 $y$", bold, false); got != "x 与 $y$" {
		t.Errorf("cleanSegment = %q", got)
	}
}

func TestSplitTranslationCutsColourSpans(t *testing.T) {
	got := splitTranslation("<c=#c00000>甲乙丙丁戊己庚辛</c>", []int{4, 4})
	if len(got) != 2 || got[0] != "<c=#c00000>甲乙丙丁</c>" || got[1] != "<c=#c00000>戊己庚辛</c>" {
		t.Fatalf("splitTranslation = %q", got)
	}
}

func TestLayoutVersionMatchesTheReaders(t *testing.T) {
	src, err := os.ReadFile("../../src/layout.ts")
	if err != nil {
		t.Skip(err)
	}
	m := regexp.MustCompile(`export const LAYOUT_VERSION = (\d+);`).FindSubmatch(src)
	if m == nil || string(m[1]) != strconv.Itoa(LayoutVersion) {
		t.Fatalf("src/layout.ts has LAYOUT_VERSION %s, the engine %d", m[1], LayoutVersion)
	}
}

func TestSystemPromptKeepsCode(t *testing.T) {
	p := systemPrompt(Settings{TargetLanguage: "zh-Hans"})
	if !strings.Contains(p, "<code>…</code>") || !strings.Contains(p, "<c=#rrggbb>…</c>") || !strings.Contains(p, "never write it as $…$ math") {
		t.Fatalf("system prompt says nothing of code or colours:\n%s", p)
	}
}

func TestSaveLayoutKeepsUnderlines(t *testing.T) {
	dir := t.TempDir()
	want := []Rect{{X: 108, Y: 528.27, W: 113.76, H: 0.4}}
	l := &Layout{
		Version: LayoutVersion,
		Pages:   []Page{{W: 612, H: 792}},
		Blocks: []Block{
			{ID: 0, Page: 1, Kind: "text", Text: "<u>Sparsity</u>: ok", Underlines: want},
			{ID: 1, Page: 1, Kind: "text", Text: "Plain paragraph."},
		},
	}
	if err := SaveLayout(dir, l); err != nil {
		t.Fatalf("SaveLayout: %v", err)
	}
	got := LoadLayout(dir)
	if got == nil || len(got.Blocks) != 2 {
		t.Fatalf("LoadLayout = %#v", got)
	}
	if len(got.Blocks[0].Underlines) != 1 || got.Blocks[0].Underlines[0] != want[0] {
		t.Fatalf("Underlines = %#v, want %#v", got.Blocks[0].Underlines, want)
	}
	if got.Blocks[1].Underlines != nil {
		t.Fatalf("unexpected Underlines on plain block: %#v", got.Blocks[1].Underlines)
	}
}
