package llm

import "testing"

func TestResolveThinking(t *testing.T) {
	cases := []struct{ choice, base, model, want string }{
		{"auto", "http://127.0.0.1:3425/v1", "workbuddy/deepseek-v4.1-flash", "thinking-disabled"},
		{"auto", "https://api.deepseek.com", "deepseek-v4-flash", "thinking-disabled"},
		{"auto", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.5-plus", "enable-thinking-false"},
		{"auto", "https://gateway.example.com/v1", "glm-5.3", "service-default"},
		{"auto", "https://api.openai.com/v1", "gpt-4.1-mini", "service-default"},
		{"service-default", "http://127.0.0.1:3425/v1", "deepseek-v4.1-flash", "service-default"},
	}
	for _, c := range cases {
		if got := ResolveThinking(c.choice, c.base, c.model); got != c.want {
			t.Errorf("ResolveThinking(%q, %q, %q) = %q, want %q", c.choice, c.base, c.model, got, c.want)
		}
	}
}
