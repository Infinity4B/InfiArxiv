package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/assistant"
	"infiarxiv/internal/engine"
	"infiarxiv/internal/fonts"
	"infiarxiv/internal/fsutil"
	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/store"
	"infiarxiv/internal/translate"
)

// TaskChanged is sent whenever a translation task changes.
var TaskChanged = mygo.NewEvent[translate.Task]("task:changed")

// PaperChanged is sent when a paper is added or changes.
var PaperChanged = mygo.NewEvent[library.Paper]("paper:changed")

// PaperRemoved is sent with the ID of a deleted paper.
var PaperRemoved = mygo.NewEvent[string]("paper:removed")

// DownloadProgress reports a paper's PDF download.
var DownloadProgress = mygo.NewEvent[DownloadInfo]("download:progress")

// TranslationSegments carries translated paragraphs as they arrive.
var TranslationSegments = mygo.NewEvent[SegmentsInfo]("translation:segments")

// OpenSettings asks the page to open the settings (the app menu's item).
var OpenSettings = mygo.NewEvent[string]("settings:open")

// LibraryMoving reports how far moving the library folder got, in bytes.
var LibraryMoving = mygo.NewEvent[MoveProgress]("library:moving")

// MoveProgress is how much of the library was copied to its new place.
type MoveProgress struct {
	Done  int64 `json:"done"`
	Total int64 `json:"total"`
}

// SegmentsInfo is a group of translated paragraphs of a paper.
type SegmentsInfo struct {
	PaperID  string           `json:"paperId"`
	Language string           `json:"language"`
	Items    []engine.Segment `json:"items"`
}

// DownloadInfo is how far a paper's download got.
type DownloadInfo struct {
	ArxivID string `json:"arxivId"`
	Done    int64  `json:"done"`
	Total   int64  `json:"total"`
}

// ---------------------------------------------------------------- settings

// SettingsService configures model services, translation and questions.
type SettingsService struct{}

// Preset is a well-known model service.
type Preset struct {
	Name    string     `json:"name"`
	Format  llm.Format `json:"format"`
	BaseURL string     `json:"baseURL"`
	Hint    string     `json:"hint"`
	// Model is the model recommended to start with: fast and cheap enough
	// to translate with, and to ask with until another is chosen. Empty
	// where it depends on the user, as for local models.
	Model string `json:"model"`
}

// Language is a translation target.
type Language struct {
	Tag  string `json:"tag"`
	Name string `json:"name"`
}

// Get returns the settings. API keys are not included.
func (SettingsService) Get() (store.Settings, error) {
	c, err := app.get()
	if err != nil {
		return store.Settings{}, err
	}
	return c.settings.Get(), nil
}

// SaveProvider adds or updates a provider. A non-empty key replaces the
// saved key; clearKey deletes it.
func (SettingsService) SaveProvider(p store.Provider, key string, clearKey bool) (store.Provider, error) {
	c, err := app.get()
	if err != nil {
		return store.Provider{}, err
	}
	return c.settings.SaveProvider(p, key, clearKey)
}

// DeleteProvider removes a provider and its key.
func (SettingsService) DeleteProvider(id string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.settings.DeleteProvider(id)
}

// SaveTranslation saves the translation settings.
func (SettingsService) SaveTranslation(t store.TranslationSettings) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	if !contains(llm.ThinkingModes, t.ThinkingMode) {
		return errors.New("思考模式无效")
	}
	if (t.SourceLanguage != "auto" && !validLanguage(t.SourceLanguage)) || !validLanguage(t.TargetLanguage) {
		return errors.New("语言标签无效")
	}
	return c.settings.SaveTranslation(t)
}

// SaveAsk saves the question settings.
func (SettingsService) SaveAsk(a store.AskSettings) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	if a.ThinkingMode != "" && !contains(llm.ThinkingModes, a.ThinkingMode) {
		return errors.New("思考模式无效")
	}
	return c.settings.SaveAsk(a)
}

// SaveAppearance saves the theme and the font of translations, and puts
// the theme in force: the window, its page, and the native menus and
// dialogs follow it.
func (SettingsService) SaveAppearance(a store.AppearanceSettings) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	if err := c.settings.SaveAppearance(a); err != nil {
		return err
	}
	mygo.Theme.SetSource(themeSource(a.Theme))
	return nil
}

// themeSource is the appearance of a store theme.
func themeSource(theme string) mygo.ThemeSource {
	switch theme {
	case store.ThemeLight:
		return mygo.ThemeLight
	case store.ThemeDark:
		return mygo.ThemeDark
	}
	return mygo.ThemeSystem
}

// SaveAskModel makes a provider's model the default of new question
// threads; the assistant panel saves the model the user picks here.
func (SettingsService) SaveAskModel(providerID, model string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.settings.SaveAskModel(providerID, model)
}

// SavePrice sets what a provider's model costs per million tokens, to
// estimate what translations and answers cost. An empty price removes it.
func (SettingsService) SavePrice(providerID, model string, p llm.Price) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.settings.SavePrice(providerID, model, p)
}

// ListModels asks a provider for its models.
func (SettingsService) ListModels(ctx context.Context, providerID string) ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	ep, _, err := c.settings.Endpoint(providerID)
	if err != nil {
		return nil, err
	}
	return ep.ListModels(ctx)
}

// TestModel sends a short request to check the provider, key and model,
// and returns the model's reply.
func (SettingsService) TestModel(ctx context.Context, providerID, model string) (string, error) {
	c, err := app.get()
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(model) == "" {
		return "", errors.New("请先填写模型名称")
	}
	ep, _, err := c.settings.Endpoint(providerID)
	if err != nil {
		return "", err
	}
	reply, err := ep.Ping(ctx, model)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(reply), nil
}

