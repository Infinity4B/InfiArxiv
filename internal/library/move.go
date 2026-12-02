package library

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"infiarxiv/internal/fsutil"
)

// FolderName is the name of the library folder made inside a folder that
// already holds other things.
const FolderName = "InfiArxiv Library"

// Target is where the library goes when the user picks a folder.
type Target struct {
	// Dir is the library folder.
	Dir string
	// Existing is set when Dir already holds a library, which can be
	// switched to instead.
	Existing bool
}

// IsLibrary reports whether dir holds a library.
func IsLibrary(dir string) bool {
	st, err := os.Stat(filepath.Join(dir, IndexFile))
	return err == nil && st.Mode().IsRegular()
}

// TargetIn tells where the library goes when the user picks the folder
// chosen: the folder itself when it holds a library or nothing, else a
// folder named FolderName inside it.
func TargetIn(chosen string) (Target, error) {
	if !filepath.IsAbs(chosen) {
		return Target{}, errors.New("请选择一个文件夹")
	}
	chosen = filepath.Clean(chosen)
	if t, ok := targetAt(chosen); ok {
		return t, nil
	}
	sub := filepath.Join(chosen, FolderName)
	if t, ok := targetAt(sub); ok {
		return t, nil
	}
	return Target{}, fmt.Errorf("“%s”中已有名为“%s”的文件夹，且不是文库", chosen, FolderName)
}

// TargetAt tells whether dir itself can take the library: it holds one
// already, or nothing.
func TargetAt(dir string) (Target, error) {
	if !filepath.IsAbs(dir) {
		return Target{}, errors.New("请选择一个文件夹")
	}
	if t, ok := targetAt(filepath.Clean(dir)); ok {
		return t, nil
	}
	return Target{}, fmt.Errorf("“%s”不是空文件夹，也不是文库", dir)
}

func targetAt(dir string) (Target, bool) {
	if IsLibrary(dir) {
		return Target{Dir: dir, Existing: true}, true
	}
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return Target{Dir: dir}, true
	}
	if fsutil.IsEmptyDir(dir) {
		return Target{Dir: dir}, true
	}
	return Target{}, false
}

// Move moves the library to the folder dest, which must be empty or not
// exist: every file is copied and checked against the original first.
// commit is then called, to record the new place; only when it succeeds
// does the library switch to dest and the original files go. On any
// failure the library stays where it was, and what was copied is removed.
// progress, if not nil, is told the bytes copied.
func (l *Library) Move(dest string, commit func() error, progress func(done, total int64)) error {
	l.files.Lock()
	src := l.Root()
	if err := checkMove(src, dest); err != nil {
		l.files.Unlock()
		return err
	}
	_, statErr := os.Stat(dest)
	created := errors.Is(statErr, os.ErrNotExist)
	copied, err := fsutil.CopyTree(src, dest, progress)
	if err == nil && !IsLibrary(dest) {
		err = errors.New("新位置缺少文献库索引")
	}
	if err == nil && commit != nil {
		err = commit()
	}
	if err != nil {
		_ = fsutil.RemoveFiles(dest, copied)
		if !created {
			// The folder was there before, empty: keep it.
			_ = os.MkdirAll(dest, 0o700)
		}
		l.files.Unlock()
		return err
	}
	l.root.Store(&dest)
	l.files.Unlock()
	// The copies are checked and in use; the originals can go. What fails
	// to go stays behind, which loses nothing.
	_ = fsutil.RemoveFiles(src, copied)
	return nil
}

func checkMove(src, dest string) error {
	if !filepath.IsAbs(dest) {
		return errors.New("新位置必须是完整路径")
	}
	if fsutil.Within(dest, src) {
		return errors.New("新位置不能在当前文库文件夹之内")
	}
	if fsutil.Within(src, dest) {
		return errors.New("新位置不能包含当前文库文件夹")
	}
	if st, err := os.Stat(dest); err == nil {
		if !st.IsDir() {
			return errors.New("新位置不是文件夹")
		}
		if !fsutil.IsEmptyDir(dest) {
			return errors.New("新位置的文件夹不是空的")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// Switch opens the library already in the folder dir in place of this one,
// which stays where it is. commit is called first, to record the new place;
// when it fails, nothing changes.
func (l *Library) Switch(dir string, commit func() error) error {
	if !IsLibrary(dir) {
		return errors.New("所选文件夹中没有文库")
	}
	papers, err := readIndex(dir)
	if err != nil {
		return err
	}
	l.files.Lock()
	defer l.files.Unlock()
	if commit != nil {
		if err := commit(); err != nil {
			return err
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.papers = papers
	l.annCacheMu.Lock()
	l.annCounts = nil
	l.annCacheMu.Unlock()
	l.root.Store(&dir)
	if dropMissingPDFs(dir, papers) {
		return l.saveLocked()
	}
	return nil
}
