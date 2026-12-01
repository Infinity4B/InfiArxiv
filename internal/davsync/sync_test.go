package davsync

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"infiarxiv/internal/library"
)

func TestAddAndTranslateReachesOtherDevice(t *testing.T) {
	for _, depth := range []string{"", "refuse", "shallow"} {
		t.Run("depth="+depth, func(t *testing.T) {
			srv := newServer(t)
			srv.depth = depth
			a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
			a.add(t, "2401.00001", "one")
			a.translate(t, "2401.00001", "译文")
			res := a.sync(t)
			if res.Uploaded != 3 {
				t.Errorf("A uploaded %d files, want 3", res.Uploaded)
			}
			if _, ok := srv.read(t, "2401.00001/translated.zh-Hans.pdf"); !ok {
				t.Fatal("translated PDF not on the server")
			}
			res = b.sync(t)
			if len(res.Changed) != 1 || res.Changed[0].ID != "2401.00001" {
				t.Fatalf("B: changed %v", res.Changed)
			}
			p, ok := b.paper(t, "2401.00001")
			if !ok {
				t.Fatal("B lacks the paper")
			}
			if tr := p.TranslationFor("zh-Hans"); tr == nil || tr.File != "translated.zh-Hans.pdf" {
				t.Fatalf("B's translation: %+v", tr)
			}
			for _, f := range []string{"paper.pdf", "translation.zh-Hans.json", "translated.zh-Hans.pdf"} {
				want, _ := a.read(t, "2401.00001/"+f)
				if got, _ := b.read(t, "2401.00001/"+f); got != want {
					t.Errorf("B's %s = %q, want %q", f, got, want)
				}
			}
			// Nothing is left behind in tmp/.
			if left := srv.list(t, tmpDir); len(left) != 0 {
				t.Errorf("tmp/ holds %v", left)
			}
		})
	}
}

func TestEditsToDifferentPapersBothSurvive(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.add(t, "2401.00002", "two")
	a.sync(t)
	b.sync(t)

	if _, err := a.lib.Update("2401.00001", func(p *library.Paper) { p.Title = "Renamed on A" }); err != nil {
		t.Fatal(err)
	}
	a.translate(t, "2401.00001", "A 的译文")
	if _, err := b.lib.Update("2401.00002", func(p *library.Paper) { p.Starred = true }); err != nil {
		t.Fatal(err)
	}
	b.add(t, "2401.00003", "three")
	a.sync(t)
	b.sync(t)
	a.sync(t)

	for _, d := range []*device{a, b} {
		p1, _ := d.paper(t, "2401.00001")
		p2, _ := d.paper(t, "2401.00002")
		_, has3 := d.paper(t, "2401.00003")
		if p1.Title != "Renamed on A" || p1.TranslationFor("zh-Hans") == nil || !p2.Starred || !has3 {
			t.Errorf("%s: paper 1 %q translated %v, paper 2 starred %v, has paper 3 %v", d.name, p1.Title, p1.TranslationFor("zh-Hans") != nil, p2.Starred, has3)
		}
		if got, _ := d.read(t, "2401.00001/translation.zh-Hans.json"); !strings.Contains(got, "A 的译文") {
			t.Errorf("%s: translation %q", d.name, got)
		}
	}
}

func TestSamePaperEditedOnBothKeepsNewerAndMergesTranslations(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	b.sync(t)
	a.translate(t, "2401.00001", "译文")
	time.Sleep(5 * time.Millisecond)
	if _, err := b.lib.Update("2401.00001", func(p *library.Paper) { p.Title = "Renamed on B" }); err != nil {
		t.Fatal(err)
	}
	if err := b.lib.MarkOpened("2401.00001", 7, 0); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	a.sync(t)
	for _, d := range []*device{a, b} {
		p, _ := d.paper(t, "2401.00001")
		if p.Title != "Renamed on B" || p.TranslationFor("zh-Hans") == nil || p.LastPage != 7 {
			t.Errorf("%s: %q, translation %v, page %d", d.name, p.Title, p.TranslationFor("zh-Hans"), p.LastPage)
		}
	}
}

