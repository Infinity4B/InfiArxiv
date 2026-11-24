package engine

import (
	"math"
	"strings"
	"testing"

	"infiarxiv/internal/llm"
)

func estimateTokens(text string) int {
	if text == "" {
		return 0
	}
	return max(int(math.Round(estimateTokensFloat(text))), 1)
}

func TestEstimateTokensByScript(t *testing.T) {
	if got := estimateTokens(""); got != 0 {
		t.Fatalf("empty = %d, want 0", got)
	}
	// Pure Latin prose: ~4 chars per token.
	latin := strings.Repeat("attention ", 40) // 400 ASCII letters + spaces
	if got := estimateTokens(latin); got != 100 {
		t.Errorf("latin 400 chars = %d tokens, want 100", got)
	}
	// Pure CJK text: ~1.5 chars per token, much denser per char than Latin.
	cjk := strings.Repeat("注意力", 100) // 300 Han chars
	if got := estimateTokens(cjk); got != 200 {
		t.Errorf("cjk 300 chars = %d tokens, want 200", got)
	}
	if estimateTokens(cjk) <= estimateTokens(latin[:300]) {
		t.Errorf("expected CJK (%d) to take more tokens than equal-length Latin (%d)", estimateTokens(cjk), estimateTokens(latin[:300]))
	}
	// Cyrillic / non-Latin alphabetic text: ~2 chars per token.
	cyr := strings.Repeat("внимание", 10) // 80 Cyrillic chars
	if got := estimateTokens(cyr); got != 40 {
		t.Errorf("cyrillic 80 chars = %d tokens, want 40", got)
	}
	// Symbols, XML tags and math: ~2 chars per token for non-letters.
	tag := `<seg id="12">$</seg>`
	if got := estimateTokens(tag); got < 6 || got > 12 {
		t.Errorf("tag %q = %d tokens, out of expected range", tag, got)
	}
}

func TestEstimateLayoutBatchesAndPromptOverhead(t *testing.T) {
	l := testLayout(60) // ~3,700 source chars
	base := Settings{
		TargetLanguage: "zh-Hans",
		BatchChars:     10000,
		Title:          "Attention Is All You Need",
		Abstract:       strings.Repeat("The dominant sequence transduction models are based on complex networks. ", 15),
		CustomPrompt:   "attention -> 注意力",
	}
	oneBatch := EstimateLayout(l, base, llm.Price{}, nil)
	if oneBatch.Blocks != 60 || oneBatch.Batches != 1 {
		t.Fatalf("oneBatch = %+v, want 60 blocks in 1 batch", oneBatch)
	}
	if oneBatch.Cost != 0 || oneBatch.Currency != "" {
		t.Errorf("unpriced estimate has cost = %v %q", oneBatch.Cost, oneBatch.Currency)
	}

	// Splitting into more batches repeats the system prompt (with title,
	// abstract and custom instructions) in every request, raising input tokens
	// while keeping output tokens the same.
	split := base
	split.BatchChars = 1000
	manyBatches := EstimateLayout(l, split, llm.Price{}, nil)
	if manyBatches.Batches <= 2 {
		t.Fatalf("manyBatches.Batches = %d, want > 2", manyBatches.Batches)
	}
	if manyBatches.InputTokens <= oneBatch.InputTokens {
		t.Errorf("more batches should cost more input tokens: %d <= %d", manyBatches.InputTokens, oneBatch.InputTokens)
	}
	if manyBatches.OutputTokens != oneBatch.OutputTokens {
		t.Errorf("output tokens changed across batch sizes: %d != %d", manyBatches.OutputTokens, oneBatch.OutputTokens)
	}
	// Extra input tokens should roughly equal (Batches-1) * (sysTokens + overhead).
	sysTok := estimateTokens(systemPrompt(base))
	wantDelta := (manyBatches.Batches - 1) * (sysTok + int(requestOverheadTokens))
	gotDelta := manyBatches.InputTokens - oneBatch.InputTokens
	if math.Abs(float64(gotDelta-wantDelta)) > float64(manyBatches.Batches) {
		t.Errorf("extra input tokens = %d, want about %d", gotDelta, wantDelta)
	}
}

func TestEstimateLayoutPricingAndCurrency(t *testing.T) {
	l := testLayout(20)
	s := Settings{TargetLanguage: "zh-Hans", BatchChars: 6000}

	cny := EstimateLayout(l, s, llm.Price{Input: 2, Output: 8, Currency: "CNY"}, nil)
	wantCNY := (float64(cny.InputTokens)*2 + float64(cny.OutputTokens)*8) / 1e6
	if cny.Currency != "CNY" || math.Abs(cny.Cost-wantCNY) > 1e-12 {
		t.Fatalf("CNY = %+v, want cost %v CNY", cny, wantCNY)
	}

	usd := EstimateLayout(l, s, llm.Price{Input: 1, Output: 4, Currency: "USD"}, nil)
	wantUSD := (float64(usd.InputTokens)*1 + float64(usd.OutputTokens)*4) / 1e6
	if usd.Currency != "USD" || math.Abs(usd.Cost-wantUSD) > 1e-12 {
		t.Fatalf("USD = %+v, want cost %v USD", usd, wantUSD)
	}

	// Default currency when omitted is CNY, matching llm.Totals.Priced.
	def := EstimateLayout(l, s, llm.Price{Input: 1, Output: 2}, nil)
	if def.Currency != "CNY" || def.Cost <= 0 {
		t.Fatalf("default currency = %+v", def)
	}
}