// Presets lists well-known services to start from, each with the model
// recommended for it, which the settings fill in and the user may change.
func (SettingsService) Presets() []Preset {
	return []Preset{
		{Name: "OpenAI", Format: llm.FormatOpenAI, BaseURL: "https://api.openai.com/v1", Model: "gpt-5.1"},
		{Name: "Anthropic", Format: llm.FormatAnthropic, BaseURL: "https://api.anthropic.com", Model: "claude-haiku-5-5"},
		{Name: "DeepSeek", Format: llm.FormatOpenAI, BaseURL: "https://api.deepseek.com/v1", Hint: "翻译推荐，性价比高", Model: "deepseek-v4-flash"},
		{Name: "阿里云百炼", Format: llm.FormatOpenAI, BaseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", Hint: "Qwen 系列", Model: "qwen-plus"},
		{Name: "硅基流动", Format: llm.FormatOpenAI, BaseURL: "https://api.siliconflow.cn/v1", Model: "Pro/deepseek-ai/DeepSeek-V3.2"},
		{Name: "智谱", Format: llm.FormatOpenAI, BaseURL: "https://open.bigmodel.cn/api/paas/v4", Model: "glm-5.2"},
		{Name: "Moonshot", Format: llm.FormatOpenAI, BaseURL: "https://api.moonshot.cn/v1", Model: "kimi-k2.6"},
		{Name: "火山引擎", Format: llm.FormatOpenAI, BaseURL: "https://ark.cn-beijing.volces.com/api/v3", Model: "doubao-seed-2-1-pro-260915"},
		{Name: "Gemini", Format: llm.FormatOpenAI, BaseURL: "https://generativelanguage.googleapis.com/v1beta/openai", Model: "gemini-2.5-flash"},
		{Name: "OpenRouter", Format: llm.FormatOpenAI, BaseURL: "https://openrouter.ai/api/v1", Model: "google/gemini-2.5-flash"},
		{Name: "Ollama（本地）", Format: llm.FormatOpenAI, BaseURL: "http://localhost:11434/v1", Hint: "本地模型无需 API Key"},
	}
}

// Languages lists the translation targets.
func (SettingsService) Languages() []Language {
	return []Language{
		{"zh-Hans", "简体中文"}, {"zh-Hant", "繁體中文"}, {"en", "English"}, {"ja", "日本語"}, {"ko", "한국어"},
		{"fr", "Français"}, {"de", "Deutsch"}, {"es", "Español"}, {"it", "Italiano"}, {"pt-BR", "Português (Brasil)"},
		{"pt-PT", "Português (Portugal)"}, {"ru", "Русский"}, {"tr", "Türkçe"}, {"vi", "Tiếng Việt"},
		{"id", "Bahasa Indonesia"}, {"ms", "Bahasa Melayu"}, {"fil", "Filipino"}, {"pl", "Polski"}, {"ar", "العربية"},
	}
}

// AppVersion returns the application version from the packaged bundle, or an
// empty string when running unbundled during development.
func (SettingsService) AppVersion() string {
	return mygo.App.Version()
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// ----------------------------------------------------------------- library

// LibraryService manages the papers on disk.
type LibraryService struct {
	mu          sync.Mutex
	downloading map[string]bool
	relocating  bool
}

// libraryService is the bound LibraryService, which syncing asks whether
// the library is moving.
var libraryService = &LibraryService{}

func (s *LibraryService) isRelocating() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.relocating
}

// List returns the papers, most recent first.
func (*LibraryService) List() ([]library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.lib.List(), nil
}

// Get returns a paper.
func (*LibraryService) Get(id string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	return c.lib.Get(id)
}

// AddArxiv downloads an arXiv paper into the library. Papers already there
// are returned as they are unless a newer version is requested.
func (s *LibraryService) AddArxiv(ctx context.Context, meta arxiv.Paper) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	if id, _, ok := arxiv.ParseID(meta.ID); !ok || id != meta.ID {
		return library.Paper{}, errors.New("论文 ID 无效")
	}
	id := library.IDForArxiv(meta.ID)
	if p, err := c.lib.Get(id); err == nil && (meta.Version == "" || p.Version == meta.Version) {
		return p, nil
	}
	s.mu.Lock()
	if s.downloading == nil {
		s.downloading = map[string]bool{}
	}
	if s.downloading[meta.ID] {
		s.mu.Unlock()
		return library.Paper{}, errors.New("这篇论文正在下载")
	}
	s.downloading[meta.ID] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.downloading, meta.ID)
		s.mu.Unlock()
	}()
	if meta.Title == "" {
		full, err := arxiv.Get(ctx, meta.ID+meta.Version)
		if err != nil {
			return library.Paper{}, err
		}
		meta = full
	}
	tmp, err := os.MkdirTemp("", "infiarxiv-dl-")
	if err != nil {
		return library.Paper{}, err
	}
	defer os.RemoveAll(tmp)
	dest := filepath.Join(tmp, "paper.pdf")
	err = arxiv.Download(ctx, meta.PDFURL, dest, func(done, total int64) {
		_ = DownloadProgress.Broadcast(DownloadInfo{ArxivID: meta.ID, Done: done, Total: total})
	})
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.AddArxiv(meta, dest)
	if err != nil {
		return library.Paper{}, err
	}
	_ = PaperChanged.Broadcast(p)
	return p, nil
}

// ImportResult is how importing a set of files went, file by file, so the
// page can tell which papers came in even when others did not.
type ImportResult struct {
	// Imported are the papers added, in the order of their files.
	Imported []library.Paper `json:"imported"`
	// Failed are the PDFs that could not be added, with why.
	Failed []ImportFailure `json:"failed"`
	// Skipped are the names of the files left out for not being PDFs,
	// such as other files or folders dropped with them.
	Skipped []string `json:"skipped"`
}

