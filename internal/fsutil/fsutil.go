// Package fsutil copies and moves files without losing them: a copy is
// verified against its source before the source is removed.
package fsutil

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
)

// ErrConflict is returned when a file is moved onto a different file.
var ErrConflict = errors.New("目标位置已有内容不同的同名文件")

// ReplaceFile publishes a completed temporary file. On Windows a reader or
// antivirus scan may briefly deny replacement of the destination.
func ReplaceFile(tmp, dest string) error {
	for attempt := 0; ; attempt++ {
		err := os.Rename(tmp, dest)
		if runtime.GOOS != "windows" || attempt == 5 || (!errors.Is(err, syscall.Errno(5)) && !errors.Is(err, syscall.Errno(32))) {
			return err
		}
		time.Sleep((5 * time.Millisecond) << attempt)
	}
}

// CopyFile copies src to dest through a temporary file, synced to disk
// before it takes dest's name.
func CopyFile(src, dest string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	tmp := dest + ".tmp"
	out, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if err == nil {
		err = out.Sync()
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = ReplaceFile(tmp, dest)
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

func digest(path string) (int64, []byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, nil, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return n, h.Sum(nil), err
}

// SameContent reports whether two files hold the same bytes.
func SameContent(a, b string) (bool, error) {
	sa, err := os.Stat(a)
	if err != nil {
		return false, err
	}
	sb, err := os.Stat(b)
	if err != nil {
		return false, err
	}
	if sa.Size() != sb.Size() {
		return false, nil
	}
	_, da, err := digest(a)
	if err != nil {
		return false, err
	}
	_, db, err := digest(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(da, db), nil
}

// MoveFile moves src to dest by copying it, checking the copy and then
// removing src. When dest already holds the same bytes, src is just
// removed; when it holds others, ErrConflict is returned and both stay.
func MoveFile(src, dest string) error {
	if _, err := os.Stat(dest); err == nil {
		same, err := SameContent(src, dest)
		if err != nil {
			return err
		}
		if !same {
			return fmt.Errorf("%s：%w", dest, ErrConflict)
		}
		return os.Remove(src)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := CopyFile(src, dest); err != nil {
		return err
	}
	same, err := SameContent(src, dest)
	if err != nil || !same {
		_ = os.Remove(dest)
		if err == nil {
			err = fmt.Errorf("%s：复制后校验不一致", dest)
		}
		return err
	}
	return os.Remove(src)
}

// Skipped reports whether a copy leaves a file out: temporary files of
// writes in progress.
func Skipped(name string) bool { return strings.HasSuffix(name, ".tmp") }

// CopyTree copies the regular files under src into dest, which must not be
// inside src, and checks each copy against its source. It returns the
// copied files, relative to both, also when it fails part way, so the
// caller can remove them. progress, if not nil, is told the bytes copied.
func CopyTree(src, dest string, progress func(done, total int64)) ([]string, error) {
	var files []string
	var total int64
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() || Skipped(d.Name()) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		files = append(files, rel)
		total += info.Size()
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dest, 0o700); err != nil {
		return nil, err
	}
	var copied []string
	var done int64
	for _, rel := range files {
		from, to := filepath.Join(src, rel), filepath.Join(dest, rel)
		if _, err := os.Lstat(to); err == nil {
			return copied, fmt.Errorf("%s：目标位置已有同名文件", to)
		}
		if err := CopyFile(from, to); err != nil {
			return copied, err
		}
		copied = append(copied, rel)
		if st, err := os.Stat(to); err == nil {
			done += st.Size()
		}
		if progress != nil {
			progress(done, total)
		}
	}
	for _, rel := range copied {
		same, err := SameContent(filepath.Join(src, rel), filepath.Join(dest, rel))
		if err != nil {
			return copied, err
		}
		if !same {
			return copied, fmt.Errorf("%s：复制后校验不一致", filepath.Join(dest, rel))
		}
	}
	return copied, nil
}

// RemoveFiles removes the files under root, given relative to it, then
// the directories they leave empty, root included.
func RemoveFiles(root string, files []string) error {
	var errs []error
	dirs := map[string]bool{}
	for _, rel := range files {
		if err := os.Remove(filepath.Join(root, rel)); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
		for d := filepath.Dir(rel); d != "." && d != string(filepath.Separator); d = filepath.Dir(d) {
			dirs[d] = true
		}
	}
	list := make([]string, 0, len(dirs))
	for d := range dirs {
		list = append(list, d)
	}
	// Deepest first, so parents are empty by the time they are removed.
	slices.SortFunc(list, func(a, b string) int {
		return strings.Count(b, string(filepath.Separator)) - strings.Count(a, string(filepath.Separator))
	})
	for _, d := range list {
		removeIfEmpty(filepath.Join(root, d))
	}
	removeIfEmpty(root)
	return errors.Join(errs...)
}

// removeIfEmpty removes dir when nothing but Finder's .DS_Store is left.
func removeIfEmpty(dir string) {
	if !IsEmptyDir(dir) {
		return
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if desktopMetadata(e) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	_ = os.Remove(dir)
}

func desktopMetadata(e os.DirEntry) bool {
	return e.Type().IsRegular() && (e.Name() == ".DS_Store" || strings.EqualFold(e.Name(), "Thumbs.db") || strings.EqualFold(e.Name(), "desktop.ini"))
}

// IsEmptyDir reports whether dir is a directory holding nothing but
// Finder's .DS_Store.
func IsEmptyDir(dir string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		if !desktopMetadata(e) {
			return false
		}
	}
	return true
}

// Within reports whether path is dir or inside it. Both are cleaned and,
// where they exist, have their symbolic links resolved.
func Within(path, dir string) bool {
	p, d := resolve(path), resolve(dir)
	if p == d || (runtime.GOOS == "windows" && strings.EqualFold(p, d)) {
		return true
	}
	rel, err := filepath.Rel(d, p)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// resolve cleans path and resolves the symbolic links of the part of it
// that exists.
func resolve(path string) string {
	path = filepath.Clean(path)
	rest := ""
	for p := path; ; p = filepath.Dir(p) {
		if real, err := filepath.EvalSymlinks(p); err == nil {
			return filepath.Join(real, rest)
		}
		if filepath.Dir(p) == p {
			return path
		}
		rest = filepath.Join(filepath.Base(p), rest)
	}
}
