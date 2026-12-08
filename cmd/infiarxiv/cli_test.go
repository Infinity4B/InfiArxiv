package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/assistant"
	"infiarxiv/internal/control"
	"infiarxiv/internal/davsync"
	"infiarxiv/internal/library"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/translate"
	"infiarxiv/skills"
)

type cliFixture struct {
	t       *testing.T
	dataDir string
	libDir  string
	lib     *library.Library
	srv     *control.Server

	mu           sync.Mutex
	paperChanged []string
	paperRemoved []string
	noteChanged  []string
	catChanges   int
	openedID     string
	openedPage   int
	translateID  string
	translateApp bool
	syncURL      string
	syncMgr      *davsync.Manager
}

func newFixture(t *testing.T, withApp bool, syncURL string) *cliFixture {
	t.Helper()
	// Keep temp dir path short so macOS Unix socket path fits within 104 bytes.
	dataDir, err := os.MkdirTemp("", "ia-cli-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dataDir) })

	if syncURL != "" {
		cfg := fmt.Sprintf(`{"sync":{"url":%q,"folder":"InfiArxiv"}}`, syncURL)
		if err := os.WriteFile(filepath.Join(dataDir, "settings.json"), []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	paths := storage.New(dataDir, "")
	lib, err := library.Open(paths.Library)
	if err != nil {
		t.Fatal(err)
	}
	f := &cliFixture{
		t:       t,
		dataDir: dataDir,
		libDir:  paths.Library,
		lib:     lib,
		syncURL: syncURL,
	}
	if withApp {
		f.startServer()
	}
	return f
}

func (f *cliFixture) startServer() {
	f.t.Helper()
	paths := storage.New(f.dataDir, "")
	lib, err := library.Open(paths.Library)
	if err != nil {
		f.t.Fatalf("library.Open: %v", err)
	}
	f.lib = lib
	asst := assistant.New(f.lib, paths.Conversations)
	f.syncMgr = davsync.NewManager(filepath.Join(f.dataDir, "sync"), f.lib)
	h := &control.LocalHandler{
		DataDir: f.dataDir,
		Paths:   paths,
		Lib:     f.lib,
		Asst:    asst,
		SyncEnabled: func() bool {
			return f.syncURL != ""
		},
		NoteDeleted: func(id string) {
			f.syncMgr.NoteDeleted(id)
		},
		OnPaperChanged: func(p library.Paper) {
			f.mu.Lock()
			f.paperChanged = append(f.paperChanged, p.ID)
			f.mu.Unlock()
		},
		OnPaperRemoved: func(id string) {
			f.mu.Lock()
			f.paperRemoved = append(f.paperRemoved, id)
			f.mu.Unlock()
		},
		OnCategoriesChanged: func() {
			f.mu.Lock()
			f.catChanges++
			f.mu.Unlock()
		},
		OnOpen: func(id string, page int) error {
			f.mu.Lock()
			f.openedID, f.openedPage = id, page
			f.mu.Unlock()
			return nil
		},
		OnTranslate: func(id string, appendix bool) (control.TranslateResponse, error) {
			f.mu.Lock()
			f.translateID, f.translateApp = id, appendix
			f.mu.Unlock()
			return control.TranslateResponse{
				Task: translate.Task{
					ID:       "task-123",
					PaperID:  id,
					Title:    "Test Paper",
					Source:   "auto",
					Target:   "zh-Hans",
					Status:   translate.StatusQueued,
					Message:  "等待翻译",
					Percent:  -1,
					Appendix: appendix,
				},
			}, nil
		},
		OnNoteChanged: func(id, _ string) {
			f.mu.Lock()
			f.noteChanged = append(f.noteChanged, id)
			f.mu.Unlock()
		},
	}
	srv, err := control.StartServer(control.SocketPath(f.dataDir), h)
	if err != nil {
		f.t.Fatalf("StartServer: %v", err)
	}
	f.mu.Lock()
	f.srv = srv
	f.mu.Unlock()
	f.t.Cleanup(func() { _ = srv.Close() })
}

func (f *cliFixture) runCLI(args ...string) (stdout, stderr string, err error) {
	return f.runCLIWithEnv(nil, args...)
}

func (f *cliFixture) runCLIWithEnv(customize func(*cliEnv), args ...string) (stdout, stderr string, err error) {
	var outBuf, errBuf bytes.Buffer
	env := &cliEnv{
		stdin:       strings.NewReader(""),
		stdout:      &outBuf,
		stderr:      &errBuf,
		isTTY:       func() bool { return false },
		launchApp:   func(context.Context, string, bool) error { return fmt.Errorf("unexpected launchApp") },
		openTimeout: 2 * time.Second,
	}
	if customize != nil {
		customize(env)
	}
	full := append([]string{"--data-dir", f.dataDir}, args...)
	err = run(context.Background(), full, env)
	return outBuf.String(), errBuf.String(), err
}

func startMockArxiv(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/query", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		idList := q.Get("id_list")
		searchQuery := q.Get("search_query")
		var entries string
		switch {
		case strings.HasPrefix(idList, "2306.14048"):
			entries = `<entry>
  <id>http://arxiv.org/abs/2306.14048v2</id>
  <title>Textbooks Are All You Need</title>
  <summary>We introduce phi-1, a new large language model for code.</summary>
  <published>2023-06-24T17:00:00Z</published>
  <updated>2023-06-28T10:00:00Z</updated>
  <author><name>Suriya Gunasekar</name></author>
  <author><name>Yi Zhang</name></author>
  <category term="cs.CL"/>
  <link title="pdf" href="http://arxiv.org/pdf/2306.14048v2" type="application/pdf"/>
</entry>`
		case strings.HasPrefix(idList, "1706.03762") || strings.Contains(searchQuery, "attention"):
			entries = `<entry>
  <id>http://arxiv.org/abs/1706.03762v7</id>
  <title>Attention Is All You Need</title>
  <summary>The dominant sequence transduction models are based on complex recurrent networks.</summary>
  <published>2017-06-12T17:57:34Z</published>
  <updated>2023-08-02T00:00:00Z</updated>
  <author><name>Ashish Vaswani</name></author>
  <category term="cs.CL"/>
  <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" type="application/pdf"/>
</entry>`
		}
		w.Header().Set("Content-Type", "application/atom+xml")
		total := 0
		if entries != "" {
			total = 1
		}
		fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>%d</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  %s
</feed>`, total, entries)
	})
	mux.HandleFunc("/pdf/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.7\n%mock pdf content\n"))
	})
	srv := httptest.NewServer(mux)
	restore := arxiv.SetEndpointsForTest(srv.URL)
	t.Cleanup(func() {
		restore()
		srv.Close()
	})
	return srv
}

func TestAllCommandsBothModes(t *testing.T) {
	startMockArxiv(t)

	for _, appMode := range []bool{false, true} {
		modeName := "direct"
		if appMode {
			modeName = "app"
		}
		t.Run(modeName, func(t *testing.T) {
			f := newFixture(t, appMode, "https://dav.example.com/dav/")

			// 1. arxiv search
			out, _, err := f.runCLI("arxiv", "search", "attention", "--max", "5", "--json")
			if err != nil {
				t.Fatalf("arxiv search: %v", err)
			}
			var arxRes arxiv.SearchResult
			if err := json.Unmarshal([]byte(out), &arxRes); err != nil || len(arxRes.Papers) != 1 || arxRes.Papers[0].ID != "1706.03762" {
				t.Fatalf("arxiv search json = %s, err=%v", out, err)
			}

			// 2. add with --tag (and duplicate skip)
			out, _, err = f.runCLI("add", "https://arxiv.org/abs/2306.14048v2", "--tag", "llm", "--tag", "to-read", "--json")
			if err != nil {
				t.Fatalf("add: %v", err)
			}
			var addOut AddOutput
			if err := json.Unmarshal([]byte(out), &addOut); err != nil || len(addOut.Added) != 1 || len(addOut.Skipped) != 0 {
				t.Fatalf("add json = %s, err=%v", out, err)
			}
			if !reflect.DeepEqual(addOut.Added[0].Tags, []string{"llm", "to-read"}) {
				t.Fatalf("add tags = %v, want [llm to-read]", addOut.Added[0].Tags)
			}
			if appMode && (len(f.paperChanged) == 0 || f.catChanges == 0) {
				t.Errorf("app mode should broadcast PaperChanged and CategoriesChanged on add")
			}

			// Adding the same paper again skips it.
			out, _, err = f.runCLI("add", "2306.14048", "--json")
			if err != nil {
				t.Fatalf("add duplicate: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &addOut); err != nil || len(addOut.Added) != 0 || len(addOut.Skipped) != 1 {
				t.Fatalf("add duplicate json = %s", out)
			}

			// 3. import local PDF with --tag
			localPDF := filepath.Join(t.TempDir(), "My Local Paper.pdf")
			if err := os.WriteFile(localPDF, []byte("%PDF-1.7\nhello"), 0o600); err != nil {
				t.Fatal(err)
			}
			out, _, err = f.runCLI("import", localPDF, "--tag", "notes", "--json")
			if err != nil {
				t.Fatalf("import: %v", err)
			}
			var impOut ImportOutput
			if err := json.Unmarshal([]byte(out), &impOut); err != nil || len(impOut.Imported) != 1 {
				t.Fatalf("import json = %s, err=%v", out, err)
			}
			localID := impOut.Imported[0].ID

			// 4. list, show, search
			out, _, err = f.runCLI("list", "--tag", "llm", "--tag", "to-read", "--sort", "title", "--json")
			if err != nil {
				t.Fatalf("list: %v", err)
			}
			var listed []PaperSummary
			if err := json.Unmarshal([]byte(out), &listed); err != nil || len(listed) != 1 || listed[0].ID != "2306.14048" {
				t.Fatalf("list json = %s", out)
			}

			out, _, err = f.runCLI("show", "2306.14048v1", "--json")
			if err != nil {
				t.Fatalf("show: %v", err)
			}
			var detail PaperDetail
			if err := json.Unmarshal([]byte(out), &detail); err != nil || detail.ID != "2306.14048" || !strings.HasSuffix(detail.PDFPath, filepath.Join("2306.14048", "paper.pdf")) {
				t.Fatalf("show json = %s", out)
			}

			out, _, err = f.runCLI("search", "phi-1", "--json")
			if err != nil {
				t.Fatalf("search: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &listed); err != nil || len(listed) != 1 || listed[0].ID != "2306.14048" {
				t.Fatalf("search json = %s", out)
			}

			// 5. tag add, tag rm, tags, tag rename
			out, _, err = f.runCLI("tag", "add", "2306.14048", "code", "--json")
			if err != nil {
				t.Fatalf("tag add: %v", err)
			}
			var sum PaperSummary
			if err := json.Unmarshal([]byte(out), &sum); err != nil || !reflect.DeepEqual(sum.Tags, []string{"llm", "to-read", "code"}) {
				t.Fatalf("tag add json = %s", out)
			}

			out, _, err = f.runCLI("tag", "rm", "2306.14048", "to-read", "--json")
			if err != nil {
				t.Fatalf("tag rm: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &sum); err != nil || !reflect.DeepEqual(sum.Tags, []string{"llm", "code"}) {
				t.Fatalf("tag rm json = %s", out)
			}

			out, _, err = f.runCLI("tag", "rename", "code", "coding", "--json")
			if err != nil {
				t.Fatalf("tag rename: %v", err)
			}
			var renResp control.TagRenameResponse
			if err := json.Unmarshal([]byte(out), &renResp); err != nil || renResp.New != "coding" {
				t.Fatalf("tag rename json = %s", out)
			}

			out, _, err = f.runCLI("tags", "--json")
			if err != nil {
				t.Fatalf("tags: %v", err)
			}
			var tagsOut []control.TagCount
			if err := json.Unmarshal([]byte(out), &tagsOut); err != nil {
				t.Fatalf("tags json = %s", out)
			}
			foundCoding := false
			for _, tc := range tagsOut {
				if tc.Name == "coding" && tc.Count == 1 {
					foundCoding = true
				}
			}
			if !foundCoding {
				t.Fatalf("expected tag coding with count 1, got %+v", tagsOut)
			}

			// 6. star & unstar
			out, _, err = f.runCLI("star", "2306.14048", "--json")
			if err != nil {
				t.Fatalf("star: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &sum); err != nil || !sum.Starred {
				t.Fatalf("star json = %s", out)
			}
			out, _, err = f.runCLI("list", "--starred", "--json")
			if err != nil {
				t.Fatalf("list --starred: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &listed); err != nil || len(listed) != 1 || listed[0].ID != "2306.14048" {
				t.Fatalf("list --starred json = %s", out)
			}
			out, _, err = f.runCLI("unstar", "2306.14048", "--json")
			if err != nil {
				t.Fatalf("unstar: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &sum); err != nil || sum.Starred {
				t.Fatalf("unstar json = %s", out)
			}

			// 7. path & bib
			out, _, err = f.runCLI("path", "2306.14048", "--dir")
			if err != nil || strings.TrimSpace(out) != filepath.Join(f.libDir, "2306.14048") {
				t.Fatalf("path --dir = %q, err=%v", out, err)
			}
			out, _, err = f.runCLI("path", "2306.14048", "--json")
			if err != nil {
				t.Fatalf("path --json: %v", err)
			}
			var pathOut PathOutput
			if err := json.Unmarshal([]byte(out), &pathOut); err != nil || pathOut.PDF != filepath.Join(f.libDir, "2306.14048", "paper.pdf") {
				t.Fatalf("path json = %s", out)
			}

			out, _, err = f.runCLI("bib", "2306.14048", localID, "--json")
			if err != nil {
				t.Fatalf("bib: %v", err)
			}
			var bibOut []BibEntry
			if err := json.Unmarshal([]byte(out), &bibOut); err != nil || len(bibOut) != 2 || !strings.Contains(bibOut[0].BibTeX, "eprint = {2306.14048}") {
				t.Fatalf("bib json = %s", out)
			}

			// 8. open & translate
			if appMode {
				out, _, err = f.runCLI("open", "2306.14048", "--page", "5", "--json")
				if err != nil {
					t.Fatalf("open: %v", err)
				}
				var openOut OpenOutput
				if err := json.Unmarshal([]byte(out), &openOut); err != nil || openOut.ID != "2306.14048" || openOut.Page != 5 || openOut.Launched {
					t.Fatalf("open json = %s", out)
				}
				if f.openedID != "2306.14048" || f.openedPage != 5 {
					t.Errorf("OnOpen got (%q, %d)", f.openedID, f.openedPage)
				}

				out, _, err = f.runCLI("translate", "2306.14048", "--appendix", "--json")
				if err != nil {
					t.Fatalf("translate: %v", err)
				}
				var task translate.Task
				if err := json.Unmarshal([]byte(out), &task); err != nil || task.ID != "task-123" || !task.Appendix {
					t.Fatalf("translate json = %s", out)
				}
			} else {
				// translate must error clearly when App is not running.
				if _, _, err := f.runCLI("translate", "2306.14048"); err == nil || !strings.Contains(err.Error(), "未运行") {
					t.Fatalf("translate in direct mode err = %v, want 未运行", err)
				}
				// open launches App and waits for control.sock readiness.
				out, _, err = f.runCLIWithEnv(func(e *cliEnv) {
					e.launchApp = func(context.Context, string, bool) error {
						go func() {
							time.Sleep(50 * time.Millisecond)
							f.startServer()
						}()
						return nil
					}
				}, "open", "2306.14048", "--page", "3", "--json")
				if err != nil {
					t.Fatalf("open with launch: %v", err)
				}
				var openOut OpenOutput
				if err := json.Unmarshal([]byte(out), &openOut); err != nil || !openOut.Launched || openOut.Page != 3 {
					t.Fatalf("open launch json = %s", out)
				}
				// Close server again so rm tests direct mode!
				f.mu.Lock()
				if f.srv != nil {
					_ = f.srv.Close()
					f.srv = nil
				}
				f.mu.Unlock()
			}

			// 9. rm confirmation & sync tombstone
			// Non-TTY without --yes must fail.
			if _, _, err := f.runCLI("rm", localID); err == nil {
				t.Fatal("rm without --yes on non-TTY should fail")
			}
			// TTY decline cancels without deleting.
			out, _, err = f.runCLIWithEnv(func(e *cliEnv) {
				e.isTTY = func() bool { return true }
				e.stdin = strings.NewReader("n\n")
			}, "rm", localID, "--json")
			if err != nil {
				t.Fatalf("rm declined: %v", err)
			}
			var rmOut RemoveOutput
			if err := json.Unmarshal([]byte(out), &rmOut); err != nil || !rmOut.Cancelled || len(rmOut.Removed) != 0 {
				t.Fatalf("rm declined json = %s", out)
			}

			// TTY confirm or --yes deletes and writes sync deletion tombstone.
			out, _, err = f.runCLI("rm", "2306.14048", "--yes", "--json")
			if err != nil {
				t.Fatalf("rm --yes: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &rmOut); err != nil || len(rmOut.Removed) != 1 || rmOut.Removed[0].ID != "2306.14048" {
				t.Fatalf("rm --yes json = %s", out)
			}
			if appMode && (len(f.paperRemoved) != 1 || f.paperRemoved[0] != "2306.14048") {
				t.Errorf("app mode PaperRemoved = %v", f.paperRemoved)
			}
			// Verify sync deletion tombstone in <dataDir>/sync/state.json!
			stateBytes, err := os.ReadFile(filepath.Join(f.dataDir, "sync", "state.json"))
			if err != nil {
				t.Fatalf("sync state.json missing after rm: %v", err)
			}
			var st davsync.State
			if err := json.Unmarshal(stateBytes, &st); err != nil {
				t.Fatalf("decode sync state: %v", err)
			}
			if _, ok := st.Deleted["2306.14048"]; !ok {
				t.Errorf("sync tombstone for 2306.14048 missing in state.json: %+v", st.Deleted)
			}
		})
	}
}

func TestReadParityBetweenDirectAndAppMode(t *testing.T) {
	f := newFixture(t, false, "")
	pdf := filepath.Join(t.TempDir(), "Parity Paper.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.7\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.runCLI("import", pdf, "--tag", "parity", "--json"); err != nil {
		t.Fatal(err)
	}
	// Reload f.lib so the App server sees the exact disk state.
	var err error
	f.lib, err = library.Open(f.libDir)
	if err != nil {
		t.Fatal(err)
	}
	id := f.lib.List()[0].ID

	cmds := [][]string{
		{"list", "--json"},
		{"list", "--tag", "parity", "--sort", "title", "--json"},
		{"show", id, "--json"},
		{"search", "Parity", "--json"},
		{"tags", "--json"},
		{"path", id, "--json"},
		{"bib", id, "--json"},
	}

	directOut := make([]string, len(cmds))
	for i, c := range cmds {
		out, _, err := f.runCLI(c...)
		if err != nil {
			t.Fatalf("direct %v: %v", c, err)
		}
		directOut[i] = out
	}

	// Start App control server and verify identical JSON output.
	f.startServer()
	for i, c := range cmds {
		out, _, err := f.runCLI(c...)
		if err != nil {
			t.Fatalf("app %v: %v", c, err)
		}
		if out != directOut[i] {
			t.Errorf("output mismatch for %v:\ndirect:\n%s\napp:\n%s", c, directOut[i], out)
		}
	}
}

func TestSkillPrintAndInstall(t *testing.T) {
	f := newFixture(t, false, "")

	out, _, err := f.runCLI("skill", "print")
	if err != nil {
		t.Fatalf("skill print: %v", err)
	}
	if out != string(skills.SkillMD) {
		t.Fatalf("skill print does not match embedded SkillMD")
	}
	if !strings.Contains(out, "name: infiarxiv") || !strings.Contains(out, "description:") {
		t.Errorf("SKILL.md missing required frontmatter")
	}

	destDir := t.TempDir()
	out, _, err = f.runCLI("skill", "install", "--dir", destDir, "--json")
	if err != nil {
		t.Fatalf("skill install: %v", err)
	}
	var inst SkillInstallOutput
	if err := json.Unmarshal([]byte(out), &inst); err != nil || !inst.Installed {
		t.Fatalf("skill install json = %s", out)
	}
	wantPath := filepath.Join(destDir, "infiarxiv", "SKILL.md")
	if inst.Path != wantPath {
		t.Fatalf("installed path = %q, want %q", inst.Path, wantPath)
	}
	gotBytes, err := os.ReadFile(wantPath)
	if err != nil {
		t.Fatalf("read installed SKILL.md: %v", err)
	}
	if !bytes.Equal(gotBytes, skills.SkillMD) {
		t.Errorf("installed SKILL.md differs from embedded SkillMD")
	}
}

func TestJSONSchemaSnapshots(t *testing.T) {
	fixedTime := time.Date(2026, 1, 15, 10, 30, 0, 0, time.UTC)
	p := library.Paper{
		ID:         "1706.03762",
		ArxivID:    "1706.03762",
		Version:    "v7",
		Title:      "Attention Is All You Need",
		Authors:    []string{"Ashish Vaswani"},
		Abstract:   "Abstract text.",
		Categories: []string{"cs.CL"},
		Published:  "2017-06-12T17:57:34Z",
		AbsURL:     "https://arxiv.org/abs/1706.03762v7",
		File:       "paper.pdf",
		Starred:    true,
		AddedAt:    fixedTime,
		OpenedAt:   fixedTime.Add(time.Hour),
		ModifiedAt: fixedTime.Add(2 * time.Hour),
		LastPage:   3,
		Pages:      15,
		Tags:       []string{"llm"},
		Translations: []library.Translation{
			{
				Language:  "zh-Hans",
				File:      "translated.zh-Hans.pdf",
				Model:     "gpt-5.1",
				CreatedAt: fixedTime.Add(30 * time.Minute),
			},
		},
	}

	var buf bytes.Buffer
	if err := writeJSON(&buf, toSummary(p)); err != nil {
		t.Fatal(err)
	}
	wantSummary := `{
  "id": "1706.03762",
  "arxivId": "1706.03762",
  "version": "v7",
  "title": "Attention Is All You Need",
  "authors": [
    "Ashish Vaswani"
  ],
  "categories": [
    "cs.CL"
  ],
  "published": "2017-06-12T17:57:34Z",
  "starred": true,
  "tags": [
    "llm"
  ],
  "addedAt": "2026-01-15T10:30:00Z",
  "openedAt": "2026-01-15T11:30:00Z",
  "lastPage": 3,
  "pages": 15,
  "translations": [
    "zh-Hans"
  ]
}
`
	if buf.String() != wantSummary {
		t.Errorf("PaperSummary JSON snapshot mismatch:\ngot:\n%s\nwant:\n%s", buf.String(), wantSummary)
	}

	buf.Reset()
	if err := writeJSON(&buf, toDetail(p, "/lib")); err != nil {
		t.Fatal(err)
	}
	wantDetail := `{
  "id": "1706.03762",
  "arxivId": "1706.03762",
  "version": "v7",
  "title": "Attention Is All You Need",
  "authors": [
    "Ashish Vaswani"
  ],
  "abstract": "Abstract text.",
  "categories": [
    "cs.CL"
  ],
  "published": "2017-06-12T17:57:34Z",
  "absUrl": "https://arxiv.org/abs/1706.03762v7",
  "starred": true,
  "tags": [
    "llm"
  ],
  "addedAt": "2026-01-15T10:30:00Z",
  "openedAt": "2026-01-15T11:30:00Z",
  "modifiedAt": "2026-01-15T12:30:00Z",
  "lastPage": 3,
  "pages": 15,
  "readingProgress": 0.2,
  "file": "paper.pdf",
  "dir": "/lib/1706.03762",
  "pdfPath": "/lib/1706.03762/paper.pdf",
  "translations": [
    {
      "language": "zh-Hans",
      "partial": false,
      "review": false,
      "model": "gpt-5.1",
      "createdAt": "2026-01-15T11:00:00Z",
      "file": "translated.zh-Hans.pdf",
      "filePath": "/lib/1706.03762/translated.zh-Hans.pdf"
    }
  ]
}
`
	if filepath.Separator == '/' && buf.String() != wantDetail {
		t.Errorf("PaperDetail JSON snapshot mismatch:\ngot:\n%s\nwant:\n%s", buf.String(), wantDetail)
	}
}

func TestNotesCommandsDirectAndAppMode(t *testing.T) {
	for _, appMode := range []bool{false, true} {
		modeName := "direct"
		if appMode {
			modeName = "app"
		}
		t.Run(modeName, func(t *testing.T) {
			f := newFixture(t, false, "")
			pdf := filepath.Join(t.TempDir(), "Notes Paper.pdf")
			if err := os.WriteFile(pdf, []byte("%PDF-1.7\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, err := f.runCLI("import", pdf, "--json"); err != nil {
				t.Fatal(err)
			}
			var err error
			f.lib, err = library.Open(f.libDir)
			if err != nil {
				t.Fatal(err)
			}
			id := f.lib.List()[0].ID
			imgName, err := f.lib.AddNoteImage(id, []byte("\x89PNG\r\n\x1a\ncli-test-img"), "image/png")
			if err != nil {
				t.Fatal(err)
			}
			if appMode {
				f.startServer()
			}

			// notes path before note exists
			out, _, err := f.runCLI("notes", "path", id, "--json")
			if err != nil {
				t.Fatalf("notes path: %v", err)
			}
			var np NotePathOutput
			if err := json.Unmarshal([]byte(out), &np); err != nil || np.Exists || filepath.Base(np.Path) != "notes.md" {
				t.Fatalf("notes path json = %s", out)
			}

			// notes show before note exists
			out, _, err = f.runCLI("notes", "show", id, "--json")
			if err != nil {
				t.Fatalf("notes show empty: %v", err)
			}
			var ns control.NoteShowResponse
			if err := json.Unmarshal([]byte(out), &ns); err != nil || ns.Exists || ns.Text != "" {
				t.Fatalf("notes show empty = %s", out)
			}

			// notes append via stdin
			out, _, err = f.runCLIWithEnv(func(e *cliEnv) {
				e.stdin = strings.NewReader("# 标题\n\n![](" + imgName + ")\n")
			}, "notes", "append", id, "--json")
			if err != nil {
				t.Fatalf("notes append stdin: %v", err)
			}
			var na control.NoteAppendResponse
			if err := json.Unmarshal([]byte(out), &na); err != nil || na.Hash == "" {
				t.Fatalf("notes append json = %s", out)
			}
			if appMode && (len(f.noteChanged) != 1 || f.noteChanged[0] != id) {
				t.Fatalf("app mode noteChanged = %v, want [%s]", f.noteChanged, id)
			}

			// notes append via --file
			extraFile := filepath.Join(t.TempDir(), "more.md")
			if err := os.WriteFile(extraFile, []byte("第二段总结"), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, err := f.runCLI("notes", "append", id, "--file", extraFile, "--json"); err != nil {
				t.Fatalf("notes append --file: %v", err)
			}

			// notes show plain text & json
			plain, _, err := f.runCLI("notes", "show", id)
			if err != nil {
				t.Fatalf("notes show plain: %v", err)
			}
			if !strings.Contains(plain, imgName) || !strings.Contains(plain, "第二段总结") {
				t.Fatalf("notes show plain = %q", plain)
			}
			out, _, err = f.runCLI("notes", "show", id, "--json")
			if err != nil {
				t.Fatalf("notes show json: %v", err)
			}
			if err := json.Unmarshal([]byte(out), &ns); err != nil || !ns.Exists || len(ns.Images) != 1 || ns.Images[0] != imgName {
				t.Fatalf("notes show json = %s", out)
			}

			// notes export --out DIR
			outDir := filepath.Join(t.TempDir(), "exp")
			out, _, err = f.runCLI("notes", "export", id, "--out", outDir, "--json")
			if err != nil {
				t.Fatalf("notes export: %v", err)
			}
			var ne control.NoteExportResponse
			if err := json.Unmarshal([]byte(out), &ne); err != nil || len(ne.Images) != 1 || ne.Images[0] != imgName {
				t.Fatalf("notes export json = %s", out)
			}
			if _, err := os.Stat(ne.MarkdownPath); err != nil {
				t.Fatalf("exported md missing: %v", err)
			}
			if _, err := os.Stat(filepath.Join(outDir, imgName)); err != nil {
				t.Fatalf("exported image missing: %v", err)
			}

			// annotations list & export (both empty and populated)
			if _, err := f.lib.SaveAnnotation(id, library.Annotation{
				ID:      "ann-cli-1",
				Kind:    "note",
				Color:   "blue",
				Side:    "original",
				Page:    3,
				Rects:   [][4]float64{{12, 34, 200, 48}},
				Text:    "key insight",
				Comment: "cli test comment",
			}); err != nil {
				t.Fatalf("SaveAnnotation: %v", err)
			}
			out, _, err = f.runCLI("annotations", "list", id, "--json")
			if err != nil {
				t.Fatalf("annotations list: %v", err)
			}
			var al control.AnnotationsListResponse
			if err := json.Unmarshal([]byte(out), &al); err != nil || al.Count != 1 || al.Annotations[0].ID != "ann-cli-1" {
				t.Fatalf("annotations list json = %s", out)
			}
			mdOut, _, err := f.runCLI("annotations", "export", id, "--format", "md")
			if err != nil {
				t.Fatalf("annotations export md: %v", err)
			}
			if !strings.Contains(mdOut, "> key insight") || !strings.Contains(mdOut, "annotation=ann-cli-1") || !strings.Contains(mdOut, "cli test comment") {
				t.Fatalf("annotations export md = %q", mdOut)
			}
			jsonOut, _, err := f.runCLI("annotations", "export", id, "--format", "json")
			if err != nil {
				t.Fatalf("annotations export json: %v", err)
			}
			if err := json.Unmarshal([]byte(jsonOut), &al); err != nil || al.Count != 1 {
				t.Fatalf("annotations export json = %s", jsonOut)
			}
		})
	}
}

func TestCLIVersion(t *testing.T) {
	orig := version
	t.Cleanup(func() { version = orig })
	version = "0.1.0-rc.1"

	f := newFixture(t, false, "")

	for _, args := range [][]string{
		{"--version"},
		{"-v"},
		{"version"},
	} {
		out, _, err := f.runCLI(args...)
		if err != nil {
			t.Fatalf("%v failed: %v", args, err)
		}
		if out != "0.1.0-rc.1\n" {
			t.Fatalf("%v output = %q, want %q", args, out, "0.1.0-rc.1\n")
		}
	}

	for _, args := range [][]string{
		{"--version", "--json"},
		{"--json", "--version"},
		{"-v", "--json"},
		{"--json", "-v"},
		{"version", "--json"},
		{"--json", "version"},
	} {
		out, _, err := f.runCLI(args...)
		if err != nil {
			t.Fatalf("%v failed: %v", args, err)
		}
		var got VersionOutput
		if err := json.Unmarshal([]byte(out), &got); err != nil {
			t.Fatalf("%v invalid json %q: %v", args, out, err)
		}
		if got.Version != "0.1.0-rc.1" {
			t.Fatalf("%v json version = %q, want %q", args, got.Version, "0.1.0-rc.1")
		}
	}

	helpOut, _, err := f.runCLI("version", "--help")
	if err != nil {
		t.Fatalf("version --help failed: %v", err)
	}
	if !strings.Contains(helpOut, "infiarxiv version") {
		t.Fatalf("version --help output = %q", helpOut)
	}

	rootHelp, _, err := f.runCLI("--help")
	if err != nil {
		t.Fatalf("--help failed: %v", err)
	}
	if !strings.Contains(rootHelp, "--version") || !strings.Contains(rootHelp, "version") {
		t.Fatalf("--help missing version documentation: %q", rootHelp)
	}

	if _, _, err := f.runCLI("version", "extra"); err == nil {
		t.Fatalf("expected error for extra argument to version")
	}
	if _, _, err := f.runCLI("--version", "--unknown-flag"); err == nil {
		t.Fatalf("expected error for unknown flag with --version")
	}
}
