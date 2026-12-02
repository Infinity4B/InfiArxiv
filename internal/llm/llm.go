// Package llm talks to chat models over the two wire formats the app
// supports: OpenAI chat completions and Anthropic messages.
package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// Format is the wire format of a provider's API.
type Format string

const (
	FormatOpenAI    Format = "openai"
	FormatAnthropic Format = "anthropic"
)

// Endpoint is where and how to reach a model service.
type Endpoint struct {
	Format  Format
	BaseURL string
	APIKey  string
}

// Message is one turn of a conversation.
type Message struct {
	Role    string `json:"role"` // "user" or "assistant"
	Content string `json:"content"`
}

// Request is a provider-neutral chat request.
type Request struct {
	Model       string
	System      string
	Messages    []Message
	MaxTokens   int
	Temperature *float64
	// Extra fields of OpenAI-format request bodies, such as the switches
	// that turn a model's reasoning off. Anthropic requests ignore them.
	Extra map[string]any
	// OnActivity, if set, is called on every event of the stream, the
	// model's reasoning included, to tell a slow answer from a stalled one.
	OnActivity func()
	// OnReasoning, if set, is called with each piece of the reasoning a
	// model streams before (or instead of) its answer, where the service
	// shows it. It is not part of the answer returned.
	OnReasoning func(string)
}

// reasoningDelta is the reasoning text of an OpenAI-format delta or
// message: reasoning_content, which most services use, or else reasoning,
// which OpenRouter and others use. A service sending both sends the same
// text twice, so only one is taken.
func reasoningDelta(reasoningContent, reasoning string) string {
	if reasoningContent != "" {
		return reasoningContent
	}
	return reasoning
}

// Usage reports token counts when the service returns them, and how the
// answer ended.
type Usage struct {
	// InputTokens counts the whole prompt, CachedTokens the part of it the
	// service read from its prompt cache, which most bill for less.
	InputTokens  int `json:"inputTokens"`
	CachedTokens int `json:"cachedTokens,omitempty"`
	OutputTokens int `json:"outputTokens"`
	// Cost is what the service says the request cost, in US dollars, where
	// it says so (OpenRouter does).
	Cost float64 `json:"cost,omitempty"`
	// Truncated is set when the answer stopped at MaxTokens.
	Truncated bool `json:"truncated,omitempty"`
	// ReasoningChars counts the reasoning a model streamed before (or
	// instead of) its answer, where the service shows it.
	ReasoningChars int `json:"reasoningChars,omitempty"`
}

var httpClient = &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
	if len(via) == 0 {
		return nil
	}
	prev := via[len(via)-1].URL
	if !strings.EqualFold(prev.Host, req.URL.Host) || (prev.Scheme == "https" && req.URL.Scheme != "https") {
		return http.ErrUseLastResponse
	}
	if err := ValidateBaseURL(req.URL.Scheme + "://" + req.URL.Host); err != nil {
		return err
	}
	return nil
}}

// ValidateBaseURL rejects URLs that would leak credentials or send keys over
// plain HTTP to a remote host. Plain HTTP is allowed for loopback services
// such as Ollama.
func ValidateBaseURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return errors.New("请输入有效的 API 地址")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("API 地址不能包含凭据、查询参数或片段")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return errors.New("请输入有效的 API 地址")
	}
	local := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return errors.New("远程 API 地址必须使用 HTTPS，本地服务可以使用 HTTP")
	}
	return nil
}

func trimBase(base string) string { return strings.TrimRight(strings.TrimSpace(base), "/") }

// AnthropicURL returns base + path, accepting a base with or without /v1.
func AnthropicURL(base, path string) string {
	b := trimBase(base)
	if strings.HasSuffix(b, "/v1") {
		return b + path
	}
	return b + "/v1" + path
}

func (e Endpoint) newRequest(ctx context.Context, method, target string, body any) (*http.Request, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	e.authorize(req)
	return req, nil
}

func (e Endpoint) authorize(req *http.Request) {
	switch e.Format {
	case FormatAnthropic:
		if e.APIKey != "" {
			req.Header.Set("x-api-key", e.APIKey)
		}
		req.Header.Set("anthropic-version", "2023-06-01")
	default:
		if e.APIKey != "" {
			req.Header.Set("Authorization", "Bearer "+e.APIKey)
		}
	}
}

