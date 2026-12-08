package library

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"infiarxiv/internal/fsutil"
)

// NoteFile is the filename of a paper's Markdown notes inside its folder.
// It lives at the top level of the paper folder so WebDAV sync picks it up.
const NoteFile = "notes.md"

// ErrNoteConflict is returned by SaveNote when notes.md on disk changed
// since the caller last read it (baseHash mismatch).
var ErrNoteConflict = errors.New("笔记已被外部程序或同步修改")

// NoteConflict represents a WebDAV sync conflict copy of notes.md.
type NoteConflict struct {
	Name       string    `json:"name"`
	ModifiedAt time.Time `json:"modifiedAt"`
	Text       string    `json:"text"`
}

// NoteData is the state of a paper's Markdown note and any sync conflict copies.
type NoteData struct {
	Text       string         `json:"text"`
	Hash       string         `json:"hash"`
	Exists     bool           `json:"exists"`
	ModifiedAt time.Time      `json:"modifiedAt,omitzero"`
	Conflicts  []NoteConflict `json:"conflicts"`
}

// ExportNoteResult describes the files written by ExportNote.
type ExportNoteResult struct {
	MarkdownPath string   `json:"markdownPath"`
	Images       []string `json:"images"`
}

var (
	noteImageNameRE = regexp.MustCompile(`^note-[0-9a-f]{12}\.(png|jpg|gif|webp)$`)
	noteImageRefRE  = regexp.MustCompile(`note-[0-9a-f]{12}\.(?:png|jpg|gif|webp)`)
	noteConflictRE  = regexp.MustCompile(`^notes \(冲突 [^/\\]+\)(?: \d+)?\.md$`)
)

// NoteHash returns the SHA-256 hex digest of raw note bytes.
func NoteHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// IsNoteImageName reports whether name matches note-<12hex>.<png|jpg|gif|webp>.
func IsNoteImageName(name string) bool {
	return noteImageNameRE.MatchString(name)
}

// IsNoteConflictName reports whether name is a WebDAV conflict copy of notes.md,
// formatted by davsync.ConflictName as "notes (冲突 ...).md".
func IsNoteConflictName(name string) bool {
	return noteConflictRE.MatchString(name)
}

// ExtractNoteImages returns all unique note image filenames referenced in markdown,
// preserving first-seen order.
func ExtractNoteImages(markdown string) []string {
	matches := noteImageRefRE.FindAllString(markdown, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

// NotePath returns the absolute path to a paper's notes.md file.
func (l *Library) NotePath(id string) string {
	return filepath.Join(l.Dir(id), NoteFile)
}

// HasNotes reports whether the paper currently has a non-empty notes.md file.
func (l *Library) HasNotes(id string) bool {
	if !validID(id) {
		return false
	}
	return l.hasNotes(id)
}

func (l *Library) hasNotes(id string) bool {
	info, err := os.Stat(filepath.Join(l.Dir(id), NoteFile))
	return err == nil && !info.IsDir() && info.Size() > 0
}

func readNoteInDir(dir string) (NoteData, error) {
	out := NoteData{Conflicts: []NoteConflict{}}
	path := filepath.Join(dir, NoteFile)
	data, err := os.ReadFile(path)
	if err == nil {
		out.Text = string(data)
		out.Hash = NoteHash(data)
		out.Exists = true
		if info, serr := os.Stat(path); serr == nil {
			out.ModifiedAt = info.ModTime()
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return NoteData{}, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return NoteData{}, err
	}
	for _, e := range entries {
		if e.IsDir() || !IsNoteConflictName(e.Name()) {
			continue
		}
		p := filepath.Join(dir, e.Name())
		b, rerr := os.ReadFile(p)
		if rerr != nil {
			continue
		}
		var mod time.Time
		if info, serr := e.Info(); serr == nil {
			mod = info.ModTime()
		}
		out.Conflicts = append(out.Conflicts, NoteConflict{
			Name:       e.Name(),
			ModifiedAt: mod,
			Text:       string(b),
		})
	}
	sort.Slice(out.Conflicts, func(i, j int) bool {
		if !out.Conflicts[i].ModifiedAt.Equal(out.Conflicts[j].ModifiedAt) {
			return out.Conflicts[i].ModifiedAt.After(out.Conflicts[j].ModifiedAt)
		}
		return out.Conflicts[i].Name < out.Conflicts[j].Name
	})
	return out, nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".infiarxiv-write-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(perm); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := fsutil.ReplaceFile(tmp, path); err != nil {
		return err
	}
	return nil
}

// Note reads a paper's Markdown note and any WebDAV conflict copies.
func (l *Library) Note(id string) (NoteData, error) {
	if !l.Has(id) {
		return NoteData{}, errors.New("文献库中没有这篇论文")
	}
	var out NoteData
	err := l.Files(id, func(dir string) error {
		var rerr error
		out, rerr = readNoteInDir(dir)
		return rerr
	})
	return out, err
}

// SaveNote writes a paper's Markdown note atomically, verifying that the
// current file's SHA-256 hex digest matches baseHash ("" when the file did
// not exist). On mismatch, SaveNote returns the current NoteData on disk and
// ErrNoteConflict without modifying the file. Saving an empty string removes
// notes.md so papers without notes do not keep an empty file.
func (l *Library) SaveNote(id, text, baseHash string) (NoteData, error) {
	if !l.Has(id) {
		return NoteData{}, errors.New("文献库中没有这篇论文")
	}
	l.noteMu.Lock()
	defer l.noteMu.Unlock()

	var result NoteData
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		cur, err := readNoteInDir(dir)
		if err != nil {
			return err
		}
		if cur.Hash != baseHash {
			result = cur
			return ErrNoteConflict
		}
		path := filepath.Join(dir, NoteFile)
		if text == "" {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		} else {
			if err := writeFileAtomic(path, []byte(text), 0o600); err != nil {
				return err
			}
		}
		result, err = readNoteInDir(dir)
		return err
	})
	return result, err
}

