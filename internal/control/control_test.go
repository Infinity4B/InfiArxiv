package control

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"infiarxiv/internal/library"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/translate"
)

func shortTempDir(t *testing.T) string {
	t.Helper()
	// Unix domain socket paths are capped at ~104 bytes on macOS.
	dir, err := os.MkdirTemp("", "ia-ctl-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestResolvePaper(t *testing.T) {
	papers := []library.Paper{
		{ID: "2306.14048", ArxivID: "2306.14048", Version: "v2", Title: "Attention"},
		{ID: "hep-th_9901001", ArxivID: "hep-th/9901001", Version: "v1", Title: "Strings"},
		{ID: "local-abc123", Title: "Local PDF"},
	}
	cases := []struct {
		ref    string
		wantID string
	}{
		{"2306.14048", "2306.14048"},
		{"2306.14048v1", "2306.14048"},
		{"2306.14048v2", "2306.14048"},
		{"arXiv:2306.14048", "2306.14048"},
		{"https://arxiv.org/abs/2306.14048v3", "2306.14048"},
		{"https://arxiv.org/pdf/2306.14048.pdf", "2306.14048"},
		{"hep-th/9901001", "hep-th_9901001"},
		{"hep-th/9901001v2", "hep-th_9901001"},
		{"hep-th_9901001", "hep-th_9901001"},
		{"https://arxiv.org/abs/hep-th/9901001", "hep-th_9901001"},
		{"local-abc123", "local-abc123"},
		{"LOCAL-ABC123", "local-abc123"},
	}
	for _, tc := range cases {
		got, err := ResolvePaper(papers, tc.ref)
		if err != nil {
			t.Errorf("ResolvePaper(%q) unexpected error: %v", tc.ref, err)
			continue
		}
		if got.ID != tc.wantID {
			t.Errorf("ResolvePaper(%q) = %q, want %q", tc.ref, got.ID, tc.wantID)
		}
	}
	if _, err := ResolvePaper(papers, "9999.99999"); err == nil {
		t.Error("ResolvePaper for missing ID should fail")
	}
	if _, err := ResolvePaper(papers, "   "); err == nil {
		t.Error("ResolvePaper for blank ref should fail")
	}
}

func TestFilterAndSort(t *testing.T) {
	t1 := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	t2 := time.Date(2025, 2, 1, 0, 0, 0, 0, time.UTC)
	t3 := time.Date(2025, 3, 1, 0, 0, 0, 0, time.UTC)
	papers := []library.Paper{
		{ID: "a", Title: "Zeta", AddedAt: t1, OpenedAt: t3, Published: "2023-01-01T00:00:00Z", Starred: true, Tags: []string{"llm", "read"}},
		{ID: "b", Title: "Alpha", AddedAt: t3, Published: "2024-05-01T00:00:00Z", Tags: []string{"llm"}},
		{ID: "c", Title: "Beta", AddedAt: t2, OpenedAt: t2, Starred: true, Tags: []string{"vision"}},
	}

	ids := func(ps []library.Paper) []string {
		out := make([]string, len(ps))
		for i, p := range ps {
			out[i] = p.ID
		}
		return out
	}

	got, err := FilterAndSort(papers, ListOptions{Sort: "added"})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"b", "c", "a"}) {
		t.Fatalf("sort added = %v, %v", ids(got), err)
	}
	got, err = FilterAndSort(papers, ListOptions{Sort: "opened"})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"a", "c", "b"}) {
		t.Fatalf("sort opened = %v, %v", ids(got), err)
	}
	got, err = FilterAndSort(papers, ListOptions{Sort: "title"})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"b", "c", "a"}) {
		t.Fatalf("sort title = %v, %v", ids(got), err)
	}
	got, err = FilterAndSort(papers, ListOptions{Sort: "published"})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"b", "a", "c"}) {
		t.Fatalf("sort published = %v, %v", ids(got), err)
	}
	got, err = FilterAndSort(papers, ListOptions{Tags: []string{"llm", "read"}})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"a"}) {
		t.Fatalf("multi-tag = %v, %v", ids(got), err)
	}
	got, err = FilterAndSort(papers, ListOptions{Starred: true, Limit: 1, Sort: "added"})
	if err != nil || !reflect.DeepEqual(ids(got), []string{"c"}) {
		t.Fatalf("starred+limit = %v, %v", ids(got), err)
	}
	if _, err := FilterAndSort(papers, ListOptions{Sort: "bogus"}); err == nil {
		t.Error("expected error for invalid sort")
	}
	if _, err := FilterAndSort(papers, ListOptions{Limit: -1}); err == nil {
		t.Error("expected error for negative limit")
	}
}

