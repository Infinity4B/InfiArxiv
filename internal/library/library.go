// Package library keeps the user's papers on disk: their PDFs,
// translations, extracted text and question threads.
package library

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/llm"
)

// Translation is a translation of a paper's paragraphs into one language,
// shown over the original PDF.
type Translation struct {
	Language string `json:"language"`
	// Partial is set while the translation is not finished.
	Partial bool `json:"partial,omitempty"`
	// File is the translated PDF's name in the paper's directory, once
	// exported.
	File string `json:"file,omitempty"`
	// Bilingual is the bilingual PDF's name, once exported.
	Bilingual string    `json:"bilingual,omitempty"`
	Review    bool      `json:"review"`
	Message   string    `json:"message"`
	Model     string    `json:"model"`
	CreatedAt time.Time `json:"createdAt"`
	// Usage is the tokens the translation took, and its cost.
	Usage *llm.Totals `json:"usage,omitempty"`
}

// Paper is a paper in the library.
type Paper struct {
	ID           string        `json:"id"`
	ArxivID      string        `json:"arxivId,omitempty"`
	Version      string        `json:"version,omitempty"`
	Title        string        `json:"title"`
	Authors      []string      `json:"authors"`
	Abstract     string        `json:"abstract"`
	Categories   []string      `json:"categories"`
	Published    string        `json:"published,omitempty"`
	AbsURL       string        `json:"absUrl,omitempty"`
	File         string        `json:"file"`
	Starred      bool          `json:"starred"`
	AddedAt      time.Time     `json:"addedAt"`
	OpenedAt     time.Time     `json:"openedAt,omitzero"`
	LastPage     int           `json:"lastPage,omitempty"`
	Translations []Translation `json:"translations"`
}

// TranslationFor returns the translation into language, if any.
func (p Paper) TranslationFor(language string) *Translation {
	for i := range p.Translations {
		if p.Translations[i].Language == language {
			return &p.Translations[i]
		}
	}
	return nil
}

// Library is a directory of papers with an index.
type Library struct {
	root string

	mu     sync.Mutex
	papers map[string]*Paper
}

// Open loads the library in root.
func Open(root string) (*Library, error) {
	if err := os.MkdirAll(filepath.Join(root, "papers"), 0o700); err != nil {
		return nil, err
	}
	l := &Library{root: root, papers: map[string]*Paper{}}
	var list []*Paper
	data, err := os.ReadFile(l.indexPath())
	if err == nil {
		if err := json.Unmarshal(data, &list); err != nil {
			return nil, fmt.Errorf("文献库索引无法读取：%w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, p := range list {
		if p.Translations == nil {
			p.Translations = []Translation{}
		}
		l.papers[p.ID] = p
	}
	return l, nil
}

func (l *Library) indexPath() string { return filepath.Join(l.root, "library.json") }

// Dir is the directory of a paper's files.
func (l *Library) Dir(id string) string { return filepath.Join(l.root, "papers", id) }

// FilesRoot is the directory that holds every paper's directory.
func (l *Library) FilesRoot() string { return filepath.Join(l.root, "papers") }

func (l *Library) saveLocked() error {
	list := make([]*Paper, 0, len(l.papers))
	for _, p := range l.papers {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].AddedAt.After(list[j].AddedAt) })
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := l.indexPath() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, l.indexPath())
}

func clone(p *Paper) Paper {
	c := *p
	c.Authors = slices.Clone(p.Authors)
	c.Categories = slices.Clone(p.Categories)
	c.Translations = slices.Clone(p.Translations)
	return c
}

// List returns the papers, most recently opened or added first.
func (l *Library) List() []Paper {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]Paper, 0, len(l.papers))
	for _, p := range l.papers {
		out = append(out, clone(p))
	}
	recent := func(p Paper) time.Time {
		if p.OpenedAt.After(p.AddedAt) {
			return p.OpenedAt
		}
		return p.AddedAt
	}
	sort.Slice(out, func(i, j int) bool { return recent(out[i]).After(recent(out[j])) })
	return out
}

// Get returns a paper.
func (l *Library) Get(id string) (Paper, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	return clone(p), nil
}

var unsafeID = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// IDForArxiv is the library ID of an arXiv paper.
func IDForArxiv(arxivID string) string { return unsafeID.ReplaceAllString(arxivID, "_") }

// Has reports whether the library has a paper.
func (l *Library) Has(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, ok := l.papers[id]
	return ok
}