// ImportFailure is a PDF that could not be imported.
type ImportFailure struct {
	Name  string `json:"name"`
	Error string `json:"error"`
}

// Import asks for local PDFs and copies them into the library.
func (*LibraryService) Import(ctx context.Context) (ImportResult, error) {
	c, err := app.get()
	if err != nil {
		return ImportResult{}, err
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:   mygo.CallerWindow(ctx),
		Title:    "导入 PDF",
		Filters:  []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}}},
		Multiple: true,
	})
	if err != nil {
		return ImportResult{}, err
	}
	return importPaths(c, paths), nil
}

// ImportPaths copies the PDFs at paths, such as dropped files, into the
// library; the other files are skipped and named in the result.
func (*LibraryService) ImportPaths(paths []string) (ImportResult, error) {
	c, err := app.get()
	if err != nil {
		return ImportResult{}, err
	}
	return importPaths(c, paths), nil
}

func importPaths(c *core, paths []string) ImportResult {
	return importFiles(paths, func(path string) (library.Paper, error) {
		p, err := c.lib.Import(path)
		if err == nil {
			_ = PaperChanged.Broadcast(p)
		}
		return p, err
	})
}

// importFiles adds each PDF of paths with add, noting what became of every
// file.
func importFiles(paths []string, add func(path string) (library.Paper, error)) ImportResult {
	res := ImportResult{Imported: []library.Paper{}, Failed: []ImportFailure{}, Skipped: []string{}}
	for _, path := range paths {
		name := filepath.Base(path)
		if !strings.EqualFold(filepath.Ext(path), ".pdf") {
			res.Skipped = append(res.Skipped, name)
			continue
		}
		p, err := add(path)
		if err != nil {
			res.Failed = append(res.Failed, ImportFailure{Name: name, Error: importError(err)})
			continue
		}
		res.Imported = append(res.Imported, p)
	}
	return res
}

// importError words why a file could not be imported, without its path,
// which the file's name already stands for.
func importError(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "文件不存在"
	case errors.Is(err, fs.ErrPermission):
		return "没有读取权限"
	}
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err.Error()
	}
	return err.Error()
}

// Delete asks, then removes a paper and its folder; its conversations
// stay unless the user also asks to remove them.
func (*LibraryService) Delete(ctx context.Context, id string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	p, err := c.lib.Get(id)
	if err != nil {
		return false, err
	}
	n, err := c.confirmDelete(ctx, []library.Paper{p})
	return n > 0, err
}

// DeleteMany asks once, naming how many papers and conversations go, then
// removes the papers, as Delete does each; papers no longer in the library
// are passed over. It returns how many were removed.
func (*LibraryService) DeleteMany(ctx context.Context, ids []string) (int, error) {
	c, err := app.get()
	if err != nil {
		return 0, err
	}
	ps := make([]library.Paper, 0, len(ids))
	seen := map[string]bool{}
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		if p, err := c.lib.Get(id); err == nil {
			ps = append(ps, p)
		}
	}
	if len(ps) == 0 {
		return 0, nil
	}
	return c.confirmDelete(ctx, ps)
}

// confirmDelete asks once whether to delete papers, and their
// conversations if they have any, then removes those papers.
func (c *core) confirmDelete(ctx context.Context, ps []library.Paper) (int, error) {
	threads := 0
	for _, p := range ps {
		threads += c.assistant.Count(p.ID)
	}
	q := deleteQuestion(ps, threads)
	opts := mygo.MessageOptions{
		Parent:             mygo.CallerWindow(ctx),
		Type:               mygo.MessageWarning,
		Message:            q.Message,
		Detail:             q.Detail,
		Buttons:            []string{"取消", "删除"},
		DestructiveButtons: []int{1},
		CheckboxLabel:      q.Checkbox,
	}
	res, err := mygo.Dialog.Message(opts)
	if err != nil || res.Button != 1 {
		return 0, err
	}
	syncing := c.settings.Get().Sync.URL != ""
	return removePapers(c.lib, c.assistant, ps, threads > 0 && res.CheckboxChecked, func(id string) {
		if syncing {
			// Deleted on the other computers too at the next sync.
			c.sync.m.NoteDeleted(id)
		}
		storage.RemovePaperFiles(c.paths, id)
		_ = PaperRemoved.Broadcast(id)
	}, c.queue)
}

// question is what the dialog asking to delete papers says.
type question struct {
	Message, Detail string
	// Checkbox is the label of the box that also deletes the papers'
	// conversations, or "" when they have none.
	Checkbox string
}

// deleteQuestion is what the dialog asking to delete papers says: which
// papers, a few of them by title, and how many conversations they have,
// which stay unless the box is checked.
func deleteQuestion(ps []library.Paper, threads int) question {
	if len(ps) == 1 {
		q := question{Message: "从文献库删除这篇论文？", Detail: ps[0].Title + "\n\n原文 PDF、译文和译文 PDF 会从文库文件夹中删除。"}
		if threads > 0 {
			q.Detail += fmt.Sprintf("\n\n这篇论文有 %d 个对话。不勾选下面的选项时，对话会保留，仍可在论文助手面板中查看。", threads)
			q.Checkbox = "同时删除这篇论文的对话"
		}
		return q
	}
	const shown = 5
	var titles []string
	for i, p := range ps {
		if i == shown {
			titles = append(titles, fmt.Sprintf("……等 %d 篇", len(ps)))
			break
		}
		titles = append(titles, "· "+p.Title)
	}
	q := question{
		Message: fmt.Sprintf("从文献库删除这 %d 篇论文？", len(ps)),
		Detail:  strings.Join(titles, "\n") + "\n\n它们的原文 PDF、译文和译文 PDF 会从文库文件夹中删除。",
	}
	if threads > 0 {
		q.Detail += fmt.Sprintf("\n\n这些论文共有 %d 个对话。不勾选下面的选项时，对话会保留，仍可在论文助手面板中查看。", threads)
		q.Checkbox = "同时删除这些论文的对话"
	}
	return q
}