func TestEstimateLayoutReferencesAndPartialResult(t *testing.T) {
	l := &Layout{
		Version: LayoutVersion,
		Pages:   []Page{{W: 612, H: 792}},
		Blocks: []Block{
			{ID: 0, Page: 1, Kind: "text", Text: "First half of a broken paragraph ", Next: 1},
			{ID: 1, Page: 1, Kind: "text", Text: "continued in the second block."},
			{ID: 2, Page: 1, Kind: "text", Text: "An independent paragraph already translated."},
			{ID: 3, Page: 1, Kind: "reference", Text: "[1] Vaswani et al. Attention is all you need."},
			{ID: 4, Page: 1, Kind: "text", Text: "12345"}, // non-translatable (no letters)
		},
	}
	s := Settings{TargetLanguage: "zh-Hans", BatchChars: 6000, References: false}

	full := EstimateLayout(l, s, llm.Price{}, nil)
	if full.Blocks != 3 {
		t.Fatalf("without references: blocks = %d, want 3", full.Blocks)
	}
	withRefs := EstimateLayout(l, Settings{TargetLanguage: "zh-Hans", BatchChars: 6000, References: true}, llm.Price{}, nil)
	if withRefs.Blocks != 4 || withRefs.InputTokens <= full.InputTokens {
		t.Fatalf("with references: %+v vs without %+v", withRefs, full)
	}

	// Partial result: block 2 is done, block 0 is done but its continuation 1
	// is missing so the whole broken paragraph (0+1) must be sent again.
	partial := &Result{Items: map[int]string{0: "前半段", 2: "已译"}}
	rem := EstimateLayout(l, s, llm.Price{}, partial)
	if rem.Blocks != 2 {
		t.Fatalf("partial remaining blocks = %d, want 2 (blocks 0 and 1)", rem.Blocks)
	}
	// Estimating must not mutate res.Items.
	if _, ok := partial.Items[0]; !ok {
		t.Error("EstimateLayout mutated res.Items")
	}

	// Everything translated -> zero estimate.
	done := &Result{Items: map[int]string{0: "a", 1: "b", 2: "c"}}
	if got := EstimateLayout(l, s, llm.Price{}, done); got != (Estimate{}) {
		t.Fatalf("all done = %+v, want zero", got)
	}
	if got := EstimateLayout(nil, s, llm.Price{}, nil); got != (Estimate{}) {
		t.Fatalf("nil layout = %+v, want zero", got)
	}
}

func TestEstimateLayoutAppendixAndResume(t *testing.T) {
	l := &Layout{
		Version: LayoutVersion,
		Pages:   []Page{{W: 612, H: 792}},
		Blocks: []Block{
			{ID: 0, Page: 1, Kind: "text", Text: "Main paper body paragraph."},
			{ID: 1, Page: 1, Kind: "reference", Text: "[1] Vaswani et al. Attention is all you need."},
			{ID: 2, Page: 1, Kind: "heading", Text: "Appendix A", Appendix: true},
			{ID: 3, Page: 1, Kind: "text", Text: "Detailed proof of the theorem in Section 2.", Appendix: true},
		},
	}
	base := EstimateLayout(l, Settings{TargetLanguage: "zh-Hans", BatchChars: 6000}, llm.Price{}, nil)
	if base.Blocks != 1 {
		t.Fatalf("default (no refs, no appendix): blocks = %d, want 1", base.Blocks)
	}
	withApp := EstimateLayout(l, Settings{TargetLanguage: "zh-Hans", BatchChars: 6000, Appendix: true}, llm.Price{}, nil)
	if withApp.Blocks != 3 || withApp.InputTokens <= base.InputTokens || withApp.SourceChars <= base.SourceChars {
		t.Fatalf("with appendix: %+v vs base %+v", withApp, base)
	}
	// Resuming after enabling appendix only counts the untranslated appendix blocks.
	alreadyBody := &Result{Items: map[int]string{0: "正文译文"}}
	resumeApp := EstimateLayout(l, Settings{TargetLanguage: "zh-Hans", BatchChars: 6000, Appendix: true}, llm.Price{}, alreadyBody)
	if resumeApp.Blocks != 2 {
		t.Fatalf("resume with appendix enabled: blocks = %d, want 2", resumeApp.Blocks)
	}
}

func TestCompareEstimateAndString(t *testing.T) {
	est := Estimate{Blocks: 10, Batches: 2, InputTokens: 1000, OutputTokens: 500, Cost: 0.05, Currency: "CNY"}
	if s := est.String(); !strings.Contains(s, "2 批") || !strings.Contains(s, "¥0.05") {
		t.Errorf("String() = %q", s)
	}
	actual := llm.Totals{Requests: 2, InputTokens: 1100, OutputTokens: 450, Cost: 0.052, Currency: "CNY"}
	cmp := CompareEstimate(est, actual)
	for _, want := range []string{"1100 / 预计 1000 (+10.0%)", "450 / 预计 500 (-10.0%)", "1550 / 预计 1500 (+3.3%)", "¥0.052 / 预计 ¥0.05"} {
		if !strings.Contains(cmp, want) {
			t.Errorf("CompareEstimate = %q, missing %q", cmp, want)
		}
	}
	// Without price configured, cost comparison is omitted.
	est.Cost = 0
	if cmp := CompareEstimate(est, actual); strings.Contains(cmp, "费用") {
		t.Errorf("unpriced CompareEstimate should omit cost: %q", cmp)
	}
}