func TestConflictKeepsCopy(t *testing.T) {
	for _, localNewer := range []bool{true, false} {
		t.Run(map[bool]string{true: "local newer", false: "remote newer"}[localNewer], func(t *testing.T) {
			srv := newServer(t)
			a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
			a.add(t, "2401.00001", "one")
			a.translate(t, "2401.00001", "original")
			a.sync(t)
			b.sync(t)

			rel := "2401.00001/translation.zh-Hans.json"
			a.write(t, rel, "edited on A")
			a.sync(t)
			b.write(t, rel, "edited on B, longer")
			if localNewer {
				b.setMTime(t, rel, time.Now().Add(time.Hour))
			} else {
				b.setMTime(t, rel, time.Now().Add(-time.Hour))
			}
			res := b.sync(t)
			if res.Conflicts != 1 {
				t.Fatalf("conflicts = %d", res.Conflicts)
			}
			a.sync(t)

			winner, loser := "edited on B, longer", "edited on A"
			if !localNewer {
				winner, loser = loser, winner
			}
			for _, d := range []*device{a, b} {
				if got, _ := d.read(t, rel); got != winner {
					t.Errorf("%s: %s = %q, want %q", d.name, rel, got, winner)
				}
				var copies []string
				for _, f := range d.files(t, "2401.00001") {
					if strings.Contains(f, "冲突") {
						copies = append(copies, f)
					}
				}
				if len(copies) != 1 {
					t.Fatalf("%s: conflict copies %v", d.name, copies)
				}
				if got, _ := d.read(t, "2401.00001/"+copies[0]); got != loser {
					t.Errorf("%s: copy %s = %q, want %q", d.name, copies[0], got, loser)
				}
				if !strings.HasPrefix(copies[0], "translation.zh-Hans (冲突 ") || !strings.HasSuffix(copies[0], ").json") {
					t.Errorf("copy named %q", copies[0])
				}
			}
			// Settled: syncing again changes nothing.
			if res := b.sync(t); res.Uploaded+res.Downloaded+res.Conflicts != 0 {
				t.Errorf("third sync did %+v", res)
			}
		})
	}
}

func TestDeletePropagatesAndIsNotResurrected(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.add(t, "2401.00002", "two")
	a.sync(t)
	b.sync(t)
	// C has a copy of the library made before the deletion, and never
	// synced: nothing tells it the paper went but the tombstone.
	c := newDevice(t, srv, "C")
	c.add(t, "2401.00001", "one")

	if err := a.lib.Delete("2401.00001"); err != nil {
		t.Fatal(err)
	}
	a.m.NoteDeleted("2401.00001")
	a.sync(t)
	if _, ok := srv.read(t, "2401.00001/paper.pdf"); ok {
		t.Error("the deleted paper's folder is still on the server")
	}
	if names := srv.list(t, deletedDir); len(names) != 1 || !strings.HasPrefix(names[0], "2401.00001~") {
		t.Errorf("tombstones: %v", names)
	}

	res := b.sync(t)
	if len(res.Removed) != 1 {
		t.Errorf("B removed %v", res.Removed)
	}
	c.sync(t)
	for _, d := range []*device{a, b, c} {
		if _, ok := d.paper(t, "2401.00001"); ok {
			t.Errorf("%s still has the deleted paper", d.name)
		}
		if files := d.files(t, "2401.00001"); files != nil {
			t.Errorf("%s still has its files: %v", d.name, files)
		}
		if _, ok := d.paper(t, "2401.00002"); !ok {
			t.Errorf("%s lost the other paper", d.name)
		}
	}
	if _, ok := srv.read(t, "2401.00001/paper.pdf"); ok {
		t.Error("C uploaded the deleted paper again")
	}
	idx, _ := srv.read(t, library.IndexFile)
	if strings.Contains(idx, "2401.00001\"") {
		t.Error("the server's index names the deleted paper")
	}
}

func TestDeletionNotNotedIsFoundToo(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	b.sync(t)
	if err := b.lib.Delete("2401.00001"); err != nil {
		t.Fatal(err)
	}
	b.sync(t)
	a.sync(t)
	if _, ok := a.paper(t, "2401.00001"); ok {
		t.Error("A still has the paper deleted on B")
	}
}

