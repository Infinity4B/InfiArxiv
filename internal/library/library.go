// Package library keeps the user's papers in the library folder: an index
// (library.json) and a folder per paper with its PDF, its translations as
// PDFs and the data needed to keep editing them. The folder holds nothing
// else, so it can be copied or synced as a whole; conversations and
// runtime files live in the app's data folder.
package library

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"infiarxiv/internal/fsutil"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/llm"
)

// PDFExportVersion changes when exported PDFs render differently (fonts,
// bold strokes), so cached PDFs made by an older renderer are remade on
// export. Kept in lockstep with PDF_EXPORT_VERSION in src/appearance.ts.
const PDFExportVersion = 2

// Translation is a translation of a paper's paragraphs into one language,
// shown over the original PDF.
type Translation struct {
	Language string `json:"language"`
	// Partial is set while the translation is not finished.
	Partial bool `json:"partial,omitempty"`
	// File is the translated PDF's name in the paper's folder, once made.
	File string `json:"file,omitempty"`
	// Bilingual is the bilingual PDF's name, once made.
	Bilingual string `json:"bilingual,omitempty"`
	// PDFFont is the font the PDFs were set in (store.TranslationFonts);
	// "" for those made before the font could be chosen, in Songti.
	PDFFont string `json:"pdfFont,omitempty"`
	// PDFVersion is the export rendering version the PDFs were built with
	// (PDFExportVersion); 0 for PDFs made before export versioning.
	PDFVersion int       `json:"pdfVersion,omitempty"`
	Review     bool      `json:"review"`
	Message    string    `json:"message"`
	Model      string    `json:"model"`
	CreatedAt  time.Time `json:"createdAt"`
	// Usage is the tokens the translation took, and its cost.
	Usage *llm.Totals `json:"usage,omitempty"`
}