// removePapers removes papers from the library, calling gone for each
// once it is out. Their conversations go too with dropThreads; otherwise
// they stay, named by the paper's title, as conversations of papers no
// longer in the library. A paper that fails does not stop the others; it
// returns how many were removed and what failed.
func removePapers(lib *library.Library, asst *assistant.Assistant, ps []library.Paper, dropThreads bool, gone func(id string), queues ...*translate.Queue) (int, error) {
	n := 0
	var errs []error
	for _, p := range ps {
		for _, q := range queues {
			if q != nil {
				q.CancelFor(p.ID)
			}
		}
		threads := asst.Count(p.ID)
		if threads > 0 && !dropThreads {
			// Named by the paper's title once the paper is gone.
			if err := asst.KeepTitle(p.ID, p.Title); err != nil {
				errs = append(errs, err)
				continue
			}
		}
		if err := lib.Delete(p.ID); err != nil {
			errs = append(errs, err)
			continue
		}
		n++
		if threads > 0 && dropThreads {
			if err := asst.DeleteAll(p.ID); err != nil {
				errs = append(errs, err)
			}
		}
		gone(p.ID)
	}
	return n, errors.Join(errs...)
}

// SetStarred stars or unstars a paper.
func (*LibraryService) SetStarred(id string, starred bool) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.Update(id, func(p *library.Paper) { p.Starred = starred })
	if err != nil {
		return p, err
	}
	// Every view showing the paper follows, as with the other changes.
	_ = PaperChanged.Broadcast(p)
	return p, nil
}

// Rename changes a paper's title.
func (*LibraryService) Rename(id, title string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := renamePaper(c.lib, id, title)
	if err != nil {
		return p, err
	}
	// The reader's title bar and the other views follow, as with starring.
	_ = PaperChanged.Broadcast(p)
	return p, nil
}

// UpdateMetadata updates a local paper's editable metadata (title, authors,
// published date/year, abstract).
func (*LibraryService) UpdateMetadata(id string, meta library.Metadata) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.UpdateMetadata(id, meta)
	if err != nil {
		return p, err
	}
	_ = PaperChanged.Broadcast(p)
	return p, nil
}

// LookupArxiv looks up a paper's metadata on arXiv by ID or URL.
func (*LibraryService) LookupArxiv(ctx context.Context, query string) (arxiv.Paper, error) {
	id, version, ok := arxiv.ParseID(query)
	if !ok {
		return arxiv.Paper{}, errors.New("无法识别有效的 arXiv 编号")
	}
	return arxiv.Get(ctx, id+version)
}

// RefreshArxiv fetches fresh metadata from arXiv for a paper that has an
// arXiv ID and updates the library record, keeping the existing PDF,
// translations, tags, and reading progress.
func (*LibraryService) RefreshArxiv(ctx context.Context, id string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.Get(id)
	if err != nil {
		return library.Paper{}, err
	}
	if p.ArxivID == "" {
		return library.Paper{}, errors.New("这篇论文没有 arXiv 编号")
	}
	meta, err := arxiv.Get(ctx, p.ArxivID+p.Version)
	if err != nil {
		return library.Paper{}, err
	}
	updated, err := c.lib.ApplyArxivMetadata(id, meta)
	if err != nil {
		return library.Paper{}, err
	}
	_ = PaperChanged.Broadcast(updated)
	return updated, nil
}

// ApplyArxiv overwrites a paper's metadata with the confirmed arXiv entry.
func (*LibraryService) ApplyArxiv(id string, meta arxiv.Paper) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	updated, err := c.lib.ApplyArxivMetadata(id, meta)
	if err != nil {
		return library.Paper{}, err
	}
	_ = PaperChanged.Broadcast(updated)
	return updated, nil
}

// renamePaper gives a paper of lib the title, its spaces and line breaks
// folded to single spaces, as a title pasted from a PDF has them.
func renamePaper(lib *library.Library, id, title string) (library.Paper, error) {
	title = strings.Join(strings.Fields(title), " ")
	if title == "" {
		return library.Paper{}, errors.New("标题不能为空")
	}
	return lib.Update(id, func(p *library.Paper) { p.Title = title })
}

// Opened records that a paper was opened, and on which page; pages is
// how many pages it has, 0 when not known.
func (*LibraryService) Opened(id string, page, pages int) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.lib.MarkOpened(id, page, pages)
}

// SaveText stores the page texts the viewer extracted, for questions.
// kind is "original" or "translated-<language>".
func (*LibraryService) SaveText(id, kind string, pages []string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.lib.SaveText(id, kind, pages)
}

// HasText reports whether the text of kind was stored.
func (*LibraryService) HasText(id, kind string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	return c.lib.HasText(id, kind), nil
}

// Reveal shows a paper's files in Finder or Explorer.
func (*LibraryService) Reveal(id, file string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	p, err := c.lib.Get(id)
	if err != nil {
		return err
	}
	if file == "" {
		file = p.File
	}
	mygo.Shell.ShowItemInFolder(filepath.Join(c.lib.Dir(id), filepath.Base(file)))
	return nil
}

// SaveAs copies a file of a paper to where the user picks, suggesting
// name. It reports whether the file was saved.
func (*LibraryService) SaveAs(ctx context.Context, id, file, name string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	if _, err := c.lib.Get(id); err != nil {
		return false, err
	}
	src := filepath.Join(c.lib.Dir(id), filepath.Base(file))
	data, err := os.ReadFile(src)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, errors.New("文件不存在")
		}
		return false, err
	}
	return savePDFBytesDialog(ctx, data, name)
}