// AppendNote appends chunk to the end of a paper's notes.md atomically.
// If the existing note is non-empty, chunk is separated by a blank line.
func (l *Library) AppendNote(id, chunk string) (NoteData, error) {
	if !l.Has(id) {
		return NoteData{}, errors.New("文献库中没有这篇论文")
	}
	chunk = strings.TrimLeft(chunk, "\r\n")
	if strings.TrimSpace(chunk) == "" {
		return NoteData{}, errors.New("追加的笔记内容不能为空")
	}
	l.noteMu.Lock()
	defer l.noteMu.Unlock()

	var result NoteData
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		cur, err := readNoteInDir(dir)
		if err != nil {
			return err
		}
		var combined string
		if strings.TrimSpace(cur.Text) == "" {
			combined = chunk
		} else {
			existing := strings.TrimRight(cur.Text, "\r\n")
			combined = existing + "\n\n" + chunk
		}
		if !strings.HasSuffix(combined, "\n") {
			combined += "\n"
		}
		if err := writeFileAtomic(filepath.Join(dir, NoteFile), []byte(combined), 0o600); err != nil {
			return err
		}
		result, err = readNoteInDir(dir)
		return err
	})
	return result, err
}

func noteImageExt(mime string, data []byte) (string, error) {
	m := strings.ToLower(strings.TrimSpace(mime))
	if i := strings.IndexByte(m, ';'); i >= 0 {
		m = strings.TrimSpace(m[:i])
	}
	if m == "" && len(data) > 0 {
		m = strings.ToLower(http.DetectContentType(data))
	}
	switch m {
	case "image/png":
		return ".png", nil
	case "image/jpeg", "image/jpg":
		return ".jpg", nil
	case "image/gif":
		return ".gif", nil
	case "image/webp":
		return ".webp", nil
	default:
		return "", fmt.Errorf("不支持的图片格式：%s（仅支持 PNG、JPEG、GIF、WebP）", m)
	}
}

// maxNoteImageBytes caps a single note image at 50 MiB.
const maxNoteImageBytes = 50 << 20

// AddNoteImage stores an image at <library>/<id>/note-<sha256[:12]>.<ext>
// using atomic write + rename, returning its relative filename.
func (l *Library) AddNoteImage(id string, data []byte, mime string) (string, error) {
	if !l.Has(id) {
		return "", errors.New("文献库中没有这篇论文")
	}
	if len(data) == 0 {
		return "", errors.New("图片内容为空")
	}
	if len(data) > maxNoteImageBytes {
		return "", errors.New("图片文件过大（上限 50 MB）")
	}
	ext, err := noteImageExt(mime, data)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	name := fmt.Sprintf("note-%s%s", hex.EncodeToString(sum[:6]), ext)
	l.noteMu.Lock()
	defer l.noteMu.Unlock()

	err = l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		dest := filepath.Join(dir, name)
		if info, serr := os.Stat(dest); serr == nil && !info.IsDir() {
			return nil
		}
		return writeFileAtomic(dest, data, 0o600)
	})
	if err != nil {
		return "", err
	}
	return name, nil
}

