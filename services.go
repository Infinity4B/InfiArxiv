package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/assistant"
	"infiarxiv/internal/engine"
	"infiarxiv/internal/fonts"
	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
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

// Presets lists well-known services to start from.
func (SettingsService) Presets() []Preset {
	return []Preset{
		{"OpenAI", llm.FormatOpenAI, "https://api.openai.com/v1", ""},
		{"Anthropic", llm.FormatAnthropic, "https://api.anthropic.com", ""},
		{"DeepSeek", llm.FormatOpenAI, "https://api.deepseek.com/v1", "翻译推荐，性价比高"},
		{"阿里云百炼", llm.FormatOpenAI, "https://dashscope.aliyuncs.com/compatible-mode/v1", "Qwen 系列"},
		{"硅基流动", llm.FormatOpenAI, "https://api.siliconflow.cn/v1", ""},
		{"智谱", llm.FormatOpenAI, "https://open.bigmodel.cn/api/paas/v4", ""},
		{"Moonshot", llm.FormatOpenAI, "https://api.moonshot.cn/v1", ""},
		{"火山引擎", llm.FormatOpenAI, "https://ark.cn-beijing.volces.com/api/v3", ""},
		{"Gemini", llm.FormatOpenAI, "https://generativelanguage.googleapis.com/v1beta/openai", ""},
		{"OpenRouter", llm.FormatOpenAI, "https://openrouter.ai/api/v1", ""},
		{"Ollama（本地）", llm.FormatOpenAI, "http://localhost:11434/v1", "本地模型无需 API Key"},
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

// Import asks for local PDFs and copies them into the library.
func (*LibraryService) Import(ctx context.Context) ([]library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:   mygo.CallerWindow(ctx),
		Title:    "导入 PDF",
		Filters:  []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}}},
		Multiple: true,
	})
	if err != nil {
		return nil, err
	}
	return importPaths(c, paths)
}

// ImportPaths copies the PDFs at paths, such as dropped files, into the
// library.
func (*LibraryService) ImportPaths(paths []string) ([]library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return importPaths(c, paths)
}

func importPaths(c *core, paths []string) ([]library.Paper, error) {
	out := []library.Paper{}
	var errs []string
	for _, path := range paths {
		if !strings.EqualFold(filepath.Ext(path), ".pdf") {
			continue
		}
		p, err := c.lib.Import(path)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s：%v", filepath.Base(path), err))
			continue
		}
		_ = PaperChanged.Broadcast(p)
		out = append(out, p)
	}
	if len(errs) > 0 {
		return out, errors.New(strings.Join(errs, "；"))
	}
	return out, nil
}

// Delete removes a paper and all its files.
func (*LibraryService) Delete(ctx context.Context, id string) (bool, error) {
	c, err := app.get()
	if err != nil {
		return false, err
	}
	p, err := c.lib.Get(id)
	if err != nil {
		return false, err
	}
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:             mygo.CallerWindow(ctx),
		Type:               mygo.MessageWarning,
		Message:            "从文献库删除这篇论文？",
		Detail:             p.Title + "\n\nPDF、译文和提问记录都会被删除。",
		Buttons:            []string{"取消", "删除"},
		DestructiveButtons: []int{1},
	})
	if err != nil || res.Button != 1 {
		return false, err
	}
	if err := c.lib.Delete(id); err != nil {
		return false, err
	}
	_ = PaperRemoved.Broadcast(id)
	return true, nil
}

// SetStarred stars or unstars a paper.
func (*LibraryService) SetStarred(id string, starred bool) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	return c.lib.Update(id, func(p *library.Paper) { p.Starred = starred })
}

// Rename changes a paper's title.
func (*LibraryService) Rename(id, title string) (library.Paper, error) {
	c, err := app.get()
	if err != nil {
		return library.Paper{}, err
	}
	title = strings.TrimSpace(title)
	if title == "" {
		return library.Paper{}, errors.New("标题不能为空")
	}
	return c.lib.Update(id, func(p *library.Paper) { p.Title = title })
}