func TestSearchPapers(t *testing.T) {
	papers := []library.Paper{
		{ID: "1706.03762", ArxivID: "1706.03762", Title: "Attention Is All You Need", Authors: []string{"Ashish Vaswani", "Noam Shazeer"}, Abstract: "The dominant sequence transduction models."},
		{ID: "2306.14048", ArxivID: "2306.14048", Title: "Textbooks Are All You Need", Authors: []string{"Suriya Gunasekar"}, Abstract: "We introduce phi-1 for code generation."},
	}
	if got := SearchPapers(papers, "vaswani sequence"); len(got) != 1 || got[0].ID != "1706.03762" {
		t.Fatalf("search author+abstract = %+v", got)
	}
	if got := SearchPapers(papers, "phi-1"); len(got) != 1 || got[0].ID != "2306.14048" {
		t.Fatalf("search abstract = %+v", got)
	}
	if got := SearchPapers(papers, "https://arxiv.org/abs/1706.03762v7"); len(got) != 1 || got[0].ID != "1706.03762" {
		t.Fatalf("search arxiv URL = %+v", got)
	}
	if got := SearchPapers(papers, "all you need"); len(got) != 2 {
		t.Fatalf("search both = %d, want 2", len(got))
	}
}

func TestBibTeX(t *testing.T) {
	p := library.Paper{
		ID:         "1706.03762",
		ArxivID:    "1706.03762",
		Version:    "v7",
		Title:      "Attention & $O(n^2)$ 100% Speed",
		Authors:    []string{"Ashish Vaswani", "Noam Shazeer"},
		Published:  "2017-06-12T17:57:34Z",
		Categories: []string{"cs.CL", "cs.LG"},
		AbsURL:     "https://arxiv.org/abs/1706.03762v7",
	}
	used := map[string]int{}
	k1, b1 := BibTeX(p, used)
	if k1 != "vaswani2017attention" {
		t.Fatalf("key = %q, want vaswani2017attention", k1)
	}
	for _, want := range []string{
		"@misc{vaswani2017attention,",
		`title = {Attention \& $O(n^2)$ 100\% Speed},`,
		"author = {Ashish Vaswani and Noam Shazeer},",
		"year = {2017},",
		"eprint = {1706.03762},",
		"archivePrefix = {arXiv},",
		"primaryClass = {cs.CL},",
		"url = {https://arxiv.org/abs/1706.03762v7},",
	} {
		if !strings.Contains(b1, want) {
			t.Errorf("bibtex missing %q:\n%s", want, b1)
		}
	}
	k2, _ := BibTeX(p, used)
	if k2 != "vaswani2017attention_2" {
		t.Fatalf("duplicate key = %q, want vaswani2017attention_2", k2)
	}
}

