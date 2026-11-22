package llm

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
)

func serveSSE(t *testing.T, events ...string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, e := range events {
			fmt.Fprintf(w, "data: %s\n\n", e)
		}
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestOpenAIUsage(t *testing.T) {
	base := serveSSE(t,
		`{"choices":[{"delta":{"content":"hi"}}],"usage":null}`,
		`{"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":300,"prompt_tokens_details":{"cached_tokens":1000},"cost":0.0042}}`,
		`[DONE]`,
	)
	_, u, err := Endpoint{Format: FormatOpenAI, BaseURL: base}.Stream(context.Background(), Request{Model: "m"}, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if u.InputTokens != 1200 || u.OutputTokens != 300 || u.CachedTokens != 1000 || u.Cost != 0.0042 {
		t.Fatalf("usage = %+v", u)
	}
}

func TestDeepSeekCacheHits(t *testing.T) {
	base := serveSSE(t,
		`{"choices":[{"delta":{"content":"hi"}}]}`,
		`{"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":20,"prompt_cache_hit_tokens":384}}`,
		`[DONE]`,
	)
	_, u, err := Endpoint{Format: FormatOpenAI, BaseURL: base}.Stream(context.Background(), Request{Model: "m"}, func(string) error { return nil })
	if err != nil || u.CachedTokens != 384 {
		t.Fatalf("usage = %+v, %v", u, err)
	}
}

func TestAnthropicUsage(t *testing.T) {
	base := serveSSE(t,
		`{"type":"message_start","message":{"usage":{"input_tokens":200,"cache_read_input_tokens":800,"cache_creation_input_tokens":0,"output_tokens":1}}}`,
		`{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}`,
		`{"type":"message_stop"}`,
	)
	_, u, err := Endpoint{Format: FormatAnthropic, BaseURL: base}.Stream(context.Background(), Request{Model: "m"}, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if u.InputTokens != 1000 || u.CachedTokens != 800 || u.OutputTokens != 42 {
		t.Fatalf("usage = %+v", u)
	}
}

func TestPriced(t *testing.T) {
	var tot Totals
	tot.Add(Usage{InputTokens: 1_000_000, CachedTokens: 400_000, OutputTokens: 500_000})
	tot.Add(Usage{}) // a service that reports nothing
	if tot.Requests != 2 || tot.Unreported != 1 {
		t.Fatalf("totals = %+v", tot)
	}
	// 0.6M fresh × 2 + 0.4M cached × 0.5 + 0.5M out × 8 = 1.2 + 0.2 + 4
	got := tot.Priced(Price{Input: 2, CachedInput: 0.5, Output: 8, Currency: "CNY"})
	if math.Abs(got.Cost-5.4) > 1e-9 || got.Currency != "CNY" {
		t.Fatalf("cost = %v %s", got.Cost, got.Currency)
	}
	// Without a cache price, cached tokens cost as much as the others.
	if got := tot.Priced(Price{Input: 2, Output: 8}); math.Abs(got.Cost-6) > 1e-9 {
		t.Fatalf("cost = %v", got.Cost)
	}
	if got := tot.Priced(Price{}); got.Cost != 0 {
		t.Fatalf("unpriced cost = %v", got.Cost)
	}
	tot.ReportedCost = 0.25
	if got := tot.Priced(Price{Input: 2, Output: 8}); got.Cost != 0.25 || got.Currency != "USD" {
		t.Fatalf("reported cost = %v %s", got.Cost, got.Currency)
	}
}

func TestFormatCost(t *testing.T) {
	for v, want := range map[float64]string{12.345: "¥12.35", 0.42: "¥0.42", 0.0042: "¥0.0042", 0.000123: "¥0.00012"} {
		if got := FormatCost(v, "CNY"); got != want {
			t.Errorf("FormatCost(%v) = %s, want %s", v, got, want)
		}
	}
}

func TestSince(t *testing.T) {
	before := Totals{Requests: 2, InputTokens: 100, OutputTokens: 50, Cost: 1, Currency: "CNY"}
	after := Totals{Requests: 5, Unreported: 1, InputTokens: 400, CachedTokens: 30, OutputTokens: 200, ReportedCost: 0.5, Cost: 3}
	got := after.Since(before)
	want := Totals{Requests: 3, Unreported: 1, InputTokens: 300, CachedTokens: 30, OutputTokens: 150, ReportedCost: 0.5}
	if got != want {
		t.Fatalf("Since = %+v, want %+v", got, want)
	}
}