// Opened records that a paper was opened, and on which page.
func (*LibraryService) Opened(id string, page int) error {
	c, err := app.get()
	if err != nil {
		return err
	}
	_, err = c.lib.Update(id, func(p *library.Paper) {
		p.OpenedAt = time.Now()
		if page > 0 {
			p.LastPage = page
		}
	})
	return err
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
	if _, err := os.Stat(src); err != nil {
		return false, errors.New("文件不存在")
	}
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
		ButtonLabel: "导出",
		Filters:     []mygo.FileFilter{{Name: "PDF", Extensions: []string{"pdf"}}},
	})
	if err != nil || dest == "" {
		return false, err
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return false, err
	}
	if err := os.WriteFile(dest, data, 0o644); err != nil {
		return false, err
	}
	mygo.Shell.ShowItemInFolder(dest)
	return true, nil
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
	return engine.SaveLayout(c.lib.Dir(paperID), &layout)
}

// ExportFonts are the fonts of exported PDFs, served as font://localhost/<name>.
type ExportFonts struct {
	Regular string `json:"regular"`
	Bold    string `json:"bold"`
}

// PrepareFonts readies the fonts the page embeds into exported PDFs.
func (TranslatorService) PrepareFonts() (ExportFonts, error) {
	c, err := app.get()
	if err != nil {
		return ExportFonts{}, err
	}
	r, b, err := fonts.Prepare(c.fontsDir)
	return ExportFonts{Regular: r, Bold: b}, err
}

// SaveExport stores the PDFs the page made of a translation: the
// translated PDF and, when not empty, the bilingual one.
func (TranslatorService) SaveExport(paperID, language string, translated, bilingual []byte) (library.Paper, error) {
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
		return library.Paper{}, errors.New("这篇论文还没有可导出的译文")
	}
	if len(translated) < 5 || string(translated[:5]) != "%PDF-" || len(bilingual) > 0 && string(bilingual[:min(5, len(bilingual))]) != "%PDF-" {
		return library.Paper{}, errors.New("生成的 PDF 无效")
	}
	dir := c.lib.Dir(paperID)
	write := func(name string, data []byte) error {
		tmp := filepath.Join(dir, name+".tmp")
		if err := os.WriteFile(tmp, data, 0o600); err != nil {
			return err
		}
		return os.Rename(tmp, filepath.Join(dir, name))
	}
	next := *tr
	next.File = "translated." + language + ".pdf"
	if err := write(next.File, translated); err != nil {
		return library.Paper{}, err
	}
	next.Bilingual = ""
	if len(bilingual) > 0 {
		next.Bilingual = "bilingual." + language + ".pdf"
		if err := write(next.Bilingual, bilingual); err != nil {
			return library.Paper{}, err
		}
	}
	paper, err := c.lib.SetTranslation(paperID, next)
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
}

// Paragraphs returns a paper's paragraphs and their translations into
// language.
func (TranslatorService) Paragraphs(paperID, language string) (Paragraphs, error) {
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
	}
	return doc, nil
}

// Start queues a translation of a paper with the current settings.
func (TranslatorService) Start(paperID string) (translate.Task, error) {
	q, err := queue()
	if err != nil {
		return translate.Task{}, err
	}
	return q.Add(paperID)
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

// Remove deletes a finished task's record.
func (TranslatorService) Remove(id string) error {
	q, err := queue()
	if err != nil {
		return err
	}
	return q.Remove(id)
}

// ClearFinished deletes the records of finished tasks.
func (TranslatorService) ClearFinished() error {
	q, err := queue()
	if err != nil {
		return err
	}
	q.ClearFinished()
	return nil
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

// Ask streams the answer to a question through deltas and returns the
// thread with the new turns.
func (AssistantService) Ask(ctx context.Context, req assistant.Request, deltas *mygo.Channel[string]) (assistant.Thread, error) {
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
	return c.assistant.Ask(ctx, ep, m, a.MaxTokens, a.ThinkingMode, price, askOptions(a), req, deltas.Send)
}

// Threads lists a paper's question threads, newest first.
func (AssistantService) Threads(paperID string) ([]assistant.Thread, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.assistant.Threads(paperID)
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