func TestLockMutualExclusion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("flock mutual exclusion test is Unix-specific")
	}
	dir := t.TempDir()
	lock1, err := TryAcquireLock(dir)
	if err != nil {
		t.Fatalf("first TryAcquireLock: %v", err)
	}
	defer lock1.Release()

	// Second non-blocking acquire must report ErrLockBusy.
	if _, err := TryAcquireLock(dir); !errors.Is(err, ErrLockBusy) {
		t.Fatalf("second TryAcquireLock = %v, want ErrLockBusy", err)
	}

	// AcquireLock with onWait returning sentinel stops early.
	sentinel := errors.New("stop waiting")
	if _, err := AcquireLock(context.Background(), dir, func() error { return sentinel }); !errors.Is(err, sentinel) {
		t.Fatalf("AcquireLock onWait = %v, want sentinel", err)
	}

	// AcquireLock blocks until lock1 is released, then succeeds.
	acquired := make(chan *Lock, 1)
	errCh := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		l, err := AcquireLock(ctx, dir, nil)
		if err != nil {
			errCh <- err
			return
		}
		acquired <- l
	}()

	// Should still be blocked after 60ms.
	select {
	case l := <-acquired:
		l.Release()
		t.Fatal("AcquireLock succeeded while lock1 was still held")
	case err := <-errCh:
		t.Fatalf("AcquireLock failed early: %v", err)
	case <-time.After(60 * time.Millisecond):
	}

	if err := lock1.Release(); err != nil {
		t.Fatalf("release lock1: %v", err)
	}
	select {
	case l2 := <-acquired:
		_ = l2.Release()
	case err := <-errCh:
		t.Fatalf("AcquireLock after release failed: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("AcquireLock timed out after lock1 was released")
	}
}