// APIError is a non-2xx answer from a provider.
type APIError struct {
	Status int
	Body   string
}

func (e *APIError) Error() string {
	msg := e.Body
	var parsed struct {
		Error any `json:"error"`
	}
	if json.Unmarshal([]byte(e.Body), &parsed) == nil && parsed.Error != nil {
		switch v := parsed.Error.(type) {
		case string:
			msg = v
		case map[string]any:
			if m, ok := v["message"].(string); ok {
				msg = m
			}
		}
	}
	if len(msg) > 500 {
		r := []rune(msg)
		msg = string(r[:min(500, len(r))]) + "…"
	}
	return fmt.Sprintf("模型服务返回 HTTP %d：%s", e.Status, strings.TrimSpace(msg))
}

func checkResponse(resp *http.Response) error {
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	return &APIError{Status: resp.StatusCode, Body: string(body)}
}

// Stream sends req and calls onDelta with each piece of text as it arrives.
// It returns the whole answer.
func (e Endpoint) Stream(ctx context.Context, req Request, onDelta func(string) error) (string, Usage, error) {
	if req.MaxTokens <= 0 {
		req.MaxTokens = 4096
	}
	if e.Format == FormatAnthropic {
		return e.streamAnthropic(ctx, req, onDelta)
	}
	return e.streamOpenAI(ctx, req, onDelta)
}

// Complete sends req and waits for the whole answer.
func (e Endpoint) Complete(ctx context.Context, req Request) (string, error) {
	text, _, err := e.Stream(ctx, req, func(string) error { return nil })
	return text, err
}

func (e Endpoint) streamOpenAI(ctx context.Context, r Request, onDelta func(string) error) (string, Usage, error) {
	msgs := make([]map[string]string, 0, len(r.Messages)+1)
	if r.System != "" {
		msgs = append(msgs, map[string]string{"role": "system", "content": r.System})
	}
	for _, m := range r.Messages {
		msgs = append(msgs, map[string]string{"role": m.Role, "content": m.Content})
	}
	body := map[string]any{
		"model":          r.Model,
		"messages":       msgs,
		"stream":         true,
		"max_tokens":     r.MaxTokens,
		"stream_options": map[string]any{"include_usage": true},
	}
	if r.Temperature != nil {
		body["temperature"] = *r.Temperature
	}
	if openRouter(e.BaseURL) {
		body["usage"] = map[string]any{"include": true} // report the cost
	}
	for k, v := range r.Extra {
		if _, taken := body[k]; !taken {
			body[k] = v
		}
	}
	hreq, err := e.newRequest(ctx, http.MethodPost, trimBase(e.BaseURL)+"/chat/completions", body)
	if err != nil {
		return "", Usage{}, err
	}
	resp, err := httpClient.Do(hreq)
	if err != nil {
		return "", Usage{}, fmt.Errorf("无法连接模型服务：%w", err)
	}
	defer resp.Body.Close()
	if err := checkResponse(resp); err != nil {
		return "", Usage{}, err
	}
	var out strings.Builder
	var usage Usage
	// Some services ignore stream:true and answer with one JSON document.
	if strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		var full struct {
			Choices []struct {
				Message struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
				} `json:"message"`
				FinishReason string `json:"finish_reason"`
			} `json:"choices"`
			Usage *openAIUsage `json:"usage"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&full); err != nil {
			return "", usage, fmt.Errorf("模型响应无法解析：%w", err)
		}
		if len(full.Choices) > 0 {
			msg := full.Choices[0].Message
			if think := reasoningDelta(msg.ReasoningContent, msg.Reasoning); think != "" && r.OnReasoning != nil {
				r.OnReasoning(think)
			}
			text := full.Choices[0].Message.Content
			out.WriteString(text)
			if err := onDelta(text); err != nil {
				return out.String(), usage, err
			}
		}
		full.Usage.into(&usage)
		if len(full.Choices) > 0 {
			usage.Truncated = full.Choices[0].FinishReason == "length"
			usage.ReasoningChars = len([]rune(reasoningDelta(full.Choices[0].Message.ReasoningContent, full.Choices[0].Message.Reasoning)))
		}
		return out.String(), usage, nil
	}
	err = ReadSSE(resp.Body, func(_ string, data string) error {
		if r.OnActivity != nil {
			r.OnActivity()
		}
		if data == "[DONE]" {
			return ErrStop
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
			Usage *openAIUsage `json:"usage"`
			Error any          `json:"error"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return nil
		}
		if chunk.Error != nil {
			b, _ := json.Marshal(chunk.Error)
			return &APIError{Status: 200, Body: `{"error":` + string(b) + `}`}
		}
		chunk.Usage.into(&usage)
		for _, c := range chunk.Choices {
			usage.ReasoningChars += len([]rune(reasoningDelta(c.Delta.ReasoningContent, c.Delta.Reasoning)))
			if think := reasoningDelta(c.Delta.ReasoningContent, c.Delta.Reasoning); think != "" && r.OnReasoning != nil {
				r.OnReasoning(think)
			}
			if c.FinishReason != nil && *c.FinishReason == "length" {
				usage.Truncated = true
			}
			if c.Delta.Content != "" {
				out.WriteString(c.Delta.Content)
				if err := onDelta(c.Delta.Content); err != nil {
					return err
				}
			}
		}
		return nil
	})
	return out.String(), usage, err
}