func TestPaperAddedAgainAfterDeletionStays(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	b.sync(t)
	if err := a.lib.Delete("2401.00001"); err != nil {
		t.Fatal(err)
	}
	a.m.NoteDeleted("2401.00001")
	a.sync(t)
	time.Sleep(5 * time.Millisecond)
	// Added again later, on B, which has not synced the deletion.
	if _, err := b.lib.Update("2401.00001", func(p *library.Paper) { p.Title = "Kept on B" }); err != nil {
		t.Fatal(err)
	}
	b.sync(t)
	a.sync(t)
	for _, d := range []*device{a, b} {
		p, ok := d.paper(t, "2401.00001")
		if !ok || p.Title != "Kept on B" {
			t.Fatalf("%s: paper %v %q", d.name, ok, p.Title)
		}
		if _, ok := d.read(t, "2401.00001/paper.pdf"); !ok {
			t.Errorf("%s lacks the PDF", d.name)
		}
	}
}

func TestInterruptedUploadResumes(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", strings.Repeat("x", 1<<16))
	a.add(t, "2401.00002", "two")
	before, _ := os.ReadFile(filepath.Join(a.lib.Root(), library.IndexFile))
	srv.failPut = func(path string) bool {
		return strings.Contains(path, "/tmp/") && !strings.Contains(path, "library.json")
	}
	if _, err := a.m.Run(context.Background(), a.config()); err == nil {
		t.Fatal("sync with a broken upload succeeded")
	} else if st := a.m.Status(); st.LastError == "" || st.Running {
		t.Errorf("status %+v", st)
	}
	// Nothing half written is in place, and the library is untouched.
	if _, ok := srv.read(t, "2401.00001/paper.pdf"); ok {
		t.Error("a half uploaded file is in place")
	}
	if after, _ := os.ReadFile(filepath.Join(a.lib.Root(), library.IndexFile)); string(after) != string(before) {
		t.Error("the local index changed")
	}
	srv.failPut = nil
	a.sync(t)
	if left := srv.list(t, tmpDir); len(left) != 0 {
		t.Errorf("tmp/ holds %v", left)
	}
	b.sync(t)
	want, _ := a.read(t, "2401.00001/paper.pdf")
	if got, _ := b.read(t, "2401.00001/paper.pdf"); got != want {
		t.Error("B's PDF differs")
	}
}

func TestInterruptedDownloadLeavesLibraryWhole(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	ctx, cancel := context.WithCancel(context.Background())
	b.m.OnStatus = func(s Status) {
		if s.Progress.Total > 0 {
			cancel()
		}
	}
	if _, err := b.m.Run(ctx, b.config()); !errors.Is(err, ErrCanceled) {
		t.Fatalf("err = %v, want ErrCanceled", err)
	}
	b.m.OnStatus = nil
	if _, ok := b.paper(t, "2401.00001"); ok {
		t.Error("B lists a paper whose files did not arrive")
	}
	b.sync(t)
	if _, ok := b.paper(t, "2401.00001"); !ok {
		t.Error("B lacks the paper after syncing again")
	}
}

func TestManagerForgetDuringRunReleasesManager(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	forgot := false
	a.m.OnStatus = func(s Status) {
		if s.Running && !forgot {
			forgot = true
			a.m.Forget()
		}
	}
	_, err := a.m.Run(context.Background(), a.config())
	if !errors.Is(err, ErrCanceled) {
		t.Fatalf("Run error = %v, want ErrCanceled", err)
	}
	if !forgot {
		t.Fatal("Forget was not called while the sync was running")
	}
	if st := a.m.Status(); st.Running {
		t.Fatalf("status after Forget = %+v, still running", st)
	}
	// The canceled run must not write its error back after Forget cleared the
	// state, and a subsequent run must be allowed to start.
	a.m.OnStatus = nil
	if _, err := a.m.Run(context.Background(), a.config()); err != nil {
		t.Fatalf("subsequent Run = %v", err)
	}
}