// AddArxiv records an arXiv paper whose PDF is already at pdfPath, moving
// the file into the library.
func (l *Library) AddArxiv(meta arxiv.Paper, pdfPath string) (Paper, error) {
	id := IDForArxiv(meta.ID)
	p := &Paper{
		ID: id, ArxivID: meta.ID, Version: meta.Version,
		Title: meta.Title, Authors: meta.Authors, Abstract: meta.Abstract,
		Categories: meta.Categories, Published: meta.Published, AbsURL: meta.AbsURL,
		File: "paper.pdf", AddedAt: time.Now(), Translations: []Translation{},
	}
	return l.add(p, pdfPath, true)
}

// Import copies a local PDF into the library.
func (l *Library) Import(path string) (Paper, error) {
	f, err := os.Open(path)
	if err != nil {
		return Paper{}, err
	}
	head := make([]byte, 5)
	_, _ = io.ReadFull(f, head)
	f.Close()
	if string(head) != "%PDF-" {
		return Paper{}, errors.New("所选文件不是 PDF")
	}
	b := make([]byte, 5)
	_, _ = rand.Read(b)
	title := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	p := &Paper{
		ID: "local-" + hex.EncodeToString(b), Title: title,
		Authors: []string{}, Categories: []string{},
		File: "paper.pdf", AddedAt: time.Now(), Translations: []Translation{},
	}
	return l.add(p, path, false)
}

func (l *Library) add(p *Paper, src string, move bool) (Paper, error) {
	dir := l.Dir(p.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Paper{}, err
	}
	dest := filepath.Join(dir, p.File)
	if move {
		if err := os.Rename(src, dest); err != nil {
			return Paper{}, err
		}
	} else if err := copyFile(src, dest); err != nil {
		return Paper{}, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if old, ok := l.papers[p.ID]; ok {
		// Re-adding keeps translations and preferences.
		p.Translations, p.Starred, p.AddedAt, p.OpenedAt, p.LastPage = old.Translations, old.Starred, old.AddedAt, old.OpenedAt, old.LastPage
		if p.Version != old.Version {
			// A new version invalidates translations and extracted text.
			p.Translations = []Translation{}
			_ = os.Remove(filepath.Join(dir, "text-original.json"))
		}
	}
	l.papers[p.ID] = p
	return clone(p), l.saveLocked()
}

func copyFile(src, dest string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Update changes a paper with fn and saves the library.
func (l *Library) Update(id string, fn func(p *Paper)) (Paper, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	fn(p)
	return clone(p), l.saveLocked()
}

// SetTranslation records a translation, replacing one of the same language.
func (l *Library) SetTranslation(id string, t Translation) (Paper, error) {
	return l.Update(id, func(p *Paper) {
		out := p.Translations[:0]
		for _, x := range p.Translations {
			if x.Language != t.Language {
				out = append(out, x)
			}
		}
		p.Translations = append(out, t)
	})
}

// Delete removes a paper and its files.
func (l *Library) Delete(id string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.papers[id]; !ok {
		return nil
	}
	delete(l.papers, id)
	if err := l.saveLocked(); err != nil {
		return err
	}
	return os.RemoveAll(l.Dir(id))
}

// TextKind names the extracted text of the original or a translation.
func textFile(kind string) (string, error) {
	if kind != "original" && !regexp.MustCompile(`^translated-[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`).MatchString(kind) {
		return "", errors.New("文本类型无效")
	}
	return "text-" + kind + ".json", nil
}

// SaveText stores the text of each page, extracted by the viewer.
func (l *Library) SaveText(id, kind string, pages []string) error {
	name, err := textFile(kind)
	if err != nil {
		return err
	}
	if !l.Has(id) {
		return errors.New("文献库中没有这篇论文")
	}
	data, err := json.Marshal(pages)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(l.Dir(id), name), data, 0o600)
}

// Text returns the stored page texts, or nil when there are none.
func (l *Library) Text(id, kind string) []string {
	name, err := textFile(kind)
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(l.Dir(id), name))
	if err != nil {
		return nil
	}
	var pages []string
	if json.Unmarshal(data, &pages) != nil {
		return nil
	}
	return pages
}

// HasText reports whether a paper's text of kind was stored.
func (l *Library) HasText(id, kind string) bool {
	name, err := textFile(kind)
	if err != nil {
		return false
	}
	_, err = os.Stat(filepath.Join(l.Dir(id), name))
	return err == nil
}
