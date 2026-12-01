package main

import (
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"strings"

	"github.com/egoist/mygo"
)

// startDebugServer lets development tools drive the window: POST /eval runs
// JavaScript in the page, GET /shot returns a PNG of it. It only runs when
// INFIARXIV_DEBUG_ADDR names a loopback address, e.g. 127.0.0.1:18790.
func startDebugServer(win *mygo.Window) {
	if !mygo.IsDev() {
		return
	}
	addr := os.Getenv("INFIARXIV_DEBUG_ADDR")
	if addr == "" {
		return
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || (host != "127.0.0.1" && host != "localhost") {
		log.Printf("debug: refusing non-loopback address %q", addr)
		return
	}
	mux := http.NewServeMux()
	guard := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			host, _, _ := net.SplitHostPort(r.Host)
			if host == "" {
				host = r.Host
			}
			if host != "127.0.0.1" && host != "localhost" && host != "[::1]" && host != "::1" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			if origin := r.Header.Get("Origin"); origin != "" {
				u, err := neturl.Parse(origin)
				if err != nil || (u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" && u.Hostname() != "::1") {
					http.Error(w, "forbidden", http.StatusForbidden)
					return
				}
			}
			if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	mux.HandleFunc("POST /eval", func(w http.ResponseWriter, r *http.Request) {
		code, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		v, err := win.Page().EvalContext(r.Context(), string(code))
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(v)
	})
	mux.HandleFunc("POST /focus", func(w http.ResponseWriter, r *http.Request) {
		if win.IsMinimized() {
			win.Restore()
		}
		win.Show()
		win.Focus()
		mygo.App.Focus()
		_ = json.NewEncoder(w).Encode(map[string]bool{"visible": win.IsVisible(), "minimized": win.IsMinimized()})
	})
	mux.HandleFunc("POST /size", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Width  int `json:"width"`
			Height int `json:"height"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil || req.Width <= 0 || req.Height <= 0 {
			http.Error(w, "invalid width/height", http.StatusBadRequest)
			return
		}
		win.SetSize(req.Width, req.Height)
		rw, rh := win.Size()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]int{"width": rw, "height": rh})
	})
	mux.HandleFunc("GET /shot", func(w http.ResponseWriter, r *http.Request) {
		png, err := win.CapturePage()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png)
	})
	go func() {
		log.Printf("debug server on http://%s", addr)
		if err := http.ListenAndServe(addr, guard(mux)); err != nil && !strings.Contains(err.Error(), "closed") {
			log.Printf("debug: %v", err)
		}
	}()
}