func TestWrongPassword(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	a.add(t, "2401.00001", "one")
	before, _ := os.ReadFile(filepath.Join(a.lib.Root(), library.IndexFile))
	cfg := a.config()
	cfg.Password = "wrong"
	_, err := a.m.Run(context.Background(), cfg)
	if !errors.Is(err, ErrAuth) {
		t.Fatalf("err = %v, want ErrAuth", err)
	}
	if !strings.Contains(err.Error(), "密码") {
		t.Errorf("message %q", err)
	}
	if _, err := Test(context.Background(), cfg); !errors.Is(err, ErrAuth) {
		t.Errorf("Test: %v", err)
	}
	after, _ := os.ReadFile(filepath.Join(a.lib.Root(), library.IndexFile))
	if string(after) != string(before) {
		t.Error("the local index changed")
	}
	if st := a.m.Status(); !strings.Contains(st.LastError, "密码") {
		t.Errorf("status error %q", st.LastError)
	}
}

func TestUnreachableServer(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	cfg := a.config()
	srv.Close()
	_, err := a.m.Run(context.Background(), cfg)
	if err == nil || !strings.Contains(err.Error(), "无法连接") {
		t.Fatalf("err = %v", err)
	}
}

func TestUnchangedFilesNotTransferred(t *testing.T) {
	srv := newServer(t)
	srv.depth = "refuse"
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", strings.Repeat("big ", 1<<16))
	a.translate(t, "2401.00001", "译文")
	a.sync(t)
	b.sync(t)

	srv.reset()
	a.sync(t)
	b.sync(t)
	if n, p := srv.count("GET"), srv.count("PUT"); n != 0 || p != 0 {
		t.Errorf("syncing unchanged libraries made %d GETs and %d PUTs", n, p)
	}
	// A file touched but not changed is not uploaded either.
	a.setMTime(t, "2401.00001/paper.pdf", time.Now().Add(time.Minute))
	srv.reset()
	if res := a.sync(t); res.Uploaded != 0 || srv.count("PUT") != 0 {
		t.Errorf("touched file uploaded: %+v", res)
	}
	// A changed file is the only one transferred.
	a.write(t, "2401.00001/translation.zh-Hans.json", `{"items":{"0":"新译文"}}`)
	a.sync(t)
	srv.reset()
	if res := b.sync(t); res.Downloaded != 1 {
		t.Errorf("B downloaded %d files", res.Downloaded)
	}
	srv.mu.Lock()
	gets := srv.gets
	srv.mu.Unlock()
	for p := range gets {
		if strings.HasSuffix(p, ".pdf") {
			t.Errorf("B downloaded %s again", p)
		}
	}
}

func TestBusyPaperIsLeftAlone(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	b.sync(t)
	a.write(t, "2401.00001/translation.zh-Hans.json", "from A")
	a.sync(t)
	b.m.Busy = func(id string) bool { return id == "2401.00001" }
	res := b.sync(t)
	if !slices.Contains(res.Skipped, "2401.00001") {
		t.Errorf("skipped %v", res.Skipped)
	}
	if _, ok := b.read(t, "2401.00001/translation.zh-Hans.json"); ok {
		t.Error("a busy paper's file was replaced")
	}
	b.m.Busy = nil
	b.sync(t)
	if got, _ := b.read(t, "2401.00001/translation.zh-Hans.json"); got != "from A" {
		t.Errorf("after: %q", got)
	}
}

func TestMovedLibraryIsNotTransferredAgain(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.translate(t, "2401.00001", "译文")
	a.sync(t)
	b.sync(t)
	dest := filepath.Join(t.TempDir(), "moved")
	if err := a.lib.Move(dest, nil, nil); err != nil {
		t.Fatal(err)
	}
	srv.reset()
	res := a.sync(t)
	if res.Uploaded+res.Downloaded+res.Deleted+res.Conflicts != 0 || srv.count("PUT") != 0 {
		t.Errorf("after moving: %+v, %d PUTs", res, srv.count("PUT"))
	}
}

