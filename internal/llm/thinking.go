package llm

import (
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// ThinkingModes are the ways to call a model: as the service sets it, or
// with one of the request fields that turn reasoning off; "auto" picks one
// from the rules below.
var ThinkingModes = []string{"auto", "service-default", "enable-thinking-false", "thinking-disabled", "reasoning-none"}

type thinkingRule struct {
	hosts  []string
	path   string
	models []string
	mode   string
}

// thinkingRules are services and models known to accept a field that turns
// reasoning off, which makes translation much faster and cheaper.
var thinkingRules = []thinkingRule{
	{[]string{"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com"}, "compatible-mode/v1", []string{
		"qwen3.5-plus", "qwen3.5-plus-2026-02-15", "qwen3.5-flash", "qwen3.5-flash-2026-02-23", "qwen3.5-397b-a17b",
		"qwen3.5-122b-a10b", "qwen3.5-27b", "qwen3.5-35b-a3b", "qwen3.6-plus", "qwen3.6-plus-2026-04-02", "qwen3.6-flash",
		"qwen3.6-flash-2026-04-16", "qwen3.7-max", "qwen3.7-max-2026-05-20", "qwen3.7-max-2026-06-08", "qwen3.7-plus",
		"qwen3.7-plus-2026-05-26", "qwen3.7-flash", "qwen3.7-flash-2026-07-15", "qwen3.8-max", "qwen3.8-max-0902",
		"qwen3.8-flash", "qwen3.8-27b",
	}, "enable-thinking-false"},
	{[]string{"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com"}, "compatible-mode/v1", []string{
		"qwen3.7-max-preview", "qwen3.7-max-2026-05-17", "qwen3.8-2.4t-a95b", "glm-5.3", "kimi-k3", "MiniMax-M2.5",
	}, "service-default"},
	{[]string{"api.deepseek.com"}, "v1", []string{"deepseek-v4-pro", "deepseek-v4-flash", "deepseek-flash"}, "thinking-disabled"},
	{[]string{"api.deepseek.com"}, "", []string{"deepseek-v4-pro", "deepseek-v4-flash", "deepseek-flash"}, "thinking-disabled"},
	{[]string{"api.moonshot.cn", "api.moonshot.ai"}, "v1", []string{"kimi-k2.5", "kimi-k2.6"}, "thinking-disabled"},
	{[]string{"api.moonshot.cn", "api.moonshot.ai"}, "v1", []string{"kimi-k3", "kimi-k2.7-code", "kimi-k2.7-code-highspeed"}, "service-default"},
	{[]string{"api.siliconflow.cn", "api.siliconflow.com"}, "v1", []string{"Pro/deepseek-ai/DeepSeek-V3.2"}, "enable-thinking-false"},
	{[]string{"api.z.ai"}, "api/paas/v4", []string{"glm-5.2"}, "thinking-disabled"},
	{[]string{"api.z.ai"}, "api/paas/v4", []string{"glm-5.3", "glm-5.3-flash"}, "service-default"},
	{[]string{"ark.cn-beijing.volces.com"}, "api/v3", []string{"doubao-seed-2-1-pro-260915"}, "thinking-disabled"},
	{[]string{"generativelanguage.googleapis.com"}, "v1beta/openai", []string{"gemini-2.5-flash", "gemini-2.5-flash-lite"}, "reasoning-none"},
	{[]string{"generativelanguage.googleapis.com"}, "v1beta/openai", []string{"gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3-flash-preview", "gemini-3.1-pro-preview"}, "service-default"},
	{[]string{"api.openai.com"}, "v1", []string{"gpt-6-sol", "gpt-5.1", "gpt-5.1-2025-11-13"}, "reasoning-none"},
}

// modelRules turn reasoning off by model name, for services the host
// rules do not know, such as gateways that serve these models under their
// own address. A service that rejects the field is asked again without it.
var modelRules = []struct {
	prefixes []string
	mode     string
}{
	{[]string{"deepseek-v4", "deepseek-v3.2", "deepseek-v3.1", "deepseek-flash"}, "thinking-disabled"},
	{[]string{"qwen3", "qwen-plus", "qwen-flash", "qwen-turbo"}, "enable-thinking-false"},
	{[]string{"glm-4.5", "glm-4.6", "glm-5"}, "thinking-disabled"},
	{[]string{"kimi-k2.5", "kimi-k2.6"}, "thinking-disabled"},
	{[]string{"doubao-seed"}, "thinking-disabled"},
	{[]string{"gemini-2.5-flash"}, "reasoning-none"},
}

// ResolveThinking returns the thinking mode for a model at baseURL: the
// rules of known services first, then those of known models.
func ResolveThinking(choice, baseURL, model string) string {
	if choice != "" && choice != "auto" {
		return choice
	}
	model = strings.TrimSpace(model)
	if u, err := url.Parse(baseURL); err == nil && u.Scheme == "https" && u.User == nil && u.RawQuery == "" && u.Port() == "" {
		path := strings.Trim(u.Path, "/")
		host := strings.ToLower(u.Hostname())
		for _, r := range thinkingRules {
			if slices.Contains(r.hosts, host) && r.path == path && slices.Contains(r.models, model) {
				return r.mode
			}
		}
	}
	// A gateway may prefix the model with its provider: "vendor/deepseek-v4".
	name := strings.ToLower(model[strings.LastIndex(model, "/")+1:])
	for _, r := range thinkingRules {
		if r.mode == "service-default" && slices.ContainsFunc(r.models, func(m string) bool { return strings.EqualFold(m, name) }) {
			return "service-default" // known to keep reasoning on
		}
	}
	for _, r := range modelRules {
		for _, p := range r.prefixes {
			if strings.HasPrefix(name, p) {
				return r.mode
			}
		}
	}
	return "service-default"
}

// ThinkingExtra returns the request fields of a thinking mode, for
// Request.Extra.
func ThinkingExtra(mode string) map[string]any {
	switch mode {
	case "enable-thinking-false":
		return map[string]any{"enable_thinking": false}
	case "thinking-disabled":
		return map[string]any{"thinking": map[string]any{"type": "disabled"}}
	case "reasoning-none":
		return map[string]any{"reasoning_effort": "none"}
	}
	return nil
}

var unknownFieldRE = regexp.MustCompile(`(?i)unrecognized|unknown|not supported|unsupported|extra (fields|inputs)`)

// RejectsExtra reports whether err is a service refusing the fields of
// extra (HTTP 400 naming one of them, or unknown fields in general), so
// the same request can go again without them.
func RejectsExtra(err error, extra map[string]any) bool {
	var apiErr *APIError
	if len(extra) == 0 || !errors.As(err, &apiErr) || (apiErr.Status != 400 && apiErr.Status != 422) {
		return false
	}
	if unknownFieldRE.MatchString(apiErr.Body) {
		return true
	}
	for k := range extra {
		if strings.Contains(apiErr.Body, k) {
			return true
		}
	}
	return false
}