func (e Endpoint) streamAnthropic(ctx context.Context, r Request, onDelta func(string) error) (string, Usage, error) {
	msgs := make([]map[string]any, 0, len(r.Messages))
	for _, m := range r.Messages {
		msgs = append(msgs, map[string]any{"role": m.Role, "content": m.Content})
	}
	body := map[string]any{
		"model":      r.Model,
		"max_tokens": r.MaxTokens,
		"messages":   msgs,
		"stream":     true,
	}
	if r.System != "" {
		body["system"] = r.System
	}
	if r.Temperature != nil {
		body["temperature"] = *r.Temperature
	}
	hreq, err := e.newRequest(ctx, http.MethodPost, AnthropicURL(e.BaseURL, "/messages"), body)
	if err != nil {
		return "", Usage{}, err
	}
	resp, err := httpClient.Do(hreq)
	if err != nil {
		return "", Usage{}, fmt.Errorf("无法连接模型服务：%w", err)
	}
	defer resp.Body.Close()
	if err := checkResponse(resp); err != nil {
		return "", Usage{}, err
	}
	var out strings.Builder
	var usage Usage
	err = ReadSSE(resp.Body, func(_, data string) error {
		if r.OnActivity != nil {
			r.OnActivity()
		}
		var ev anthropicEvent
		if err := json.Unmarshal([]byte(data), &ev); err != nil {
			return nil
		}
		switch ev.Type {
		case "message_start":
			ev.Message.Usage.into(&usage)
		case "content_block_delta":
			usage.ReasoningChars += len([]rune(ev.Delta.Thinking))
			if ev.Delta.Thinking != "" && r.OnReasoning != nil {
				r.OnReasoning(ev.Delta.Thinking)
			}
			if ev.Delta.Type == "text_delta" && ev.Delta.Text != "" {
				out.WriteString(ev.Delta.Text)
				if err := onDelta(ev.Delta.Text); err != nil {
					return err
				}
			}
		case "message_delta":
			// Final counts; some services only send them here.
			ev.Usage.into(&usage)
			usage.Truncated = usage.Truncated || ev.Delta.StopReason == "max_tokens"
		case "message_stop":
			return ErrStop
		case "error":
			return &APIError{Status: 200, Body: data}
		}
		return nil
	})
	return out.String(), usage, err
}

type anthropicEvent struct {
	Type  string `json:"type"`
	Delta struct {
		Type       string `json:"type"`
		Text       string `json:"text"`
		Thinking   string `json:"thinking"`
		StopReason string `json:"stop_reason"`
	} `json:"delta"`
	Message struct {
		Usage anthropicUsage `json:"usage"`
	} `json:"message"`
	Usage anthropicUsage `json:"usage"`
}

// anthropicUsage is the usage of a message event. Its input_tokens leave
// out the tokens read from or written to the prompt cache.
type anthropicUsage struct {
	InputTokens  *int `json:"input_tokens"`
	CacheRead    int  `json:"cache_read_input_tokens"`
	CacheWrite   int  `json:"cache_creation_input_tokens"`
	OutputTokens *int `json:"output_tokens"`
}