func TestAnotherLibraryOpenedLosesNothing(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	a.add(t, "2401.00001", "one")
	a.sync(t)
	// Another library, with a different copy of the same paper and none
	// of the first one's other files.
	other := filepath.Join(t.TempDir(), "other")
	o, err := library.Open(other)
	if err != nil {
		t.Fatal(err)
	}
	od := deviceWith(t, srv, "A2", o)
	od.add(t, "2401.00001", "a different copy")
	if err := a.lib.Switch(other, nil); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	copies := 0
	for _, f := range a.files(t, "2401.00001") {
		if strings.Contains(f, "冲突") {
			copies++
		}
	}
	if copies != 1 {
		t.Errorf("conflict copies: %v", a.files(t, "2401.00001"))
	}
}

func TestCategoriesMerge(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	writeCats := func(d *device, cats string) {
		if err := d.lib.UpdateRootFile(library.CategoriesFile, func([]byte) ([]byte, error) { return []byte(cats), nil }); err != nil {
			t.Fatal(err)
		}
	}
	readCats := func(d *device) string {
		data, _ := os.ReadFile(filepath.Join(d.lib.Root(), library.CategoriesFile))
		return strings.Join(strings.Fields(string(data)), "")
	}
	writeCats(a, `["KV Cache","推理"]`)
	a.sync(t)
	b.sync(t)
	if got := readCats(b); got != `["KVCache","推理"]` {
		t.Fatalf("B's categories: %s", got)
	}
	writeCats(a, `["KV Cache","推理","对齐"]`)
	writeCats(b, `["推理"]`)
	a.sync(t)
	b.sync(t)
	a.sync(t)
	for _, d := range []*device{a, b} {
		if got := readCats(d); got != `["推理","对齐"]` {
			t.Errorf("%s: %s", d.name, got)
		}
	}
}

