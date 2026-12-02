package main

import "testing"

func TestLeavesApp(t *testing.T) {
	const dev = "http://localhost:5173"
	for _, c := range []struct {
		target, own string
		want        bool
	}{
		// The built app: its pages are on mygo://, every web page is outside.
		{"https://example.com/", "", true},
		{"http://arxiv.org/abs/2401.00001", "", true},
		{"HTTPS://Example.com/a", "", true},
		{"mygo://localhost/", "", false},
		{"mygo://localhost/#page=3", "", false},
		{"paper://localhost/x/paper.pdf", "", false},
		{"about:blank", "", false},
		{"blob:mygo://localhost/1234", "", false},
		{"mailto:a@example.com", "", false},
		{"not a url\x7f", "", false},
		// Development: the dev server's pages are the app's.
		{"http://localhost:5173/", dev, false},
		{"http://LOCALHOST:5173/?x#y", dev, false},
		{"http://localhost:5174/", dev, true},
		{"https://localhost:5173/", dev, true},
		{"http://127.0.0.1:5173/", dev, true},
		{"https://example.com/", dev, true},
	} {
		if got := leavesApp(c.target, c.own); got != c.want {
			t.Errorf("leavesApp(%q, %q) = %v, want %v", c.target, c.own, got, c.want)
		}
	}
}

func TestAllowedInternalURL(t *testing.T) {
	for _, raw := range []string{"mygo://localhost/", "paper://localhost/a", "font://localhost/a", "blob:mygo://localhost/a", "about:blank"} {
		if !allowedInternalURL(raw, "") {
			t.Errorf("allowedInternalURL(%q) = false", raw)
		}
	}
	for _, raw := range []string{"file:///tmp/a", "data:text/html,x", "javascript:alert(1)", "mailto:a@example.com", "ftp://example.com/a"} {
		if allowedInternalURL(raw, "") {
			t.Errorf("allowedInternalURL(%q) = true", raw)
		}
	}
	for _, raw := range []string{"http://evil.example/", "https://evil.example/"} {
		if allowedInternalURL(raw, "") {
			t.Errorf("allowedInternalURL(%q, empty own) = true", raw)
		}
	}
}