// SaveBytesAs prompts the user for a destination and writes PDF bytes there.
// Used when exporting PDFs with embedded highlights without overwriting cached files.
func (*LibraryService) SaveBytesAs(ctx context.Context, data []byte, name string) (bool, error) {
	if len(data) < 5 || string(data[:5]) != "%PDF-" {
		return false, errors.New("生成的 PDF 无效")
	}
	return savePDFBytesDialog(ctx, data, name)
}

func savePDFBytesDialog(ctx context.Context, data []byte, name string) (bool, error) {
	name = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < 32 {
			return '_'
		}
		return r
	}, strings.TrimSpace(name))
	if r := []rune(name); len(r) > 120 {
		name = string(r[:120])
	}
	if !strings.HasSuffix(strings.ToLower(name), ".pdf") {
		name += ".pdf"
	}
	dest, err := mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent:      mygo.CallerWindow(ctx),
		Title:       "导出 PDF",
		DefaultPath: name,
		ButtonLabel: "存储",
		Filters:     []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}}},
	})
	if err != nil || dest == "" {
		return false, err
	}
	if err := os.WriteFile(dest, data, 0o644); err != nil {
		return false, err
	}
	mygo.Shell.ShowItemInFolder(dest)
	return true, nil
}

// LibraryLocation is where the library folder is.
type LibraryLocation struct {
	Path string `json:"path"`
	// Default is set when the library is in its default place, inside the
	// app's data folder, at DefaultPath.
	Default     bool   `json:"default"`
	DefaultPath string `json:"defaultPath"`
}

// LocationChange is what changing the library's place did: Result is
// "moved" when the library moved, "switched" when another library already
// there was opened instead, and "" when nothing changed.
type LocationChange struct {
	Location LibraryLocation `json:"location"`
	Result   string          `json:"result"`
}

func location(c *core) LibraryLocation {
	def := storage.DefaultLibrary(c.paths.Data)
	root := c.lib.Root()
	return LibraryLocation{Path: root, Default: sameDir(root, def), DefaultPath: def}
}

func sameDir(a, b string) bool { return fsutil.Within(a, b) && fsutil.Within(b, a) }

// Location returns where the library folder is.
func (*LibraryService) Location() (LibraryLocation, error) {
	c, err := app.get()
	if err != nil {
		return LibraryLocation{}, err
	}
	return location(c), nil
}

// RevealLibrary shows the library folder in Finder or Explorer.
func (*LibraryService) RevealLibrary() error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return mygo.Shell.OpenPath(c.lib.Root())
}

// ChooseLocation asks for a folder and moves the library there. A folder
// that holds a library already is switched to instead, leaving this one
// where it is; a folder holding other things gets the library in a
// folder of its own.
func (s *LibraryService) ChooseLocation(ctx context.Context) (LocationChange, error) {
	c, err := app.get()
	if err != nil {
		return LocationChange{}, err
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:            mygo.CallerWindow(ctx),
		Title:             "选择文库文件夹的位置",
		Message:           "选择一个空文件夹，或已有的 InfiArxiv 文库文件夹。选择其他文件夹时，会在其中新建“" + library.FolderName + "”文件夹。",
		ButtonLabel:       "选择",
		Directory:         true,
		CreateDirectories: true,
	})
	if err != nil || len(paths) == 0 {
		return LocationChange{Location: location(c)}, err
	}
	target, err := library.TargetIn(paths[0])
	if err != nil {
		return LocationChange{Location: location(c)}, err
	}
	return s.relocate(ctx, c, target)
}

// ResetLocation moves the library back to its default place, inside the
// app's data folder.
func (s *LibraryService) ResetLocation(ctx context.Context) (LocationChange, error) {
	c, err := app.get()
	if err != nil {
		return LocationChange{}, err
	}
	target, err := library.TargetAt(storage.DefaultLibrary(c.paths.Data))
	if err != nil {
		return LocationChange{Location: location(c)}, err
	}
	return s.relocate(ctx, c, target)
}

func (s *LibraryService) relocate(ctx context.Context, c *core, target library.Target) (LocationChange, error) {
	unchanged := LocationChange{Location: location(c)}
	src := c.lib.Root()
	if sameDir(src, target.Dir) {
		return unchanged, nil
	}
	s.mu.Lock()
	if s.relocating {
		s.mu.Unlock()
		return unchanged, errors.New("正在更改文库位置")
	}
	s.relocating = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.relocating = false
		s.mu.Unlock()
	}()
	if c.queue.Active() {
		return unchanged, errors.New("还有翻译任务在进行，请等任务结束或取消后再更改文库位置")
	}
	if c.sync.m.Running() {
		return unchanged, errors.New("正在同步文库，请等同步结束后再更改文库位置")
	}
	// The default place is recorded as "", so it follows the data folder.
	commit := func() error {
		dir := target.Dir
		if sameDir(dir, storage.DefaultLibrary(c.paths.Data)) {
			dir = ""
		}
		return c.settings.SaveLibraryDir(dir)
	}
	parent := mygo.CallerWindow(ctx)
	if target.Existing {
		res, err := mygo.Dialog.Message(mygo.MessageOptions{
			Parent:  parent,
			Type:    mygo.MessageInfo,
			Message: "这个文件夹中已有文库",
			Detail:  target.Dir + "\n\n切换后将显示这个文库中的论文。当前文库保留在原位置，不会被修改：\n" + src,
			Buttons: []string{"取消", "切换到这个文库"},
		})
		if err != nil || res.Button != 1 {
			return unchanged, err
		}
		// A library of an earlier version has its files put in place
		// first, as the one in use was at start.
		if err := storage.Migrate(c.paths.WithLibrary(target.Dir)); err != nil {
			log.Printf("storage: migration of %s incomplete: %v", target.Dir, err)
		}
		if err := c.lib.Switch(target.Dir, commit); err != nil {
			return unchanged, err
		}
		// Deletions belong to the library that was open when they were
		// recorded. A switched-in library must start with a clean sync base.
		c.sync.m.Forget()
		categoriesChanged(c)
		return LocationChange{Location: location(c), Result: "switched"}, nil
	}
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:  parent,
		Type:    mygo.MessageInfo,
		Message: "把文库移到新位置？",
		Detail: fmt.Sprintf("%s\n→ %s\n\n共 %d 篇论文。所有文件复制到新位置并逐一校验无误后，才会切换过去并删除原位置的文件；中途出错则保持原位置不变。",
			src, target.Dir, len(c.lib.List())),
		Buttons: []string{"取消", "移动"},
	})
	if err != nil || res.Button != 1 {
		return unchanged, err
	}
	var last time.Time
	progress := func(done, total int64) {
		if done < total && time.Since(last) < 100*time.Millisecond {
			return
		}
		last = time.Now()
		_ = LibraryMoving.Broadcast(MoveProgress{Done: done, Total: total})
	}
	if err := c.lib.Move(target.Dir, commit, progress); err != nil {
		return unchanged, fmt.Errorf("文库没有移动，仍在原位置：%w", err)
	}
	return LocationChange{Location: location(c), Result: "moved"}, nil
}

