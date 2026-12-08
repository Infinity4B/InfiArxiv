package library

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"infiarxiv/internal/fsutil"
)

// This file is what syncing the library folder with another copy of it
// needs: the index's encoding, merging two versions of the index paper by
// paper, and holding the folder still while files in it are replaced.

// ValidID reports whether id can name a paper's folder.
func ValidID(id string) bool { return validID(id) }

// EncodeIndex encodes papers as library.json holds them: newest first, in
// an order that depends on the papers only, so equal indexes encode to
// equal bytes.
func EncodeIndex(papers []Paper) ([]byte, error) {
	list := slices.Clone(papers)
	for i := range list {
		// HasNotes and AnnotationCount are derived from disk, not stored in library.json.
		list[i].HasNotes = false
		list[i].AnnotationCount = 0
	}
	slices.SortFunc(list, func(a, b Paper) int {
		if c := b.AddedAt.Compare(a.AddedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
	return json.MarshalIndent(list, "", "  ")
}

// DecodeIndex reads library.json. Entries whose ID cannot name a folder
// are left out.
func DecodeIndex(data []byte) ([]Paper, error) {
	var list []Paper
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("文献库索引无法读取：%w", err)
	}
	out := list[:0]
	for _, p := range list {
		if !validID(p.ID) {
			continue
		}
		if p.Translations == nil {
			p.Translations = []Translation{}
		}
		out = append(out, p)
	}
	return out, nil
}

// Modified is when the paper last changed. Papers recorded by versions
// without ModifiedAt count as changed when added or last translated.
func (p Paper) Modified() time.Time {
	if !p.ModifiedAt.IsZero() {
		return p.ModifiedAt
	}
	t := p.AddedAt
	for _, tr := range p.Translations {
		if tr.CreatedAt.After(t) {
			t = tr.CreatedAt
		}
	}
	return t
}

// MergeIndex merges two versions of the index, paper by paper:
//
//   - a paper in one version only is kept;
//   - of a paper in both, the version modified last is kept (the remote
//     one when both were modified at the same time, so that every copy
//     merges alike), with the translations of both merged by language,
//     the latest of each language kept, and the latest opening and its
//     page;
//   - a paper in deleted, which maps IDs to when they were deleted, is
//     left out unless modified after it was deleted.
//
// The result is ordered by ID.
func MergeIndex(local, remote []Paper, deleted map[string]time.Time) []Paper {
	byID := map[string]Paper{}
	for _, p := range local {
		byID[p.ID] = p
	}
	for _, r := range remote {
		l, ok := byID[r.ID]
		if !ok {
			byID[r.ID] = r
			continue
		}
		byID[r.ID] = mergePaper(l, r)
	}
	out := make([]Paper, 0, len(byID))
	for id, p := range byID {
		if at, ok := deleted[id]; ok && !p.Modified().After(at) {
			continue
		}
		out = append(out, p)
	}
	slices.SortFunc(out, func(a, b Paper) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

func mergePaper(local, remote Paper) Paper {
	win, other := remote, local
	if local.Modified().After(remote.Modified()) {
		win, other = local, remote
	}
	out := clone(&win)
	if other.OpenedAt.After(out.OpenedAt) {
		out.OpenedAt, out.LastPage = other.OpenedAt, other.LastPage
	}
	// An index written by an earlier version lacks the page count, and
	// counts the same pages in the same version of the paper.
	if out.Pages == 0 && other.Version == win.Version {
		out.Pages = other.Pages
	}
	if other.Version != win.Version {
		// Translations of another version of the paper do not fit it.
		return out
	}
	for _, t := range other.Translations {
		i := slices.IndexFunc(out.Translations, func(x Translation) bool { return x.Language == t.Language })
		switch {
		case i < 0:
			out.Translations = append(out.Translations, t)
		case newerTranslation(t, out.Translations[i]):
			out.Translations[i] = t
		}
	}
	return out
}

// newerTranslation reports whether a is a later state of a translation
// than b: started later, or the same one further along.
func newerTranslation(a, b Translation) bool {
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.After(b.CreatedAt)
	}
	score := func(t Translation) int {
		n := 0
		if !t.Partial {
			n += 4
		}
		if t.File != "" {
			n += 2
		}
		if t.Bilingual != "" {
			n++
		}
		return n
	}
	if sa, sb := score(a), score(b); sa != sb {
		return sa > sb
	}
	return a.PDFVersion > b.PDFVersion
}

// Exclusive runs fn with the library folder held still: no file in it is
// written and the library does not move until fn returns. root is the
// folder. fn must not call the library's other methods that write.
func (l *Library) Exclusive(fn func(root string) error) error {
	l.files.Lock()
	defer l.files.Unlock()
	return fn(l.Root())
}

// Commit replaces the papers with those next returns for the current ones
// in the library folder root, and removes the folders of the papers it
// names in remove; when next fails, nothing changes. Translated PDFs
// the new papers name but their folders lack are forgotten, as when the
// library opens. It returns the papers before and after.
func (l *Library) Commit(next func(root string, current []Paper) (papers []Paper, remove []string, err error)) (before, after []Paper, err error) {
	l.files.Lock()
	defer l.files.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, p := range l.papers {
		// Keep derived fields in the before snapshot symmetric with the after
		// snapshot. They are not persisted in library.json, but diff consumers
		// compare the returned Paper values.
		before = append(before, l.clonePaper(p))
	}
	list, remove, err := next(l.Root(), slices.Clone(before))
	if err != nil {
		return before, before, err
	}
	papers := map[string]*Paper{}
	for _, p := range list {
		if !validID(p.ID) {
			continue
		}
		c := clone(&p)
		if c.Translations == nil {
			c.Translations = []Translation{}
		}
		papers[p.ID] = &c
	}
	dropMissingPDFs(l.Root(), papers)
	prev := l.papers
	l.papers = papers
	if err := l.saveLocked(); err != nil {
		l.papers = prev
		return before, before, err
	}
	var errs []error
	for _, id := range remove {
		if _, kept := papers[id]; kept || !validID(id) {
			continue
		}
		if err := os.RemoveAll(l.Dir(id)); err != nil {
			errs = append(errs, err)
		}
	}
	for _, p := range papers {
		after = append(after, l.clonePaper(p))
	}
	return before, after, errors.Join(errs...)
}

// UpdateRootFile replaces the file name beside the index, such as the
// category list, with what fn returns for its content, nil when it does
// not exist. The index and the file do not change meanwhile. When fn
// returns nil, the file is left as it is.
func (l *Library) UpdateRootFile(name string, fn func(data []byte) ([]byte, error)) error {
	if name != filepath.Base(name) || name == IndexFile || !filepath.IsLocal(name) {
		return errors.New("文件名无效")
	}
	l.files.Lock()
	defer l.files.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	path := filepath.Join(l.Root(), name)
	data, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err != nil {
		data = nil
	}
	out, err := fn(data)
	if err != nil || out == nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, out, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, path)
}
