package arxiv

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestParseID(t *testing.T) {
	cases := map[string][2]string{
		"2401.01234":                             {"2401.01234", ""},
		"2401.01234v3":                           {"2401.01234", "v3"},
		"arXiv:2401.01234":                       {"2401.01234", ""},
		"https://arxiv.org/abs/2401.01234v2":     {"2401.01234", "v2"},
		"https://arxiv.org/pdf/2401.01234":       {"2401.01234", ""},
		"hep-th/9901001":                         {"hep-th/9901001", ""},
		"http://arxiv.org/abs/math.GT/0309136v1": {"math.GT/0309136", "v1"},
	}
	for in, want := range cases {
		id, v, ok := ParseID(in)
		if !ok || id != want[0] || v != want[1] {
			t.Errorf("ParseID(%q) = %q %q %v, want %v", in, id, v, ok, want)
		}
	}
	for _, in := range []string{"attention 2024", "transformer", "1234"} {
		if _, _, ok := ParseID(in); ok {
			t.Errorf("ParseID(%q) should not match", in)
		}
	}
}

func TestBuildSearchQuery(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{
			in:   "attention",
			want: "all:attention",
		},
		{
			in:   "attention is all you need",
			want: `all:"attention is all you need" OR (all:attention AND all:all AND all:you AND all:need)`,
		},
		{
			in:   "Deep Residual Learning for Image Recognition",
			want: `all:"Deep Residual Learning for Image Recognition" OR (all:Deep AND all:Residual AND all:Learning AND all:Image AND all:Recognition)`,
		},
		{
			in:   "LoRA: Low-Rank Adaptation of Large Language Models",
			want: `all:"LoRA: Low-Rank Adaptation of Large Language Models" OR (all:LoRA AND all:Low-Rank AND all:Adaptation AND all:Large AND all:Language AND all:Models)`,
		},
		{
			in:   "Do You Even Need Attention?",
			want: `all:"Do You Even Need Attention?" OR (all:Do AND all:You AND all:Even AND all:Need AND all:Attention)`,
		},
		{
			in:   "transformer quantization",
			want: `all:"transformer quantization" OR (all:transformer AND all:quantization)`,
		},
		{
			in:   "the transformer",
			want: `all:"the transformer" OR all:transformer`,
		},
		{
			in:   "to be or not to be",
			want: `all:"to be or not to be"`,
		},
		{
			in:   "is",
			want: "all:is",
		},
		{
			in:   `ti:transformer AND cat:cs.CL`,
			want: `ti:transformer AND cat:cs.CL`,
		},
		{
			in:   `au:"Geoffrey Hinton"`,
			want: `au:"Geoffrey Hinton"`,
		},
		{
			in:   `"attention is all you need"`,
			want: `all:"attention is all you need"`,
		},
		{
			in:   `"large language model" quantization`,
			want: `all:"large language model" AND all:quantization`,
		},
		{
			in:   `transformer AND diffusion`,
			want: `all:transformer AND all:diffusion`,
		},
		{
			in:   `bert OR roberta`,
			want: `all:bert OR all:roberta`,
		},
		{
			in:   `AND transformer OR`,
			want: `all:transformer`,
		},
		{
			in:   `"unclosed attention is needed`,
			want: `all:"unclosed attention is needed" OR (all:unclosed AND all:attention AND all:needed)`,
		},
		{
			in:   `GPT-4V(ision)`,
			want: `all:"GPT-4V(ision)"`,
		},
		{
			in:   `Attention Is All You Need (to Avoid Spurious Oscillations)`,
			want: `all:"Attention Is All You Need (to Avoid Spurious Oscillations)" OR (all:Attention AND all:All AND all:You AND all:Need AND all:Avoid AND all:Spurious AND all:Oscillations)`,
		},
	}
	for _, tc := range cases {
		if got := buildSearchQuery(tc.in); got != tc.want {
			t.Errorf("buildSearchQuery(%q)\n got: %s\nwant: %s", tc.in, got, tc.want)
		}
	}
}

func TestSearchPromotesExactTitleOnFirstRelevancePage(t *testing.T) {
	const feedXML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>3</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2501.05730v1</id>
    <title>Element-wise Attention Is All You Need</title>
    <summary>summary 1</summary>
    <published>2025-01-10T00:00:00Z</published>
    <updated>2025-01-10T00:00:00Z</updated>
    <author><name>Alice</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All You Need</title>
    <summary>summary 2</summary>
    <published>2017-06-12T00:00:00Z</published>
    <updated>2023-08-02T00:00:00Z</updated>
    <author><name>Ashish Vaswani</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2104.04692v3</id>
    <title>Not All Attention Is All You Need</title>
    <summary>summary 3</summary>
    <published>2021-04-10T00:00:00Z</published>
    <updated>2021-04-10T00:00:00Z</updated>
    <author><name>Bob</name></author>
  </entry>
</feed>`

	var lastQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastQuery = r.URL.Query().Get("search_query")
		w.Header().Set("Content-Type", "application/atom+xml")
		_, _ = w.Write([]byte(feedXML))
	}))
	defer srv.Close()
	defer SetEndpointsForTest(srv.URL)()

	res, err := Search(context.Background(), "attention is all you need", 0, 10, SortRelevance)
	if err != nil {
		t.Fatalf("Search relevance: %v", err)
	}
	wantQuery := `all:"attention is all you need" OR (all:attention AND all:all AND all:you AND all:need)`
	if lastQuery != wantQuery {
		t.Fatalf("search_query = %q, want %q", lastQuery, wantQuery)
	}
	if len(res.Papers) != 3 || res.Papers[0].ID != "1706.03762" || res.Papers[1].ID != "2501.05730" || res.Papers[2].ID != "2104.04692" {
		t.Fatalf("unexpected relevance order: %+v", res.Papers)
	}

	// Non-relevance sorts and subsequent pages must preserve arXiv's order.
	res, err = Search(context.Background(), "attention is all you need", 0, 10, SortSubmitted)
	if err != nil {
		t.Fatalf("Search submittedDate: %v", err)
	}
	if len(res.Papers) != 3 || res.Papers[0].ID != "2501.05730" {
		t.Fatalf("submittedDate sort should not reorder: got first=%q", res.Papers[0].ID)
	}

	res, err = Search(context.Background(), "attention is all you need", 10, 10, SortRelevance)
	if err != nil {
		t.Fatalf("Search page 2: %v", err)
	}
	if len(res.Papers) != 3 || res.Papers[0].ID != "2501.05730" {
		t.Fatalf("subsequent pages should not reorder: got first=%q", res.Papers[0].ID)
	}
}
