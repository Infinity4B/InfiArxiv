package davsync

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/webdav"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/library"
)

// server is a WebDAV server in memory, which counts the requests it gets
// and can be told to misbehave.
type server struct {
	*httptest.Server
	fs   webdav.FileSystem
	user string
	pass string

	mu sync.Mutex
	// requests counts requests by method, and gets GETs by path.
	requests map[string]int
	gets     map[string]int
	// failPut, when it returns true for a PUT, cuts the upload short.
	failPut func(path string) bool
	// depth makes PROPFIND with Depth: infinity fail ("refuse") or answer
	// with one level only ("shallow").
	depth string
}

const davPrefix = "/dav"

func newServer(t *testing.T) *server {
	t.Helper()
	s := &server{fs: webdav.NewMemFS(), user: "alice", pass: "secret", requests: map[string]int{}, gets: map[string]int{}}
	h := &webdav.Handler{Prefix: davPrefix, FileSystem: s.fs, LockSystem: webdav.NewMemLS()}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != s.user || p != s.pass {
			w.Header().Set("WWW-Authenticate", `Basic realm="dav"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		s.mu.Lock()
		s.requests[r.Method]++
		if r.Method == http.MethodGet {
			s.gets[strings.TrimPrefix(r.URL.Path, davPrefix)]++
		}
		fail := r.Method == http.MethodPut && s.failPut != nil && s.failPut(r.URL.Path)
		depth := s.depth
		s.mu.Unlock()
		if r.Method == "PROPFIND" && r.Header.Get("Depth") == "infinity" {
			switch depth {
			case "refuse":
				http.Error(w, "propfind-finite-depth", http.StatusForbidden)
				return
			case "shallow":
				r.Header.Set("Depth", "1")
			}
		}
		if fail {
			// The connection drops part way through the upload.
			r.Body = &brokenBody{r: r.Body, n: 10}
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(s.Close)
	return s
}

type brokenBody struct {
	r io.ReadCloser
	n int
}

func (b *brokenBody) Read(p []byte) (int, error) {
	if b.n <= 0 {
		return 0, errors.New("connection reset")
	}
	if len(p) > b.n {
		p = p[:b.n]
	}
	n, err := b.r.Read(p)
	b.n -= n
	return n, err
}

func (b *brokenBody) Close() error { return b.r.Close() }

func (s *server) reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = map[string]int{}
	s.gets = map[string]int{}
}

func (s *server) count(method string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.requests[method]
}

// folder is the remote folder, with a name that needs escaping.
const folder = "InfiArxiv/文库 1"

func (s *server) remotePath(rel string) string {
	return "/" + folder + "/" + rel
}

// read returns a file of the remote folder, or "" without one.
func (s *server) read(t *testing.T, rel string) (string, bool) {
	t.Helper()
	f, err := s.fs.OpenFile(context.Background(), s.remotePath(rel), os.O_RDONLY, 0)
	if err != nil {
		return "", false
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(data), true
}

func (s *server) list(t *testing.T, rel string) []string {
	t.Helper()
	f, err := s.fs.OpenFile(context.Background(), s.remotePath(rel), os.O_RDONLY, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	infos, err := f.Readdir(-1)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, i := range infos {
		out = append(out, i.Name())
	}
	return out
}

// device is a computer with its own library and data folder.
type device struct {
	name string
	lib  *library.Library
	m    *Manager
	srv  *server
	data string
}

func newDevice(t *testing.T, srv *server, name string) *device {
	t.Helper()
	lib, err := library.Open(filepath.Join(t.TempDir(), "library"))
	if err != nil {
		t.Fatal(err)
	}
	return deviceWith(t, srv, name, lib)
}

func deviceWith(t *testing.T, srv *server, name string, lib *library.Library) *device {
	data := t.TempDir()
	m := NewManager(filepath.Join(data, "sync"), lib)
	m.Host = name
	return &device{name: name, lib: lib, m: m, srv: srv, data: data}
}

func (d *device) config() Config {
	return Config{URL: d.srv.URL + davPrefix, Folder: folder, Username: d.srv.user, Password: d.srv.pass}
}

func (d *device) sync(t *testing.T) *Result {
	t.Helper()
	res, err := d.m.Run(context.Background(), d.config())
	if err != nil {
		t.Fatalf("%s: sync: %v", d.name, err)
	}
	return res
}

// add puts an arXiv paper in the library with a PDF of content.
func (d *device) add(t *testing.T, id, content string) library.Paper {
	t.Helper()
	src := filepath.Join(t.TempDir(), "paper.pdf")
	if err := os.WriteFile(src, []byte("%PDF-1.7 "+content), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := d.lib.AddArxiv(arxiv.Paper{ID: id, Version: "v1", Title: "Paper " + id, Authors: []string{"A"}}, src)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// translate gives a paper a finished translation with its PDF.
func (d *device) translate(t *testing.T, id, text string) {
	t.Helper()
	at := time.Now().Truncate(time.Millisecond)
	if _, err := d.lib.SetTranslation(id, library.Translation{Language: "zh-Hans", CreatedAt: at, Model: "m"}); err != nil {
		t.Fatal(err)
	}
	d.write(t, id+"/translation.zh-Hans.json", `{"items":{"0":"`+text+`"}}`)
	d.write(t, id+"/translated.zh-Hans.pdf", "%PDF-1.7 "+text)
	if _, err := d.lib.SetPDFs(id, "zh-Hans", at, "translated.zh-Hans.pdf", "", "songti"); err != nil {
		t.Fatal(err)
	}
}

func (d *device) write(t *testing.T, rel, content string) {
	t.Helper()
	id, name, _ := strings.Cut(rel, "/")
	if err := d.lib.Files(id, func(dir string) error {
		return os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600)
	}); err != nil {
		t.Fatal(err)
	}
}

func (d *device) read(t *testing.T, rel string) (string, bool) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(d.lib.Root(), filepath.FromSlash(rel)))
	if errors.Is(err, os.ErrNotExist) {
		return "", false
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(data), true
}

func (d *device) files(t *testing.T, id string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(d.lib.Root(), id))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func (d *device) paper(t *testing.T, id string) (library.Paper, bool) {
	t.Helper()
	p, err := d.lib.Get(id)
	return p, err == nil
}

// setMTime sets a file's modification time.
func (d *device) setMTime(t *testing.T, rel string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(filepath.Join(d.lib.Root(), filepath.FromSlash(rel)), at, at); err != nil {
		t.Fatal(err)
	}
}