// OpenExternal opens an http(s) link in the browser.
func (*LibraryService) OpenExternal(url string) error {
	if !strings.HasPrefix(url, "https://") && !strings.HasPrefix(url, "http://") {
		return errors.New("只能打开网页链接")
	}
	return mygo.Shell.OpenExternal(url)
}

// ------------------------------------------------------------------- arxiv

// ArxivService searches arXiv.
type ArxivService struct{}

// Category is an arXiv subject to browse.
type Category struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Search finds papers: keywords, an arXiv ID or URL, or arXiv's field
// syntax such as "cat:cs.CL AND ti:translation".
func (ArxivService) Search(ctx context.Context, query string, start int, sort arxiv.SortBy) (arxiv.SearchResult, error) {
	return arxiv.Search(ctx, query, start, 30, sort)
}

// Categories lists common subjects for browsing the newest papers.
func (ArxivService) Categories() []Category {
	return []Category{
		{"cs.CL", "计算与语言"}, {"cs.LG", "机器学习"}, {"cs.AI", "人工智能"}, {"cs.CV", "计算机视觉"},
		{"cs.RO", "机器人"}, {"cs.IR", "信息检索"}, {"cs.CR", "密码与安全"}, {"cs.SE", "软件工程"},
		{"stat.ML", "统计机器学习"}, {"eess.AS", "音频与语音"}, {"quant-ph", "量子物理"}, {"math.OC", "优化与控制"},
	}
}

// -------------------------------------------------------------- translator

// TranslatorService queues and manages PDF translations.
type TranslatorService struct{}

func queue() (*translate.Queue, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.queue, nil
}

// LayoutVersion is the version of paragraph detection the backend accepts.
func (TranslatorService) LayoutVersion() int { return engine.LayoutVersion }

// HasLayout reports whether a paper's paragraphs were found with the
// current version.
func (TranslatorService) HasLayout(paperID string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	if !c.lib.Has(paperID) {
		return false, errors.New("文献库中没有这篇论文")
	}
	return engine.LoadLayout(c.lib.Dir(paperID)).Current(), nil
}

// SaveLayout stores the paragraphs the reader found in a paper.
func (TranslatorService) SaveLayout(paperID string, layout engine.Layout) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	if !c.lib.Has(paperID) {
		return errors.New("文献库中没有这篇论文")
	}
	return c.lib.Files(paperID, func(dir string) error { return engine.SaveLayout(dir, &layout) })
}

// ExportFonts are the fonts of exported PDFs, served as font://localhost/<name>.
type ExportFonts struct {
	SyntheticBold bool   `json:"syntheticBold"`
	Regular       string `json:"regular"`
	Bold          string `json:"bold"`
	// Symbols is the face for the symbols of formulas the others lack, or
	// "" when there is none.
	Symbols string `json:"symbols"`
}

// PrepareFonts readies the fonts the page embeds into translated PDFs set
// in font, one of store.TranslationFonts.
func (TranslatorService) PrepareFonts(font string) (ExportFonts, error) {
	c, err := app.get()
	if err != nil {
		return ExportFonts{}, err
	}
	if !slices.Contains(store.TranslationFonts, font) {
		return ExportFonts{}, errors.New("译文字体无效")
	}
	r, b, err := fonts.Prepare(c.fontsDir, exportFamily(font))
	if err != nil {
		return ExportFonts{}, err
	}
	return ExportFonts{SyntheticBold: fonts.NeedsSyntheticBold(r, b), Regular: r, Bold: b, Symbols: fonts.PrepareSymbols(c.fontsDir)}, nil
}

// exportFamily is the fonts package's family of a store font.
func exportFamily(font string) string {
	if font == store.FontHeiti {
		return fonts.Heiti
	}
	return fonts.Songti
}

// keptFont is the font of PDFs recorded with font: those made before the
// font could be chosen are in Songti.
func keptFont(font string) string {
	if font == "" {
		return store.FontSongti
	}
	return font
}

