package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"infiarxiv/internal/library"
)

func TestImportFilesReportsEachFile(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	good := write("good.pdf", "%PDF-1.7\n")
	upper := write("Upper.PDF", "%PDF-1.4\n")
	fake := write("fake.pdf", "not a pdf")
	notes := write("notes.docx", "")
	missing := filepath.Join(dir, "missing.pdf")

	lib, err := library.Open(filepath.Join(dir, "lib"))
	if err != nil {
		t.Fatal(err)
	}
	res := importFiles([]string{good, notes, fake, upper, missing, dir}, lib.Import)

	if len(res.Imported) != 2 || res.Imported[0].Title != "good" || res.Imported[1].Title != "Upper" {
		t.Errorf("imported = %+v, want good and Upper", res.Imported)
	}
	wantFailed := []ImportFailure{{Name: "fake.pdf", Error: "所选文件不是 PDF"}, {Name: "missing.pdf", Error: "文件不存在"}}
	if !reflect.DeepEqual(res.Failed, wantFailed) {
		t.Errorf("failed = %+v, want %+v", res.Failed, wantFailed)
	}
	if want := []string{"notes.docx", filepath.Base(dir)}; !reflect.DeepEqual(res.Skipped, want) {
		t.Errorf("skipped = %v, want %v", res.Skipped, want)
	}
	if got := len(lib.List()); got != 2 {
		t.Errorf("library has %d papers, want 2", got)
	}
}

func TestImportFilesEmpty(t *testing.T) {
	// A cancelled dialog: lists, not nulls, reach the page.
	res := importFiles(nil, func(string) (library.Paper, error) { return library.Paper{}, errors.New("unused") })
	if res.Imported == nil || res.Failed == nil || res.Skipped == nil {
		t.Errorf("result has nil lists: %+v", res)
	}
}

func TestImportError(t *testing.T) {
	for _, c := range []struct {
		err  error
		want string
	}{
		{&os.PathError{Op: "open", Path: "/a/b.pdf", Err: os.ErrNotExist}, "文件不存在"},
		{&os.PathError{Op: "open", Path: "/a/b.pdf", Err: os.ErrPermission}, "没有读取权限"},
		{&os.PathError{Op: "write", Path: "/lib/x/paper.pdf", Err: errors.New("no space left on device")}, "no space left on device"},
		{errors.New("所选文件不是 PDF"), "所选文件不是 PDF"},
	} {
		if got := importError(c.err); got != c.want {
			t.Errorf("importError(%v) = %q, want %q", c.err, got, c.want)
		}
	}
}
