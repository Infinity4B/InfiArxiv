package engine

import (
	"fmt"
	"math"
	"strings"
	"unicode"

	"infiarxiv/internal/llm"
)

// Estimate is the predicted token usage and cost of translating a paper's
// paragraphs before any requests are sent.
type Estimate struct {
	// Blocks is how many translatable blocks will be sent.
	Blocks int `json:"blocks"`
	// Batches is how many requests the planner splits them into.
	Batches int `json:"batches"`
	// SourceChars is the total plain characters of those blocks.
	SourceChars int `json:"sourceChars"`
	// InputTokens is the estimated prompt tokens across all batches
	// (system prompt with title, abstract and instructions, plus segments).
	InputTokens int `json:"inputTokens"`
	// OutputTokens is the estimated completion tokens across all batches.
	OutputTokens int `json:"outputTokens"`
	// Cost is the estimated cost in Currency from the model's configured
	// price; 0 when no price is configured.
	Cost     float64 `json:"cost,omitempty"`
	Currency string  `json:"currency,omitempty"`
}

// Per-script character-to-token heuristics and per-request framing overhead,
// kept as constants so they can be calibrated against actual usage logs.
const (
	charsPerTokenLatin  = 4.0 // ASCII/Latin letters and ASCII spaces
	charsPerTokenCJK    = 1.5 // Han, Hiragana, Katakana, Hangul
	charsPerTokenOther  = 2.0 // Other scripts (Cyrillic, Arabic, Greek, etc.)
	charsPerTokenSymbol = 2.0 // Digits, punctuation, math symbols, XML tags

	requestOverheadTokens = 16.0 // chat message role/framing tokens per request
)

// outputRatio estimates completion tokens per source token of segment body
// text for targetLanguage: a translation takes about as many tokens as its
// source, a little more in the languages tokenizers split finer.
func outputRatio(targetLanguage string) float64 {
	switch targetLanguage {
	case "ja", "ko", "ru", "ar", "vi", "tr", "pl":
		return 1.25
	}
	return 1.15
}

func isCJK(r rune) bool {
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func estimateTokensFloat(text string) float64 {
	var tokens float64
	for _, r := range text {
		switch {
		case isCJK(r):
			tokens += 1.0 / charsPerTokenCJK
		case (r < 128 && (unicode.IsLetter(r) || unicode.IsSpace(r))) || unicode.Is(unicode.Latin, r):
			tokens += 1.0 / charsPerTokenLatin
		case unicode.IsLetter(r):
			tokens += 1.0 / charsPerTokenOther
		default:
			tokens += 1.0 / charsPerTokenSymbol
		}
	}
	return tokens
}

// EstimateTokens estimates how many tokens text takes in a typical BPE
// tokenizer, using different chars-per-token heuristics for CJK, Latin,
// other scripts and symbols.
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	return max(int(math.Round(estimateTokensFloat(text))), 1)
}

// EstimateLayout predicts the token usage and cost of translating l under s
// with price. When res is non-nil, paragraphs already complete in res are
// skipped, matching Translator.Run.
func EstimateLayout(l *Layout, s Settings, price llm.Price, res *Result) Estimate {
	if l == nil || len(l.Blocks) == 0 {
		return Estimate{}
	}
	if s.BatchChars <= 0 {
		s.BatchChars = 6000
	}
	var all []int
	for _, b := range l.Blocks {
		if Translatable(b, s.References, s.Appendix) {
			all = append(all, b.ID)
		}
	}
	if len(all) == 0 {
		return Estimate{}
	}
	done := map[int]bool{}
	if res != nil && len(res.Items) > 0 {
		for _, u := range units(l.Blocks, all) {
			complete := true
			for _, id := range u {
				if _, ok := res.Items[id]; !ok {
					complete = false
					break
				}
			}
			if complete {
				for _, id := range u {
					done[id] = true
				}
			}
		}
	}
	var todo []int
	sourceChars := 0
	for _, id := range all {
		if done[id] {
			continue
		}
		todo = append(todo, id)
		sourceChars += chars(l.Blocks[id])
	}
	if len(todo) == 0 {
		return Estimate{}
	}
	batches := planFrom(l.Blocks, todo, s.BatchChars, s.StartPage)
	if len(batches) == 0 {
		return Estimate{}
	}

	sysTokens := estimateTokensFloat(systemPrompt(s))
	ratio := outputRatio(s.TargetLanguage)
	var inTok, outTok float64
	for _, b := range batches {
		inTok += sysTokens + estimateTokensFloat(userPrompt(l, b.ids)) + requestOverheadTokens
		for _, u := range units(l.Blocks, b.ids) {
			wrapper := fmt.Sprintf("<seg id=\"%d\"></seg>\n", u[0])
			parts := make([]string, len(u))
			for i, id := range u {
				parts[i] = l.Blocks[id].Text
			}
			body := promptText(joinParts(parts))
			outTok += estimateTokensFloat(wrapper) + estimateTokensFloat(body)*ratio
		}
	}

	est := Estimate{
		Blocks:       len(todo),
		Batches:      len(batches),
		SourceChars:  sourceChars,
		InputTokens:  max(int(math.Round(inTok)), 1),
		OutputTokens: max(int(math.Round(outTok)), 1),
	}
	if price.Set() {
		priced := (llm.Totals{
			Requests:     est.Batches,
			InputTokens:  est.InputTokens,
			OutputTokens: est.OutputTokens,
		}).Priced(price)
		est.Cost = priced.Cost
		est.Currency = priced.Currency
	}
	return est
}

// String describes e for the translation log.
func (e Estimate) String() string {
	s := fmt.Sprintf("%d 批（%d 段），预计输入 %d tokens，输出 %d tokens", e.Batches, e.Blocks, e.InputTokens, e.OutputTokens)
	if e.Cost > 0 {
		s += "，费用约 " + llm.FormatCost(e.Cost, e.Currency)
	}
	return s
}

// CompareEstimate formats actual usage alongside an earlier estimate for
// the translation log, so the estimation coefficients can be calibrated.
func CompareEstimate(est Estimate, actual llm.Totals) string {
	pct := func(got, want int) string {
		if want <= 0 {
			return ""
		}
		return fmt.Sprintf(" (%+.1f%%)", float64(got-want)*100/float64(want))
	}
	estTotal := est.InputTokens + est.OutputTokens
	gotTotal := actual.InputTokens + actual.OutputTokens
	var b strings.Builder
	fmt.Fprintf(&b, "输入 %d / 预计 %d%s，输出 %d / 预计 %d%s，总计 %d / 预计 %d%s",
		actual.InputTokens, est.InputTokens, pct(actual.InputTokens, est.InputTokens),
		actual.OutputTokens, est.OutputTokens, pct(actual.OutputTokens, est.OutputTokens),
		gotTotal, estTotal, pct(gotTotal, estTotal))
	if actual.Cost > 0 && est.Cost > 0 {
		fmt.Fprintf(&b, "，费用 %s / 预计 %s", llm.FormatCost(actual.Cost, actual.Currency), llm.FormatCost(est.Cost, est.Currency))
	}
	return b.String()
}