// SaveExport stores in the paper's folder the PDFs the page made of the
// translation into language created at createdAt, set in font: the
// translated PDF and, when not empty, the bilingual one. A bilingual PDF
// made earlier of the same translation is kept when none is given, if it
// is in the same font.
func (TranslatorService) SaveExport(paperID, language, createdAt, font string, translated, bilingual []byte) (library.Paper, error) {
	if !library.ValidID(paperID) || !validLanguage(language) {
		return library.Paper{}, errors.New("论文 ID 或语言标签无效")
	}
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	p, err := c.lib.Get(paperID)
	if err != nil {
		return library.Paper{}, err
	}
	tr := p.TranslationFor(language)
	if tr == nil || tr.Partial {
		return library.Paper{}, errors.New("这篇论文还没有完整的译文")
	}
	at, err := time.Parse(time.RFC3339Nano, createdAt)
	if err != nil || !at.Equal(tr.CreatedAt) {
		return library.Paper{}, library.ErrStale
	}
	if len(translated) < 5 || string(translated[:5]) != "%PDF-" || len(bilingual) > 0 && string(bilingual[:min(5, len(bilingual))]) != "%PDF-" {
		return library.Paper{}, errors.New("生成的 PDF 无效")
	}
	if !slices.Contains(store.TranslationFonts, font) {
		return library.Paper{}, errors.New("译文字体无效")
	}
	file, both := "translated."+language+".pdf", tr.Bilingual
	if keptFont(tr.PDFFont) != font || tr.PDFVersion != library.PDFExportVersion {
		// The bilingual PDF made earlier is in another font or from an older
		// export version: the record keeps one font and version for both.
		both = ""
	}
	var written []string
	err = c.lib.Files(paperID, func(dir string) error {
		write := func(name string, data []byte) error {
			tmp := filepath.Join(dir, name+".tmp")
			if err := os.WriteFile(tmp, data, 0o600); err != nil {
				return err
			}
			written = append(written, name)
			return fsutil.ReplaceFile(tmp, filepath.Join(dir, name))
		}
		if err := write(file, translated); err != nil {
			return err
		}
		if len(bilingual) > 0 {
			both = "bilingual." + language + ".pdf"
			return write(both, bilingual)
		}
		if both != "" {
			if _, err := os.Stat(filepath.Join(dir, filepath.Base(both))); err != nil {
				both = ""
			}
		}
		return nil
	})
	if err != nil {
		return library.Paper{}, err
	}
	paper, err := c.lib.SetPDFs(paperID, language, tr.CreatedAt, file, both, font)
	if errors.Is(err, library.ErrStale) {
		// The translation was redone meanwhile: these PDFs are of the old
		// one, and the page makes new ones when the new one is done.
		_ = c.lib.Files(paperID, func(dir string) error {
			if cur, err := c.lib.Get(paperID); err == nil {
				if t := cur.TranslationFor(language); t != nil && (t.File != "" || t.Bilingual != "") {
					return nil
				}
			}
			for _, name := range written {
				_ = os.Remove(filepath.Join(dir, name))
			}
			return nil
		})
	}
	if err == nil {
		_ = PaperChanged.Broadcast(paper)
	}
	return paper, err
}

// Paragraphs are a paper's paragraphs with their translations.
type Paragraphs struct {
	Pages    []engine.Page    `json:"pages"`
	Blocks   []engine.Block   `json:"blocks"`
	Items    []engine.Segment `json:"items"`
	Failed   []int            `json:"failed"`
	Complete bool             `json:"complete"`
	Appendix bool             `json:"appendix"`
}

// Paragraphs returns a paper's paragraphs and their translations into
// language.
func (TranslatorService) Paragraphs(paperID, language string) (Paragraphs, error) {
	if !library.ValidID(paperID) || !validLanguage(language) {
		return Paragraphs{}, errors.New("论文 ID 或语言标签无效")
	}
	c, err := app.get()
	if err != nil {
		return Paragraphs{}, err
	}
	dir := c.lib.Dir(paperID)
	l := engine.LoadLayout(dir)
	if l == nil {
		return Paragraphs{}, errors.New("这篇论文的段落数据已失效，请重新翻译")
	}
	doc := Paragraphs{Pages: l.Pages, Blocks: l.Blocks, Items: []engine.Segment{}, Failed: []int{}}
	if r := engine.LoadResult(dir, language); r != nil && r.LayoutHash == l.Hash() {
		for id, text := range r.Items {
			doc.Items = append(doc.Items, engine.Segment{ID: id, Text: text})
		}
		if r.Failed != nil {
			doc.Failed = r.Failed
		}
		doc.Complete = r.Complete
		doc.Appendix = r.Appendix
	}
	return doc, nil
}

var languageTag = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)

func validLanguage(language string) bool { return languageTag.MatchString(language) }

// Start queues a translation of a paper with the current settings,
// starting at page startPage, the one the reader shows (0: the first), and
// going round to the beginning after the last.
func (TranslatorService) Start(paperID string, startPage int) (translate.Task, error) {
	q, err := queue()
	if err != nil {
		return translate.Task{}, err
	}
	return q.Add(paperID, startPage)
}

// Estimate predicts the tokens and, with the translation model's price
// set, the cost of translating a paper with the current settings: all of
// it, or with resume only what its translation lacks, optionally including
// the appendix. It is zero until the reader has found the paper's
// paragraphs (SaveLayout).
func (TranslatorService) Estimate(paperID string, resume, appendix bool) (engine.Estimate, error) {
	q, err := queue()
	if err != nil {
		return engine.Estimate{}, err
	}
	return q.Estimate(paperID, resume, appendix)
}

// Tasks lists translation tasks, newest first.
func (TranslatorService) Tasks() ([]translate.Task, error) {
	q, err := queue()
	if err != nil {
		return []translate.Task{}, nil
	}
	return q.List(), nil
}

// Cancel stops a task.
func (TranslatorService) Cancel(id string) error {
	q, err := queue()
	if err != nil {
		return err
	}
	q.Cancel(id)
	return nil
}

// Retry queues a failed or cancelled task again.
func (TranslatorService) Retry(id string) error {
	q, err := queue()
	if err != nil {
		return err
	}
	return q.Retry(id)
}