// AddNoteImageFromPath reads an image file from disk and stores it via AddNoteImage.
func (l *Library) AddNoteImageFromPath(id, srcPath string) (string, error) {
	info, err := os.Stat(srcPath)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", errors.New("不能将文件夹作为图片插入")
	}
	if info.Size() > maxNoteImageBytes {
		return "", errors.New("图片文件过大（上限 50 MB）")
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return "", err
	}
	var mime string
	switch strings.ToLower(filepath.Ext(srcPath)) {
	case ".png":
		mime = "image/png"
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	case ".gif":
		mime = "image/gif"
	case ".webp":
		mime = "image/webp"
	}
	return l.AddNoteImage(id, data, mime)
}

// CleanUnusedNoteImages deletes note-<hash>.<ext> files in the paper folder
// that are not referenced in notes.md or any of its conflict copies.
func (l *Library) CleanUnusedNoteImages(id string) ([]string, error) {
	if !l.Has(id) {
		return nil, errors.New("文献库中没有这篇论文")
	}
	l.noteMu.Lock()
	defer l.noteMu.Unlock()

	var removed []string
	err := l.Files(id, func(dir string) error {
		if !l.Has(id) {
			return errors.New("文献库中没有这篇论文")
		}
		note, err := readNoteInDir(dir)
		if err != nil {
			return err
		}
		used := map[string]bool{}
		for _, img := range ExtractNoteImages(note.Text) {
			used[img] = true
		}
		for _, c := range note.Conflicts {
			for _, img := range ExtractNoteImages(c.Text) {
				used[img] = true
			}
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		for _, e := range entries {
			if e.IsDir() || !IsNoteImageName(e.Name()) {
				continue
			}
			if used[e.Name()] {
				continue
			}
			if err := os.Remove(filepath.Join(dir, e.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			removed = append(removed, e.Name())
		}
		slices.Sort(removed)
		return nil
	})
	if removed == nil {
		removed = []string{}
	}
	return removed, err
}

// DeleteNoteConflict removes a WebDAV conflict copy of notes.md.
func (l *Library) DeleteNoteConflict(id, name string) error {
	if !l.Has(id) {
		return errors.New("文献库中没有这篇论文")
	}
	if name != filepath.Base(name) || !IsNoteConflictName(name) {
		return errors.New("无效的冲突副本文件名")
	}
	l.noteMu.Lock()
	defer l.noteMu.Unlock()

	return l.Files(id, func(dir string) error {
		err := os.Remove(filepath.Join(dir, name))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	})
}

func safeNoteFileName(title, fallbackID string) string {
	s := strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`/\:*?"<>|`, r) {
			return ' '
		}
		return r
	}, title)
	s = strings.Join(strings.Fields(s), " ")
	s = strings.Trim(s, ". ")
	if s == "" {
		s = fallbackID
	}
	if utf8.RuneCountInString(s) > 120 {
		runes := []rune(s)
		s = strings.TrimSpace(string(runes[:120]))
	}
	return s + ".md"
}

// ExportNote writes <safeTitle>.md and all referenced note images to outDir.
func (l *Library) ExportNote(id, outDir string) (ExportNoteResult, error) {
	p, err := l.Get(id)
	if err != nil {
		return ExportNoteResult{}, err
	}
	if strings.TrimSpace(outDir) == "" {
		return ExportNoteResult{}, errors.New("请指定导出目录")
	}
	var res ExportNoteResult
	err = l.Files(id, func(dir string) error {
		note, err := readNoteInDir(dir)
		if err != nil {
			return err
		}
		if !note.Exists {
			return errors.New("这篇论文还没有笔记")
		}
		if err := os.MkdirAll(outDir, 0o755); err != nil {
			return err
		}
		mdPath := filepath.Join(outDir, safeNoteFileName(p.Title, p.ID))
		if err := writeFileAtomic(mdPath, []byte(note.Text), 0o644); err != nil {
			return err
		}
		res.MarkdownPath = mdPath
		res.Images = []string{}
		for _, img := range ExtractNoteImages(note.Text) {
			src := filepath.Join(dir, img)
			data, rerr := os.ReadFile(src)
			if rerr != nil {
				if errors.Is(rerr, os.ErrNotExist) {
					continue
				}
				return rerr
			}
			if err := writeFileAtomic(filepath.Join(outDir, img), data, 0o644); err != nil {
				return err
			}
			res.Images = append(res.Images, img)
		}
		return nil
	})
	return res, err
}

// NoteTexts returns the text of notes.md for every paper in the library that
// has a non-empty note, keyed by paper ID. Used by keyword search.
func (l *Library) NoteTexts() map[string]string {
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	ids := make([]string, 0, len(l.papers))
	for id := range l.papers {
		ids = append(ids, id)
	}
	l.mu.Unlock()

	out := make(map[string]string)
	for _, id := range ids {
		data, err := os.ReadFile(filepath.Join(l.Dir(id), NoteFile))
		if err == nil && len(data) > 0 {
			out[id] = string(data)
		}
	}
	return out
}