func TestSocketPermissionsAndRoundTrip(t *testing.T) {
	dir := shortTempDir(t)
	lib, err := library.Open(filepath.Join(dir, "library"))
	if err != nil {
		t.Fatal(err)
	}
	pdf := filepath.Join(dir, "sample.pdf")
	if err := os.WriteFile(pdf, []byte("%PDF-1.7\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var openedID string
	var openedPage int
	var translatedAppendix bool
	var noteChangedID string

	h := &LocalHandler{
		DataDir: dir,
		Paths:   storage.New(dir, ""),
		Lib:     lib,
		OnOpen: func(id string, page int) error {
			openedID, openedPage = id, page
			return nil
		},
		OnTranslate: func(id string, appendix bool) (TranslateResponse, error) {
			translatedAppendix = appendix
			return TranslateResponse{Task: translate.Task{ID: "t1", PaperID: id, Status: translate.StatusQueued, Appendix: appendix}}, nil
		},
		OnNoteChanged: func(id, _ string) {
			noteChangedID = id
		},
	}

	sock := SocketPath(dir)
	srv, err := StartServer(sock, h)
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Close()

	// Verify 0600 permissions on Unix socket.
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(sock)
		if err != nil {
			t.Fatalf("stat socket: %v", err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Errorf("socket mode = %04o, want 0600", perm)
		}
	}

	client := NewClient(sock)
	ctx := context.Background()

	ping, err := client.Ping(ctx)
	if err != nil || !ping.OK || ping.DataDir != dir {
		t.Fatalf("Ping = %+v, %v", ping, err)
	}

	imp, err := client.Import(ctx, ImportRequest{Paths: []string{pdf}, Tags: []string{"test"}})
	if err != nil || len(imp.Imported) != 1 {
		t.Fatalf("Import = %+v, %v", imp, err)
	}
	id := imp.Imported[0].ID

	if _, err := client.Open(ctx, OpenRequest{Ref: id, Page: 4}); err != nil {
		t.Fatalf("Open: %v", err)
	}
	if openedID != id || openedPage != 4 {
		t.Errorf("OnOpen got (%q, %d), want (%q, 4)", openedID, openedPage, id)
	}

	tr, err := client.Translate(ctx, TranslateRequest{Ref: id, Appendix: true})
	if err != nil || tr.Task.ID != "t1" || !translatedAppendix {
		t.Fatalf("Translate = %+v, %v", tr, err)
	}

	// Notes round-trip over control socket.
	ns, err := client.NoteShow(ctx, NoteShowRequest{Ref: id})
	if err != nil || ns.Exists || ns.ID != id {
		t.Fatalf("NoteShow initial = %+v, %v", ns, err)
	}
	na, err := client.NoteAppend(ctx, NoteAppendRequest{Ref: id, Text: "# 笔记\n\n第一行"})
	if err != nil || na.Hash == "" || noteChangedID != id {
		t.Fatalf("NoteAppend = %+v, err=%v, noteChangedID=%q", na, err, noteChangedID)
	}
	ns2, err := client.NoteShow(ctx, NoteShowRequest{Ref: id})
	if err != nil || !ns2.Exists || !strings.Contains(ns2.Text, "第一行") {
		t.Fatalf("NoteShow after append = %+v, %v", ns2, err)
	}
	outDir := filepath.Join(dir, "exported-notes")
	ne, err := client.NoteExport(ctx, NoteExportRequest{Ref: id, OutDir: outDir})
	if err != nil || ne.MarkdownPath == "" {
		t.Fatalf("NoteExport = %+v, %v", ne, err)
	}
	if _, err := os.Stat(ne.MarkdownPath); err != nil {
		t.Fatalf("exported markdown missing: %v", err)
	}

	// Annotations list over control socket.
	if _, err := lib.SaveAnnotation(id, library.Annotation{
		ID:      "ann-ctl-1",
		Kind:    "highlight",
		Color:   "yellow",
		Side:    "original",
		Page:    2,
		Rects:   [][4]float64{{10, 20, 100, 30}},
		Text:    "highlighted sentence",
		Comment: "important",
	}); err != nil {
		t.Fatalf("SaveAnnotation: %v", err)
	}
	al, err := client.AnnotationsList(ctx, AnnotationsListRequest{Ref: id})
	if err != nil || al.Count != 1 || len(al.Annotations) != 1 || al.Annotations[0].ID != "ann-ctl-1" {
		t.Fatalf("AnnotationsList = %+v, err=%v", al, err)
	}

	if err := srv.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(sock); !os.IsNotExist(err) {
		t.Errorf("socket file still exists after Close: %v", err)
	}
}

func TestResolveDataDirAndStorage(t *testing.T) {
	custom := t.TempDir()
	t.Setenv("INFIARXIV_DATA_DIR", filepath.Join(custom, "env-data"))

	// Flag takes precedence over env.
	flagDir := filepath.Join(custom, "flag-data")
	got, err := ResolveDataDir(flagDir, true)
	if err != nil || got != flagDir {
		t.Fatalf("flag precedence = %q, %v; want %q", got, err, flagDir)
	}

	// Env takes precedence over --dev/default.
	got, err = ResolveDataDir("", true)
	if err != nil || got != filepath.Join(custom, "env-data") {
		t.Fatalf("env precedence = %q, %v", got, err)
	}

	// Custom LibraryDir in settings.json is honored.
	t.Setenv("INFIARXIV_DATA_DIR", "")
	dataDir := filepath.Join(custom, "data")
	customLib := filepath.Join(custom, "my-lib")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "settings.json"), []byte(`{"libraryDir":"`+filepath.ToSlash(customLib)+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	paths, _, err := ResolveStorage(dataDir)
	if err != nil {
		t.Fatalf("ResolveStorage: %v", err)
	}
	if filepath.Clean(paths.Library) != filepath.Clean(customLib) {
		t.Errorf("Library = %q, want %q", paths.Library, customLib)
	}

	// Long dataDir falls back to a short deterministic Unix socket path <= 100 bytes.
	longDir := filepath.Join(custom, strings.Repeat("nested-dir-", 12), "InfiArxiv Dev")
	sock := SocketPath(longDir)
	if len(sock) > maxUnixSocketPath {
		t.Errorf("SocketPath(longDir) len = %d (%q), want <= %d", len(sock), sock, maxUnixSocketPath)
	}
	if sock != SocketPath(longDir) {
		t.Error("SocketPath(longDir) is not deterministic")
	}
	info, err := os.Stat(filepath.Dir(sock))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o700 {
		t.Errorf("fallback socket directory mode = %o, want 700", info.Mode().Perm())
	}
}