// Paper is a paper in the library.
type Paper struct {
	ID         string    `json:"id"`
	ArxivID    string    `json:"arxivId,omitempty"`
	Version    string    `json:"version,omitempty"`
	Title      string    `json:"title"`
	Authors    []string  `json:"authors"`
	Abstract   string    `json:"abstract"`
	Categories []string  `json:"categories"`
	Published  string    `json:"published,omitempty"`
	AbsURL     string    `json:"absUrl,omitempty"`
	File       string    `json:"file"`
	Starred    bool      `json:"starred"`
	AddedAt    time.Time `json:"addedAt"`
	OpenedAt   time.Time `json:"openedAt,omitzero"`
	// ModifiedAt is when the paper last changed, other than being opened.
	// Syncing keeps the version of a paper changed last; indexes of earlier
	// versions lack it, see Modified.
	ModifiedAt time.Time `json:"modifiedAt,omitzero"`
	LastPage   int       `json:"lastPage,omitempty"`
	// Pages is the PDF's page count, noted when the paper is opened. Earlier
	// versions of the app neither write nor keep it: see mergePaper.
	Pages        int           `json:"pages,omitempty"`
	Translations []Translation `json:"translations"`
	// Tags are the library categories the paper is in, in no set order.
	Tags []string `json:"tags,omitempty"`
	// HasNotes reports whether the paper currently has a notes.md file.
	// It is computed from disk on read and omitted when writing library.json.
	HasNotes bool `json:"hasNotes,omitempty"`
	// AnnotationCount reports how many active annotations exist in annotations.json.
	// It is computed from disk on read and omitted when writing library.json.
	AnnotationCount int `json:"annotationCount,omitempty"`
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

// IndexFile is the name of the library's index in its folder.
const IndexFile = "library.json"

// Library is a folder of papers with an index.
type Library struct {
	// files is held for reading while files in the folder are written and
	// for writing while the library moves, so no write is lost on the way.
	// It is taken before mu, and never twice by one caller.
	files sync.RWMutex
	root  atomic.Pointer[string]

	mu     sync.Mutex
	papers map[string]*Paper
	// noteMu serializes note saves, appends, and image cleanups.
	noteMu sync.Mutex
	// annMu serializes annotation saves and deletes.
	annMu sync.Mutex

	// annCounts caches each paper's count of annotations by the size and
	// time of the annotations.json it was read from, so listing the library
	// reads only the files that changed, here or from outside (sync, the
	// CLI, another editor). annDecodes counts the files read, for tests.
	annCacheMu sync.Mutex
	annCounts  map[string]annCount
	annDecodes atomic.Int64
}

var renameFile = os.Rename

// Open loads the library in the folder root, creating it when absent.
func Open(root string) (*Library, error) {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	papers, err := readIndex(root)
	if err != nil {
		return nil, err
	}
	l := &Library{papers: papers}
	l.root.Store(&root)
	// A library is known by its index, also while it is empty.
	_, err = os.Stat(l.indexPath())
	if dropMissingPDFs(root, papers) || errors.Is(err, os.ErrNotExist) {
		l.mu.Lock()
		err = l.saveLocked()
		l.mu.Unlock()
		if err != nil {
			return nil, err
		}
	}
	return l, nil
}

func readIndex(root string) (map[string]*Paper, error) {
	papers := map[string]*Paper{}
	data, err := os.ReadFile(filepath.Join(root, IndexFile))
	if errors.Is(err, os.ErrNotExist) {
		return papers, nil
	}
	if err != nil {
		return nil, err
	}
	list, err := DecodeIndex(data)
	if err != nil {
		return nil, err
	}
	for i := range list {
		papers[list[i].ID] = &list[i]
	}
	return papers, nil
}

// dropMissingPDFs forgets the translated PDFs that are not in their
// paper's folder, deleted by hand or left out of a copy, so they are made
// again. It reports whether any was missing.
func dropMissingPDFs(root string, papers map[string]*Paper) bool {
	changed := false
	exists := func(id, name string) bool {
		_, err := os.Stat(filepath.Join(root, id, filepath.Base(name)))
		return err == nil
	}
	for _, p := range papers {
		for i := range p.Translations {
			t := &p.Translations[i]
			if t.File != "" && !exists(p.ID, t.File) {
				t.File, changed = "", true
			}
			if t.Bilingual != "" && !exists(p.ID, t.Bilingual) {
				t.Bilingual, changed = "", true
			}
		}
	}
	return changed
}

// Root is the library folder.
func (l *Library) Root() string { return *l.root.Load() }

func (l *Library) indexPath() string { return filepath.Join(l.Root(), IndexFile) }

// Dir is the folder of a paper's files.
func (l *Library) Dir(id string) string { return filepath.Join(l.Root(), id) }

// Files runs fn with the folder of a paper, while the library cannot move:
// writes to a paper's files go through it. fn must not call Files or the
// library's other writing methods.
func (l *Library) Files(id string, fn func(dir string) error) error {
	if !validID(id) {
		return errors.New("论文 ID 无效")
	}
	l.files.RLock()
	defer l.files.RUnlock()
	return fn(l.Dir(id))
}

// validID reports whether id can name a paper's folder.
func validID(id string) bool {
	return id != "" && id != "." && id != ".." && !unsafeID.MatchString(id) &&
		id != IndexFile && id != CategoriesFile && id != TagColorsFile
}

func (l *Library) saveLocked() error {
	list := make([]Paper, 0, len(l.papers))
	for _, p := range l.papers {
		list = append(list, *p)
	}
	data, err := EncodeIndex(list)
	if err != nil {
		return err
	}
	tmp := l.indexPath() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, l.indexPath())
}

func clone(p *Paper) Paper {
	c := *p
	c.Authors = slices.Clone(p.Authors)
	c.Categories = slices.Clone(p.Categories)
	c.Translations = slices.Clone(p.Translations)
	c.Tags = slices.Clone(p.Tags)
	return c
}

func (l *Library) clonePaper(p *Paper) Paper {
	c := clone(p)
	c.HasNotes = l.hasNotes(p.ID)
	c.AnnotationCount = l.annotationCount(p.ID)
	return c
}