// Resume translates only the paragraphs a paper's translation lacks, as
// 补译 and 继续翻译 do, whether or not the task that made it is still listed,
// from page startPage on (0: where the task started before).
func (TranslatorService) Resume(paperID string, startPage int) (translate.Task, error) {
	q, err := queue()
	if err != nil {
		return translate.Task{}, err
	}
	return q.Resume(paperID, startPage)
}

// TranslateAppendix translates the paper's appendix into the current target
// language, keeping any paragraphs already translated, from page startPage
// on (0: the first, or where a retried task started before). With no
// existing translation, it translates the whole paper including the appendix.
func (TranslatorService) TranslateAppendix(paperID string, startPage int) (translate.Task, error) {
	q, err := queue()
	if err != nil {
		return translate.Task{}, err
	}
	return q.TranslateAppendix(paperID, startPage)
}

// Remove deletes a finished task's record.
func (TranslatorService) Remove(id string) error {
	q, err := queue()
	if err != nil {
		return err
	}
	if err := q.Remove(id); err != nil {
		return err
	}
	notifier.forget(q.List())
	return nil
}

// ClearFinished deletes the records of finished tasks.
func (TranslatorService) ClearFinished() error {
	q, err := queue()
	if err != nil {
		return err
	}
	q.ClearFinished()
	notifier.forget(q.List())
	return nil
}

// RevealLog shows a paper's translation log in Finder, or the folder of
// the logs when the paper has none.
func (TranslatorService) RevealLog(paperID string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(c.paths.Logs, 0o700); err != nil {
		return err
	}
	if f := logTarget(c.paths.Logs, paperID); f != c.paths.Logs {
		mygo.Shell.ShowItemInFolder(f)
		return nil
	}
	return mygo.Shell.OpenPath(c.paths.Logs)
}

// --------------------------------------------------------------- assistant

// AssistantService answers questions about selected passages.
type AssistantService struct{}

// PromptPreview is what a question would send to the model.
type PromptPreview struct {
	System string `json:"system"`
	Prompt string `json:"prompt"`
	Chars  int    `json:"chars"`
}

func askOptions(a store.AskSettings) assistant.Options {
	return assistant.Options{AnswerLanguage: a.AnswerLanguage, ContextChars: a.ContextChars, CustomPrompt: a.CustomPrompt}
}

// Ask streams the answer to a question through deltas, and the reasoning the
// model shows before it, if it does, through reasoning, and returns the
// thread with the new turns. An answer that failed but was saved comes back
// in the thread, with its error, so the page can offer to retry it; an
// error means nothing was saved.
func (AssistantService) Ask(ctx context.Context, req assistant.Request, deltas, reasoning *mygo.Channel[string]) (assistant.Thread, error) {
	c, err := app.get()
	if err != nil {
		return assistant.Thread{}, err
	}
	s := c.settings.Get()
	a := s.Ask
	var thread *assistant.Thread
	if req.ThreadID != "" {
		t, err := c.assistant.Thread(req.PaperID, req.ThreadID)
		if err != nil {
			return assistant.Thread{}, err
		}
		thread = &t
	}
	m := assistant.ResolveModel(req, thread, assistant.Choice{ProviderID: a.ProviderID, Model: a.Model}, func(id string) bool {
		return slices.ContainsFunc(s.Providers, func(p store.Provider) bool { return p.ID == id })
	})
	ep, _, err := c.settings.Endpoint(m.ProviderID)
	if err != nil {
		return assistant.Thread{}, err
	}
	price := c.settings.Price(m.ProviderID, m.Model)
	t, err := c.assistant.Ask(ctx, ep, m, a.MaxTokens, a.ThinkingMode, price, askOptions(a), req, deltas.Send, func(s string) { _ = reasoning.Send(s) })
	if _, saved := errors.AsType[*assistant.SavedError](err); saved {
		return t, nil
	}
	return t, err
}

// Threads lists a paper's question threads, newest first.
func (AssistantService) Threads(paperID string) ([]assistant.Thread, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.assistant.Threads(paperID)
}

// Orphans lists the conversations of papers no longer in the library.
func (AssistantService) Orphans() ([]assistant.Conversation, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.assistant.Orphans()
}

// DeleteConversations asks, then removes all the threads of a paper no
// longer in the library. It reports whether they were removed.
func (AssistantService) DeleteConversations(ctx context.Context, paperID string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	n := c.assistant.Count(paperID)
	if n == 0 {
		return true, nil
	}
	title := paperID
	orphans, _ := c.assistant.Orphans()
	for _, o := range orphans {
		if o.PaperID == paperID && o.Title != "" {
			title = o.Title
		}
	}
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:             mygo.CallerWindow(ctx),
		Type:               mygo.MessageWarning,
		Message:            "删除这篇论文的全部对话？",
		Detail:             fmt.Sprintf("%s\n\n共 %d 个对话，删除后无法恢复。", title, n),
		Buttons:            []string{"取消", "删除"},
		DestructiveButtons: []int{1},
	})
	if err != nil || res.Button != 1 {
		return false, err
	}
	return true, c.assistant.DeleteAll(paperID)
}

// DeleteThread removes a thread.
func (AssistantService) DeleteThread(paperID, threadID string) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	return c.assistant.DeleteThread(paperID, threadID)
}

// Preview returns the prompt a new question would send, so the user can
// see exactly what context the model gets.
func (AssistantService) Preview(req assistant.Request) (PromptPreview, error) {
	c, err := app.get()
	if err != nil {
		return PromptPreview{}, err
	}
	sys, prompt, err := c.assistant.Preview(req, askOptions(c.settings.Get().Ask))
	if err != nil {
		return PromptPreview{}, err
	}
	return PromptPreview{System: sys, Prompt: prompt, Chars: len([]rune(sys)) + len([]rune(prompt))}, nil
}
