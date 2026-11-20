package main

import (
	"net/url"
	"testing"

	"infiarxiv/internal/llm"
)

// The presets fill in a new service, and their model is what translation
// and questions start with once the service passes its test.
func TestPresets(t *testing.T) {
	names := map[string]bool{}
	for _, p := range (SettingsService{}).Presets() {
		if p.Name == "" || names[p.Name] {
			t.Errorf("preset name %q is empty or repeated", p.Name)
		}
		names[p.Name] = true
		if p.Format != llm.FormatOpenAI && p.Format != llm.FormatAnthropic {
			t.Errorf("%s: format %q", p.Name, p.Format)
		}
		u, err := url.Parse(p.BaseURL)
		if err != nil || u.Host == "" {
			t.Errorf("%s: base URL %q", p.Name, p.BaseURL)
			continue
		}
		local := u.Hostname() == "localhost"
		if !local && u.Scheme != "https" {
			t.Errorf("%s: base URL %q is not https", p.Name, p.BaseURL)
		}
		// A local service runs the models its user pulled; every other
		// preset recommends one.
		if (p.Model == "") != local {
			t.Errorf("%s: model %q", p.Name, p.Model)
		}
		// Translating with the recommended model, "auto" knows how to turn
		// its reasoning off, for speed. (A gateway's models, and Anthropic's
		// format, have no such rules.)
		if p.Format == llm.FormatOpenAI && p.Model != "" && p.Name != "OpenRouter" {
			if mode := llm.ResolveThinking("auto", p.BaseURL, p.Model); mode == "service-default" {
				t.Errorf("%s: %s keeps its reasoning on when translating", p.Name, p.Model)
			}
		}
	}
}
