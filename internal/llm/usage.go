package llm

import (
	"fmt"
	"math"
)

// Totals add up the token usage of many requests, and what they cost.
type Totals struct {
	// Requests counts the requests added; Unreported those the service
	// gave no token counts for.
	Requests     int `json:"requests"`
	Unreported   int `json:"unreported,omitempty"`
	InputTokens  int `json:"inputTokens"`
	CachedTokens int `json:"cachedTokens,omitempty"`
	OutputTokens int `json:"outputTokens"`
	// ReportedCost sums the costs the service reported, in US dollars.
	ReportedCost float64 `json:"reportedCost,omitempty"`
	// Cost is what the requests cost in Currency, by the service's report
	// or else the user's prices; 0 when neither is known.
	Cost     float64 `json:"cost,omitempty"`
	Currency string  `json:"currency,omitempty"`
}

// Add counts one request.
func (t *Totals) Add(u Usage) {
	t.Requests++
	if u.InputTokens == 0 && u.OutputTokens == 0 {
		t.Unreported++
	}
	t.InputTokens += u.InputTokens
	t.CachedTokens += u.CachedTokens
	t.OutputTokens += u.OutputTokens
	t.ReportedCost += u.Cost
}

// Price is what a model costs per million tokens.
type Price struct {
	Input float64 `json:"input"`
	// CachedInput is the price of prompt tokens read from the cache; 0
	// means the same as Input.
	CachedInput float64 `json:"cachedInput,omitempty"`
	Output      float64 `json:"output"`
	// Currency is "CNY" or "USD".
	Currency string `json:"currency"`
}

// Set reports whether any price is filled in.
func (p Price) Set() bool { return p.Input > 0 || p.Output > 0 || p.CachedInput > 0 }

// Priced returns t with its cost: the one the service reported if it did,
// else the one p gives.
func (t Totals) Priced(p Price) Totals {
	t.Cost, t.Currency = 0, ""
	switch {
	case t.ReportedCost > 0:
		t.Cost, t.Currency = t.ReportedCost, "USD"
	case p.Set():
		cached := p.CachedInput
		if cached <= 0 {
			cached = p.Input
		}
		fresh := max(t.InputTokens-t.CachedTokens, 0)
		t.Cost = (float64(fresh)*p.Input + float64(t.CachedTokens)*cached + float64(t.OutputTokens)*p.Output) / 1e6
		t.Currency = p.Currency
		if t.Currency == "" {
			t.Currency = "CNY"
		}
	}
	return t
}

// String describes t for the translation log.
func (t Totals) String() string {
	s := fmt.Sprintf("%d 个请求，输入 %d tokens", t.Requests, t.InputTokens)
	if t.CachedTokens > 0 {
		s += fmt.Sprintf("（缓存命中 %d）", t.CachedTokens)
	}
	s += fmt.Sprintf("，输出 %d tokens", t.OutputTokens)
	if t.Unreported > 0 {
		s += fmt.Sprintf("，%d 个请求未返回用量", t.Unreported)
	}
	if t.Cost > 0 {
		s += "，费用约 " + FormatCost(t.Cost, t.Currency)
	}
	return s
}

// FormatCost writes an amount with its currency sign.
func FormatCost(v float64, currency string) string {
	sign := "¥"
	if currency == "USD" {
		sign = "$"
	}
	digits := 2
	if v < 1 {
		// Small amounts keep two significant digits.
		digits = min(max(2, 1-int(math.Floor(math.Log10(v)))), 6)
	}
	return fmt.Sprintf("%s%.*f", sign, digits, v)
}

// Since returns what t added after it was before, such as the usage of
// one run of a translation that went on from an earlier one. Its cost is
// left out; price it again.
func (t Totals) Since(before Totals) Totals {
	return Totals{
		Requests:     max(t.Requests-before.Requests, 0),
		Unreported:   max(t.Unreported-before.Unreported, 0),
		InputTokens:  max(t.InputTokens-before.InputTokens, 0),
		CachedTokens: max(t.CachedTokens-before.CachedTokens, 0),
		OutputTokens: max(t.OutputTokens-before.OutputTokens, 0),
		ReportedCost: max(t.ReportedCost-before.ReportedCost, 0),
	}
}