func TestOneSyncAtATime(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	a.add(t, "2401.00001", "one")
	started := make(chan struct{})
	release := make(chan struct{})
	a.m.Busy = func(string) bool {
		select {
		case <-started:
		default:
			close(started)
			<-release
		}
		return false
	}
	done := make(chan error)
	go func() {
		_, err := a.m.Run(context.Background(), a.config())
		done <- err
	}()
	<-started
	if _, err := a.m.Run(context.Background(), a.config()); !errors.Is(err, ErrRunning) {
		t.Errorf("second sync: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestTestConnection(t *testing.T) {
	srv := newServer(t)
	a := newDevice(t, srv, "A")
	msg, err := Test(context.Background(), a.config())
	if err != nil || !strings.Contains(msg, "还不存在") {
		t.Errorf("before: %q, %v", msg, err)
	}
	a.add(t, "2401.00001", "one")
	a.sync(t)
	msg, err = Test(context.Background(), a.config())
	if err != nil || !strings.Contains(msg, "已有文库") {
		t.Errorf("after: %q, %v", msg, err)
	}
}

func TestConflictName(t *testing.T) {
	at := time.Date(2026, 11, 10, 15, 4, 5, 0, time.Local)
	if got := ConflictName("2401.00001/paper.pdf", "Mac:mini", at); got != "2401.00001/paper (冲突 Mac-mini 2026-11-10 150405).pdf" {
		t.Error(got)
	}
}

func TestMergeList(t *testing.T) {
	got := MergeList([]string{"a", "b", "c"}, []string{"a", "c", "d"}, []string{"b", "c", "a", "e"}, true)
	if !slices.Equal(got, []string{"a", "c", "d", "e"}) {
		t.Error(got)
	}
	if got := MergeList([]string{"a"}, []string{"b"}, []string{"a"}, false); !slices.Equal(got, []string{"b", "a"}) {
		t.Error(got)
	}
}

func TestTombstonesSeenOnEveryServer(t *testing.T) {
	for _, depth := range []string{"", "refuse", "shallow"} {
		t.Run("depth="+depth, func(t *testing.T) {
			srv := newServer(t)
			srv.depth = depth
			a := newDevice(t, srv, "A")
			a.add(t, "2401.00001", "one")
			a.sync(t)
			// C copied the library by hand before A deleted its only paper:
			// the server then holds no paper folder, only the tombstone.
			c := newDevice(t, srv, "C")
			c.add(t, "2401.00001", "one")
			time.Sleep(2 * time.Millisecond)
			if err := a.lib.Delete("2401.00001"); err != nil {
				t.Fatal(err)
			}
			a.m.NoteDeleted("2401.00001")
			a.sync(t)
			c.sync(t)
			if _, ok := c.paper(t, "2401.00001"); ok {
				t.Error("C kept the deleted paper")
			}
			if _, ok := srv.read(t, "2401.00001/paper.pdf"); ok {
				t.Error("C uploaded the deleted paper again")
			}
		})
	}
}

func TestTagsAndCategoriesSync(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "one")
	a.add(t, "2401.00002", "two")
	if _, err := a.lib.CreateCategory("待读"); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	// Each puts a different paper in a category of its own.
	if _, err := a.lib.AddTag("2401.00001", "KV Cache"); err != nil {
		t.Fatal(err)
	}
	if _, err := b.lib.AddTag("2401.00002", "对齐"); err != nil {
		t.Fatal(err)
	}
	if _, err := b.lib.ReorderCategories([]string{"对齐", "待读"}); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	a.sync(t)
	for _, d := range []*device{a, b} {
		p1, _ := d.paper(t, "2401.00001")
		p2, _ := d.paper(t, "2401.00002")
		if !slices.Equal(p1.Tags, []string{"KV Cache"}) || !slices.Equal(p2.Tags, []string{"对齐"}) {
			t.Errorf("%s: tags %q %q", d.name, p1.Tags, p2.Tags)
		}
		cats := d.lib.Categories()
		for _, c := range []string{"待读", "KV Cache", "对齐"} {
			if !slices.Contains(cats, c) {
				t.Errorf("%s: categories %q lack %q", d.name, cats, c)
			}
		}
	}
	// A category deleted on one is deleted on the other.
	if _, err := a.lib.DeleteCategory("待读"); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	if slices.Contains(b.lib.Categories(), "待读") {
		t.Errorf("B kept the deleted category: %q", b.lib.Categories())
	}
}

func TestTagColorsSync(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	if _, err := a.lib.SetTagColor("KV Cache", "blue"); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	if got := b.lib.TagColors()["KV Cache"]; got != "blue" {
		t.Fatalf("B tag color = %q, want blue", got)
	}

	// Concurrent edits to different keys merge; clearing one side's key removes it.
	if _, err := a.lib.SetTagColor("对齐", "green"); err != nil {
		t.Fatal(err)
	}
	if _, err := b.lib.SetTagColor("KV Cache", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := b.lib.SetTagColor("推理", "purple"); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	a.sync(t)
	for _, d := range []*device{a, b} {
		got := d.lib.TagColors()
		if got["对齐"] != "green" || got["推理"] != "purple" || got["KV Cache"] != "" {
			t.Errorf("%s tag colors = %v", d.name, got)
		}
	}

	// Conflicting edits on the same key converge identically across devices.
	if _, err := a.lib.SetTagColor("对齐", "red"); err != nil {
		t.Fatal(err)
	}
	if _, err := b.lib.SetTagColor("对齐", "orange"); err != nil {
		t.Fatal(err)
	}
	a.sync(t)
	b.sync(t)
	a.sync(t)
	if a.lib.TagColors()["对齐"] != b.lib.TagColors()["对齐"] || a.lib.TagColors()["对齐"] == "" {
		t.Errorf("conflict did not converge: A=%v B=%v", a.lib.TagColors(), b.lib.TagColors())
	}
}

func TestNotesAndImagesSyncAndConflict(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "Paper With Notes")
	imgData := []byte("\x89PNG\r\n\x1a\nfake-note-png-payload")
	imgName, err := a.lib.AddNoteImage("2401.00001", imgData, "image/png")
	if err != nil {
		t.Fatalf("AddNoteImage: %v", err)
	}
	noteText := "# 笔记\n\n![](" + imgName + ")\n"
	if _, err := a.lib.SaveNote("2401.00001", noteText, ""); err != nil {
		t.Fatalf("SaveNote: %v", err)
	}

	// Device A uploads notes.md and note-*.png; device B downloads both.
	a.sync(t)
	b.sync(t)
	if res := a.sync(t); len(res.Changed) != 0 {
		t.Fatalf("notes-only no-op sync changed papers: %+v", res.Changed)
	}

	bNote, err := b.lib.Note("2401.00001")
	if err != nil {
		t.Fatalf("B.Note: %v", err)
	}
	if !bNote.Exists || bNote.Text != noteText {
		t.Fatalf("B.Note = %+v, want text %q", bNote, noteText)
	}
	if !b.lib.HasNotes("2401.00001") {
		t.Fatal("B.HasNotes = false, want true")
	}
	gotImg, err := os.ReadFile(filepath.Join(b.lib.Dir("2401.00001"), imgName))
	if err != nil || string(gotImg) != string(imgData) {
		t.Fatalf("B image = %q, err=%v", gotImg, err)
	}

	// Concurrent edit on both devices produces a conflict copy recognized by Note().
	aSaved, err := a.lib.SaveNote("2401.00001", noteText+"\nA 的修改\n", bNote.Hash)
	if err != nil {
		t.Fatalf("A SaveNote: %v", err)
	}
	bSaved, err := b.lib.SaveNote("2401.00001", noteText+"\nB 的修改\n", bNote.Hash)
	if err != nil {
		t.Fatalf("B SaveNote: %v", err)
	}
	_ = aSaved
	_ = bSaved
	// Ensure distinct timestamps so winner is deterministic.
	tOld := time.Now().Add(-5 * time.Second)
	tNew := time.Now().Add(5 * time.Second)
	_ = os.Chtimes(a.lib.NotePath("2401.00001"), tOld, tOld)
	_ = os.Chtimes(b.lib.NotePath("2401.00001"), tNew, tNew)

	a.sync(t)
	resB := b.sync(t)
	if resB.Conflicts == 0 {
		t.Fatalf("expected conflict on B sync, got %+v", resB)
	}
	a.sync(t)

	for _, d := range []*device{a, b} {
		n, err := d.lib.Note("2401.00001")
		if err != nil {
			t.Fatalf("%s.Note: %v", d.name, err)
		}
		if len(n.Conflicts) == 0 {
			t.Errorf("%s: expected conflict copy in Note().Conflicts, files=%v", d.name, d.files(t, "2401.00001"))
		}
	}
}

func TestAnnotationsSyncMerge(t *testing.T) {
	srv := newServer(t)
	a, b := newDevice(t, srv, "A"), newDevice(t, srv, "B")
	a.add(t, "2401.00001", "Annotated Paper")
	a.sync(t)
	b.sync(t)
	if res := a.sync(t); len(res.Changed) != 0 {
		t.Fatalf("annotations-only no-op sync changed papers: %+v", res.Changed)
	}

	// 1. Both devices add different annotations concurrently without base annotations.json.
	writeAnns := func(d *device, items []library.Annotation) {
		t.Helper()
		raw, err := library.EncodeAnnotations(library.AnnotationsFileData{Version: 1, Items: items})
		if err != nil {
			t.Fatalf("%s EncodeAnnotations: %v", d.name, err)
		}
		if err := library.WriteAnnotationsAtomic(d.lib.AnnotationsPath("2401.00001"), raw); err != nil {
			t.Fatalf("%s WriteAnnotationsAtomic: %v", d.name, err)
		}
	}
	baseT := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	writeAnns(a, []library.Annotation{
		{ID: "ann-a", Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "From A", CreatedAt: baseT, ModifiedAt: baseT},
		{ID: "ann-shared", Kind: "highlight", Color: "yellow", Side: "original", Page: 2, Text: "Shared", Comment: "v0", CreatedAt: baseT, ModifiedAt: baseT},
		{ID: "ann-del-vs-mod", Kind: "highlight", Color: "green", Side: "original", Page: 3, Text: "DelMod", CreatedAt: baseT, ModifiedAt: baseT},
	})
	writeAnns(b, []library.Annotation{
		{ID: "ann-b", Kind: "underline", Color: "blue", Side: "translation", Page: 2, Segment: "4", Range: &[2]int{0, 5}, Text: "From B", CreatedAt: baseT.Add(time.Second), ModifiedAt: baseT.Add(time.Second)},
	})

	a.sync(t)
	resB := b.sync(t)
	if resB.Conflicts != 0 {
		t.Fatalf("annotations merge produced conflict copy: %+v", resB)
	}
	a.sync(t)

	for _, d := range []*device{a, b} {
		files := d.files(t, "2401.00001")
		for _, f := range files {
			if f != "annotations.json" && f != "paper.pdf" {
				t.Errorf("%s unexpected file (conflict copy?): %q", d.name, f)
			}
		}
		anns, err := d.lib.Annotations("2401.00001")
		if err != nil || len(anns) != 4 {
			t.Fatalf("%s.Annotations = %+v, err=%v (want 4)", d.name, anns, err)
		}
	}

	// 2. Concurrent delete on A vs newer modify on B, plus concurrent identical-timestamp edit on ann-shared.
	sameClock := baseT.Add(10 * time.Minute)
	laterClock := baseT.Add(12 * time.Minute)
	writeAnns(a, []library.Annotation{
		{ID: "ann-a", Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "From A", CreatedAt: baseT, ModifiedAt: baseT},
		{ID: "ann-b", Kind: "underline", Color: "blue", Side: "translation", Page: 2, Segment: "4", Range: &[2]int{0, 5}, Text: "From B", CreatedAt: baseT.Add(time.Second), ModifiedAt: baseT.Add(time.Second)},
		{ID: "ann-shared", Kind: "highlight", Color: "pink", Side: "original", Page: 2, Text: "Shared", Comment: "A-same-clock", CreatedAt: baseT, ModifiedAt: sameClock},
		{ID: "ann-del-vs-mod", Kind: "highlight", Color: "green", Side: "original", Page: 3, Text: "DelMod", CreatedAt: baseT, ModifiedAt: baseT.Add(5 * time.Minute), Deleted: true},
	})
	writeAnns(b, []library.Annotation{
		{ID: "ann-a", Kind: "highlight", Color: "yellow", Side: "original", Page: 1, Text: "From A", CreatedAt: baseT, ModifiedAt: baseT.Add(3 * time.Minute), Deleted: true},
		{ID: "ann-b", Kind: "underline", Color: "blue", Side: "translation", Page: 2, Segment: "4", Range: &[2]int{0, 5}, Text: "From B", CreatedAt: baseT.Add(time.Second), ModifiedAt: baseT.Add(time.Second)},
		{ID: "ann-shared", Kind: "highlight", Color: "purple", Side: "original", Page: 2, Text: "Shared", Comment: "B-same-clock", CreatedAt: baseT, ModifiedAt: sameClock},
		{ID: "ann-del-vs-mod", Kind: "highlight", Color: "green", Side: "original", Page: 3, Text: "DelMod", Comment: "B-modified-later", CreatedAt: baseT, ModifiedAt: laterClock},
	})

	a.sync(t)
	resB = b.sync(t)
	if resB.Conflicts != 0 {
		t.Fatalf("second annotations merge produced conflict: %+v", resB)
	}
	a.sync(t)

	gotA, _ := a.lib.Annotations("2401.00001")
	gotB, _ := b.lib.Annotations("2401.00001")
	rawA, _ := library.EncodeAnnotations(library.AnnotationsFileData{Version: 1, Items: gotA})
	rawB, _ := library.EncodeAnnotations(library.AnnotationsFileData{Version: 1, Items: gotB})
	if !bytes.Equal(rawA, rawB) {
		t.Fatalf("devices did not converge identically:\nA=%s\nB=%s", rawA, rawB)
	}
	byID := map[string]library.Annotation{}
	for _, it := range gotA {
		byID[it.ID] = it
	}
	if _, exists := byID["ann-a"]; exists {
		t.Errorf("ann-a should be deleted on both devices: %+v", byID["ann-a"])
	}
	if got := byID["ann-del-vs-mod"]; got.Comment != "B-modified-later" || got.Deleted {
		t.Errorf("ann-del-vs-mod = %+v, want B-modified-later non-deleted", got)
	}
	if _, ok := byID["ann-shared"]; !ok {
		t.Errorf("ann-shared missing after same-clock merge")
	}
}