// List returns the papers, most recently opened or added first, and of
// papers as recent, by ID. This is the app's default order, "最近阅读";
// the sidebar orders the papers itself, by the key the user chose
// (comparePapers in src/state.ts), and for this one the same: change both
// together.
func (l *Library) List() []Paper {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]Paper, 0, len(l.papers))
	for _, p := range l.papers {
		out = append(out, l.clonePaper(p))
	}
	recent := func(p Paper) time.Time {
		if p.OpenedAt.After(p.AddedAt) {
			return p.OpenedAt
		}
		return p.AddedAt
	}
	sort.Slice(out, func(i, j int) bool {
		if c := recent(out[i]).Compare(recent(out[j])); c != 0 {
			return c > 0
		}
		return out[i].ID < out[j].ID
	})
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
	return l.clonePaper(p), nil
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
	if strings.Contains(meta.ID, "/") || strings.Contains(meta.ID, "\\") {
		if id, _, ok := arxiv.ParseID(meta.ID); !ok || id != meta.ID {
			return Paper{}, errors.New("论文 ID 无效")
		}
	}
	id := IDForArxiv(meta.ID)
	if !validID(id) {
		return Paper{}, errors.New("论文 ID 无效")
	}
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
	if !validID(p.ID) {
		return Paper{}, errors.New("论文 ID 无效")
	}
	l.files.RLock()
	defer l.files.RUnlock()
	dir := l.Dir(p.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Paper{}, err
	}
	dest := filepath.Join(dir, p.File)
	if move {
		if err := renameFile(src, dest); err != nil {
			if copyErr := copyFileAtomic(src, dest); copyErr != nil {
				return Paper{}, fmt.Errorf("move %s: rename=%v; copy=%w", src, err, copyErr)
			}
			if removeErr := os.Remove(src); removeErr != nil {
				_ = os.Remove(dest)
				return Paper{}, fmt.Errorf("move %s: copied to %s but removing source failed: %w", src, dest, removeErr)
			}
		}
	} else if err := copyFile(src, dest); err != nil {
		return Paper{}, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if old, ok := l.papers[p.ID]; ok {
		// Re-adding keeps translations and preferences.
		p.Translations, p.Starred, p.AddedAt, p.OpenedAt, p.LastPage = old.Translations, old.Starred, old.AddedAt, old.OpenedAt, old.LastPage
		p.Tags = old.Tags
		if p.Version == old.Version {
			p.Pages = old.Pages
		}
		if p.Version != old.Version {
			// A new version invalidates translations and extracted text.
			p.Translations = []Translation{}
			_ = os.Remove(filepath.Join(dir, "text-original.json"))
		}
	}
	p.ModifiedAt = time.Now()
	l.papers[p.ID] = p
	return l.clonePaper(p), l.saveLocked()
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

func copyFileAtomic(src, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	f, err := os.CreateTemp(filepath.Dir(dest), ".infiarxiv-copy-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err = io.Copy(f, in); err != nil {
		f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, dest)
}

// Update changes a paper with fn and saves the library. The paper counts
// as modified.
func (l *Library) Update(id string, fn func(p *Paper)) (Paper, error) {
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	fn(p)
	p.ModifiedAt = time.Now()
	return l.clonePaper(p), l.saveLocked()
}

// Metadata is the editable bibliographic metadata of a paper.
type Metadata struct {
	Title     string   `json:"title"`
	Authors   []string `json:"authors"`
	Published string   `json:"published"`
	Abstract  string   `json:"abstract"`
}

// UpdateMetadata updates a paper's editable metadata (title, authors,
// published date/year, abstract) and marks it modified so syncing merges it.
func (l *Library) UpdateMetadata(id string, m Metadata) (Paper, error) {
	title := strings.Join(strings.Fields(m.Title), " ")
	if title == "" {
		return Paper{}, errors.New("标题不能为空")
	}
	authors := make([]string, 0, len(m.Authors))
	for _, a := range m.Authors {
		a = strings.Join(strings.Fields(a), " ")
		if a != "" {
			authors = append(authors, a)
		}
	}
	published := strings.TrimSpace(m.Published)
	abstract := strings.TrimSpace(m.Abstract)
	return l.Update(id, func(p *Paper) {
		p.Title = title
		p.Authors = authors
		p.Published = published
		p.Abstract = abstract
	})
}

// ApplyArxivMetadata updates a paper's bibliographic metadata from an arXiv
// entry, preserving its ID, PDF file, translations, tags, star, and reading
// progress.
func (l *Library) ApplyArxivMetadata(id string, meta arxiv.Paper) (Paper, error) {
	title := strings.Join(strings.Fields(meta.Title), " ")
	if title == "" {
		return Paper{}, errors.New("arXiv 元数据缺少标题")
	}
	authors := make([]string, 0, len(meta.Authors))
	for _, a := range meta.Authors {
		a = strings.Join(strings.Fields(a), " ")
		if a != "" {
			authors = append(authors, a)
		}
	}
	cats := make([]string, 0, len(meta.Categories))
	for _, c := range meta.Categories {
		c = strings.TrimSpace(c)
		if c != "" {
			cats = append(cats, c)
		}
	}
	return l.Update(id, func(p *Paper) {
		if meta.ID != "" {
			p.ArxivID = meta.ID
		}
		if meta.Version != "" {
			p.Version = meta.Version
		}
		p.Title = title
		p.Authors = authors
		p.Abstract = strings.TrimSpace(meta.Abstract)
		p.Categories = cats
		p.Published = strings.TrimSpace(meta.Published)
		if meta.AbsURL != "" {
			p.AbsURL = meta.AbsURL
		} else if p.ArxivID != "" {
			p.AbsURL = "https://arxiv.org/abs/" + p.ArxivID + p.Version
		}
	})
}

// MarkOpened records that a paper was opened, and on which page when page
// is above 0, and how many pages it has when pages is above 0. Opening does
// not count as modifying the paper: syncing keeps the latest opening of
// each paper apart from its other changes.
func (l *Library) MarkOpened(id string, page, pages int) error {
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return errors.New("文献库中没有这篇论文")
	}
	p.OpenedAt = time.Now()
	if page > 0 {
		p.LastPage = page
	}
	if pages > 0 {
		p.Pages = pages
	}
	return l.saveLocked()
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

// Delete removes a paper and its folder.
func (l *Library) Delete(id string) error {
	l.files.Lock()
	defer l.files.Unlock()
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
	return l.Files(id, func(dir string) error {
		return os.WriteFile(filepath.Join(dir, name), data, 0o600)
	})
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

// ErrStale is returned when PDFs were made of a translation that has since
// been replaced or restarted.
var ErrStale = errors.New("译文已更新，请重新生成 PDF")

// SetPDFs records the PDFs made of the translation into language created
// at createdAt: the translated PDF's file name and the bilingual one's,
// "" for none, and the font both were set in. It returns ErrStale when
// that translation is no longer the paper's finished one.
func (l *Library) SetPDFs(id, language string, createdAt time.Time, file, bilingual, font string) (Paper, error) {
	l.files.RLock()
	defer l.files.RUnlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	p, ok := l.papers[id]
	if !ok {
		return Paper{}, errors.New("文献库中没有这篇论文")
	}
	for i := range p.Translations {
		t := &p.Translations[i]
		if t.Language != language {
			continue
		}
		if t.Partial || !t.CreatedAt.Equal(createdAt) {
			return Paper{}, ErrStale
		}
		t.File, t.Bilingual, t.PDFFont, t.PDFVersion = file, bilingual, font, PDFExportVersion
		p.ModifiedAt = time.Now()
		return l.clonePaper(p), l.saveLocked()
	}
	return Paper{}, ErrStale
}
