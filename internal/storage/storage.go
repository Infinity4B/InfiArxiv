// Package storage lays out the app's files: the library folder, which holds
// only papers and their translations, and the app's data folder, which
// holds the rest. It also moves the files of earlier versions into place.
package storage

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/fsutil"
	"infiarxiv/internal/translate"
)

// Paths are where the app keeps its files.
type Paths struct {
	// Data is the app's data folder: settings, the task queue, the font
	// cache and the folders below.
	Data string
	// Library is the library folder.
	Library string
	// Conversations holds the question threads, <paperId>.json.
	Conversations string
	// Logs holds the translation logs, <paperId>.log.
	Logs string
}

// DefaultLibrary is the library folder when the user has not chosen one.
func DefaultLibrary(data string) string { return filepath.Join(data, "library") }

// New returns the paths in the data folder data, with the library in
// libraryDir, or in its default place when libraryDir is "".
func New(data, libraryDir string) Paths {
	if libraryDir == "" {
		libraryDir = DefaultLibrary(data)
	}
	return Paths{
		Data:          data,
		Library:       libraryDir,
		Conversations: filepath.Join(data, "conversations"),
		Logs:          filepath.Join(data, "logs", "translation"),
	}
}

// WithLibrary returns the paths with the library in the folder dir.
func (p Paths) WithLibrary(dir string) Paths {
	p.Library = dir
	return p
}

// Files of earlier versions kept in each paper's folder.
const (
	oldPapersDir = "papers"
	oldThreads   = "threads.json"
	oldLog       = "translation.log"
)

// Migrate moves the files of earlier versions into place:
//
//   - each paper's folder from <library>/papers/<id> up to <library>/<id>;
//   - its threads.json into <conversations>/<id>.json;
//   - its translation.log into <logs>/<id>.log.
//
// Nothing is removed before its copy is in place and checked, so stopping
// half way loses nothing, and running it again finishes the work: it is
// run at every start. Files it cannot move stay where they were and are
// reported in the error.
func Migrate(p Paths) error {
	var errs []error
	for _, dir := range []string{p.Library, p.Conversations, p.Logs} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	if err := flatten(p.Library); err != nil {
		errs = append(errs, err)
	}
	dirs, err := paperDirs(p.Library)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	for id, list := range dirs {
		for _, dir := range list {
			if err := moveThreads(filepath.Join(dir, oldThreads), assistant.ConversationFile(p.Conversations, id)); err != nil {
				errs = append(errs, fmt.Errorf("%s 的对话：%w", id, err))
			}
			if err := moveLog(filepath.Join(dir, oldLog), translate.LogFile(p.Logs, id)); err != nil {
				errs = append(errs, fmt.Errorf("%s 的翻译日志：%w", id, err))
			}
		}
	}
	return errors.Join(errs...)
}

// flatten moves <root>/papers/<id> to <root>/<id>. A folder is renamed
// whole, which on one volume is atomic; when the new place exists already
// its files are moved one by one, and any whose content differs from what
// is there stays in papers/.
func flatten(root string) error {
	old := filepath.Join(root, oldPapersDir)
	entries, err := os.ReadDir(old)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		src, dest := filepath.Join(old, e.Name()), filepath.Join(root, e.Name())
		if _, err := os.Lstat(dest); errors.Is(err, os.ErrNotExist) {
			if err := os.Rename(src, dest); err != nil {
				errs = append(errs, err)
			}
			continue
		}
		if err := mergeDir(src, dest); err != nil {
			errs = append(errs, err)
		}
	}
	// Only removed when empty, which is when everything moved.
	if fsutil.IsEmptyDir(old) {
		_ = os.Remove(filepath.Join(old, ".DS_Store"))
		_ = os.Remove(old)
	}
	return errors.Join(errs...)
}

// mergeDir moves the files of the folder src into dest, keeping files
// whose content differs from what dest has.
func mergeDir(src, dest string) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if !e.Type().IsRegular() || fsutil.Skipped(e.Name()) {
			continue
		}
		if err := fsutil.MoveFile(filepath.Join(src, e.Name()), filepath.Join(dest, e.Name())); err != nil {
			errs = append(errs, err)
		}
	}
	if fsutil.IsEmptyDir(src) {
		_ = os.Remove(filepath.Join(src, ".DS_Store"))
		_ = os.Remove(src)
	}
	return errors.Join(errs...)
}

// paperDirs finds the folders that may hold old files of each paper: its
// folder in the library, and one left in papers/ by an unfinished merge.
func paperDirs(root string) (map[string][]string, error) {
	out := map[string][]string{}
	for _, base := range []string{root, filepath.Join(root, oldPapersDir)} {
		entries, err := os.ReadDir(base)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if !e.IsDir() || base == root && e.Name() == oldPapersDir {
				continue
			}
			out[e.Name()] = append(out[e.Name()], filepath.Join(base, e.Name()))
		}
	}
	return out, nil
}

// moveThreads moves a paper's old threads.json into its conversation
// file, merging with threads already there.
func moveThreads(src, dest string) error {
	if _, err := os.Stat(src); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if _, err := os.Stat(dest); errors.Is(err, os.ErrNotExist) {
		return fsutil.MoveFile(src, dest)
	}
	return assistant.MergeInto(src, dest)
}

// moveLog moves a paper's old translation log, appending it to a log
// already in the new place, unless that log is its copy from a run that
// stopped before removing it.
func moveLog(src, dest string) error {
	if _, err := os.Stat(src); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if _, err := os.Stat(dest); errors.Is(err, os.ErrNotExist) {
		return fsutil.MoveFile(src, dest)
	}
	if same, err := fsutil.SameContent(src, dest); err == nil && same {
		return os.Remove(src)
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_APPEND, 0o600)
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
	if err != nil {
		return err
	}
	in.Close()
	return os.Remove(src)
}

// RemovePaperFiles removes what the data folder keeps of a deleted paper
// besides its conversations: its translation log.
func RemovePaperFiles(p Paths, paperID string) {
	_ = os.Remove(translate.LogFile(p.Logs, paperID))
}

// LibraryExists reports whether the library folder is there: a folder the
// user chose on a disk that is not connected is not.
func (p Paths) LibraryExists() bool {
	st, err := os.Stat(p.Library)
	return err == nil && st.IsDir()
}
