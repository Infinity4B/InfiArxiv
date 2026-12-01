package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDebugRequestAllowed(t *testing.T) {
	for _, tt := range []struct {
		name, host, origin, fetch string
		want                      bool
	}{
		{"loopback", "127.0.0.1:18790", "", "", true},
		{"non-loopback host", "evil.example:18790", "", "", false},
		{"cross-origin", "127.0.0.1:18790", "https://evil.example", "", false},
		{"cross-site", "127.0.0.1:18790", "", "cross-site", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18790/eval", nil)
			r.Host = tt.host
			r.Header.Set("Origin", tt.origin)
			r.Header.Set("Sec-Fetch-Site", tt.fetch)
			if got := debugRequestAllowed(r); got != tt.want {
				t.Fatalf("debugRequestAllowed() = %v, want %v", got, tt.want)
			}
		})
	}
}