func (a anthropicUsage) into(u *Usage) {
	// A later event may repeat the input count as 0; keep the real one.
	if a.InputTokens != nil && (*a.InputTokens > 0 || u.InputTokens == 0) {
		u.InputTokens = *a.InputTokens + a.CacheRead + a.CacheWrite
		if a.CacheRead > 0 {
			u.CachedTokens = a.CacheRead
		}
	}
	if a.OutputTokens != nil {
		u.OutputTokens = *a.OutputTokens
	}
}

// openAIUsage is the usage of an OpenAI-format answer, with the cache
// counts of the services that report them their own way.
type openAIUsage struct {
	PromptTokens        int `json:"prompt_tokens"`
	CompletionTokens    int `json:"completion_tokens"`
	PromptTokensDetails *struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	CacheHitTokens int      `json:"prompt_cache_hit_tokens"` // DeepSeek
	CachedTokens   int      `json:"cached_tokens"`           // Moonshot
	Cost           *float64 `json:"cost"`                    // OpenRouter
}

func (o *openAIUsage) into(u *Usage) {
	if o == nil {
		return
	}
	u.InputTokens, u.OutputTokens = o.PromptTokens, o.CompletionTokens
	u.CachedTokens = max(o.CacheHitTokens, o.CachedTokens)
	if o.PromptTokensDetails != nil {
		u.CachedTokens = max(u.CachedTokens, o.PromptTokensDetails.CachedTokens)
	}
	u.CachedTokens = min(u.CachedTokens, u.InputTokens)
	if o.Cost != nil {
		u.Cost = *o.Cost
	}
}

func openRouter(base string) bool {
	u, err := url.Parse(strings.TrimSpace(base))
	return err == nil && strings.EqualFold(u.Hostname(), "openrouter.ai")
}

// ErrStop ends ReadSSE without an error.
var ErrStop = errors.New("stop")

// ReadSSE calls fn with the event name and data of each server-sent event.
func ReadSSE(r io.Reader, fn func(event, data string) error) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 8<<20)
	var event string
	var data []string
	flush := func() error {
		if len(data) == 0 {
			event = ""
			return nil
		}
		err := fn(event, strings.Join(data, "\n"))
		event, data = "", nil
		return err
	}
	for sc.Scan() {
		line := sc.Text()
		switch {
		case line == "":
			if err := flush(); err != nil {
				if errors.Is(err, ErrStop) {
					return nil
				}
				return err
			}
		case strings.HasPrefix(line, ":"):
			if err := fn("", ""); err != nil {
				if errors.Is(err, ErrStop) {
					return nil
				}
				return err
			}
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(line[len("event:"):])
		case strings.HasPrefix(line, "data:"):
			data = append(data, strings.TrimPrefix(line[len("data:"):], " "))
		}
	}
	if err := flush(); err != nil && !errors.Is(err, ErrStop) {
		return err
	}
	return sc.Err()
}

// ListModels returns the model IDs the service offers.
func (e Endpoint) ListModels(ctx context.Context) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	target := trimBase(e.BaseURL) + "/models"
	if e.Format == FormatAnthropic {
		target = AnthropicURL(e.BaseURL, "/models?limit=1000")
	}
	req, err := e.newRequest(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("无法连接模型服务：%w", err)
	}
	defer resp.Body.Close()
	if err := checkResponse(resp); err != nil {
		return nil, err
	}
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&parsed); err != nil {
		return nil, errors.New("服务未返回兼容的模型列表，请手动输入模型名称")
	}
	seen := map[string]bool{}
	ids := []string{}
	for _, d := range parsed.Data {
		if d.ID != "" && !seen[d.ID] {
			seen[d.ID] = true
			ids = append(ids, d.ID)
		}
	}
	sort.Strings(ids)
	return ids, nil
}

// Ping sends a tiny request to check the endpoint, key and model.
func (e Endpoint) Ping(ctx context.Context, model string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	return e.Complete(ctx, Request{
		Model:     model,
		Messages:  []Message{{Role: "user", Content: "Reply with the single word: OK"}},
		MaxTokens: 16,
	})
}
