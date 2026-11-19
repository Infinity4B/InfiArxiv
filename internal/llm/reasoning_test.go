package llm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReasoningDelta(t *testing.T) {
	cases := []struct{ content, reasoning, want string }{
		{"", "", ""},
		{"a", "", "a"},
		{"", "b", "b"},
		{"a", "a", "a"}, // sent twice: taken once
	}
	for _, c := range cases {
		if got := reasoningDelta(c.content, c.reasoning); got != c.want {
			t.Errorf("reasoningDelta(%q, %q) = %q, want %q", c.content, c.reasoning, got, c.want)
		}
	}
}

func collect(t *testing.T, format Format, base string) (answer, think string) {
	t.Helper()
	var sb strings.Builder
	req := Request{Model: "m", OnReasoning: func(s string) { sb.WriteString(s) }}
	got, _, err := Endpoint{Format: format, BaseURL: base}.Stream(context.Background(), req, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return got, sb.String()
}

func TestOpenAIReasoningStream(t *testing.T) {
	base := serveSSE(t,
		`{"choices":[{"delta":{"reasoning_content":"think "}}]}`,
		`{"choices":[{"delta":{"reasoning":"more"}}]}`,
		`{"choices":[{"delta":{"content":"hi"}}]}`,
		`[DONE]`,
	)
	answer, think := collect(t, FormatOpenAI, base)
	if answer != "hi" || think != "think more" {
		t.Errorf("answer %q, reasoning %q", answer, think)
	}
}

func TestOpenAIReasoningWholeJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"choices":[{"message":{"content":"hi","reasoning":"why"}}]}`))
	}))
	t.Cleanup(srv.Close)
	answer, think := collect(t, FormatOpenAI, srv.URL)
	if answer != "hi" || think != "why" {
		t.Errorf("answer %q, reasoning %q", answer, think)
	}
}

func TestAnthropicReasoningStream(t *testing.T) {
	base := serveSSE(t,
		`{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hm "}}`,
		`{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"ok"}}`,
		`{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}`,
		`{"type":"message_stop"}`,
	)
	answer, think := collect(t, FormatAnthropic, base)
	if answer != "hi" || think != "hm ok" {
		t.Errorf("answer %q, reasoning %q", answer, think)
	}
}
