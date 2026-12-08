// Package store keeps the app's settings, providers and API keys.
package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"infiarxiv/internal/fsutil"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"infiarxiv/internal/llm"
)

// Provider is a configured model service.
type Provider struct {
	ID      string     `json:"id"`
	Name    string     `json:"name"`
	Format  llm.Format `json:"format"`
	BaseURL string     `json:"baseURL"`
	// HasKey reports whether an API key is saved; the key itself never
	// leaves the backend.
	HasKey bool `json:"hasKey"`
}

// TranslationSettings choose the model and options of translation.
type TranslationSettings struct {
	ProviderID     string `json:"providerId"`
	Model          string `json:"model"`
	ThinkingMode   string `json:"thinkingMode"`
	SourceLanguage string `json:"sourceLanguage"`
	TargetLanguage string `json:"targetLanguage"`
	// BatchChars caps the source characters of one request, and
	// Concurrency how many run at once.
	BatchChars  int `json:"batchChars"`
	Concurrency int `json:"concurrency"`
	// References also translates the bibliography.
	References bool `json:"references"`
	// Appendix also translates the appendix.
	Appendix bool `json:"appendix"`
	// CustomPrompt is added to the translation instructions, e.g. a
	// glossary.
	CustomPrompt string `json:"customPrompt"`
}

// AskSettings choose the model and context of selection questions.
type AskSettings struct {
	ProviderID string `json:"providerId"`
	Model      string `json:"model"`
	// ThinkingMode is one of llm.ThinkingModes.
	ThinkingMode string `json:"thinkingMode"`
	// AnswerLanguage is the language of answers; "" follows the question.
	AnswerLanguage string `json:"answerLanguage"`
	MaxTokens      int    `json:"maxTokens"`
	// ContextChars caps how much of the paper's text goes with a question.
	ContextChars int `json:"contextChars"`
	// CustomPrompt is appended to the system prompt.
	CustomPrompt string `json:"customPrompt"`
}

// Settings are everything the user configures.
type Settings struct {
	Providers   []Provider          `json:"providers"`
	Translation TranslationSettings `json:"translation"`
	Ask         AskSettings         `json:"ask"`
	// Prices are what the user pays for each model of each provider,
	// keyed by PriceKey, to tell what a translation or an answer cost.
	Prices map[string]llm.Price `json:"prices"`
	// LibraryDir is the library folder the user chose; "" is the default,
	// inside the app's data folder.
	LibraryDir string `json:"libraryDir,omitempty"`
	// Sync configures syncing the library folder.
	Sync SyncSettings `json:"sync"`
	// Appearance is the app's theme and the font of translations.
	Appearance AppearanceSettings `json:"appearance"`
}

// AppearanceSettings choose how the app looks and behaves in the reader.
type AppearanceSettings struct {
	// Theme is one of Themes: follow the system, or always light or dark.
	Theme string `json:"theme"`
	// TranslationFont is one of TranslationFonts, the face translations
	// are set in, both in the reader and in exported PDFs.
	TranslationFont string `json:"translationFont"`
	// LinkPreview pops up a preview of an internal link's target on hover.
	LinkPreview bool `json:"linkPreview"`
	// AutoNoteHighlight automatically appends newly created highlights and
	// annotations to the paper's notes.md.
	AutoNoteHighlight bool `json:"autoNoteHighlight"`
}

// The themes, and the fonts translations may be set in.
const (
	ThemeSystem = "system"
	ThemeLight  = "light"
	ThemeDark   = "dark"

	FontSongti = "songti"
	FontHeiti  = "heiti"
)

var (
	// Themes are the values of AppearanceSettings.Theme.
	Themes = []string{ThemeSystem, ThemeLight, ThemeDark}
	// TranslationFonts are the values of AppearanceSettings.TranslationFont.
	TranslationFonts = []string{FontSongti, FontHeiti}
)

// PriceKey is the key of a provider's model in Settings.Prices. Provider
// IDs are hex, so the first slash ends one; model names may hold more.
func PriceKey(providerID, model string) string {
	return providerID + "/" + strings.TrimSpace(model)
}

// KeyStore keeps API keys out of the settings file.
type KeyStore interface {
	Get(name string) (string, error)
	Set(name, value string) error
	Delete(name string) error
}

// Store reads and writes settings.
type Store struct {
	path string
	keys KeyStore

	mu       sync.Mutex
	settings Settings
}

func defaults() Settings {
	return Settings{
		Providers: []Provider{},
		Translation: TranslationSettings{
			BatchChars:     6000,
			Concurrency:    1,
			ThinkingMode:   "auto",
			SourceLanguage: "auto",
			TargetLanguage: "zh-Hans",
		},
		// Questions keep the model's reasoning by default, as it helps
		// with explanations; the budget leaves room for it.
		Ask:  AskSettings{ThinkingMode: "service-default", MaxTokens: 8192, ContextChars: 60000},
		Sync: SyncSettings{Folder: DefaultSyncFolder, OnStart: true, OnQuit: true, Interval: 30},
		// Songti, which suits papers, as exported PDFs were set in before
		// the font could be chosen.
		Appearance: AppearanceSettings{Theme: ThemeSystem, TranslationFont: FontSongti, LinkPreview: true, AutoNoteHighlight: true},
	}
}

// Open loads settings from path, creating defaults when absent.
func Open(path string, keys KeyStore) (*Store, error) {
	s := &Store{path: path, keys: keys, settings: defaults()}
	data, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		if err := json.Unmarshal(data, &s.settings); err != nil {
			return nil, fmt.Errorf("设置文件无法读取：%w", err)
		}
	}
	s.normalize()
	return s, nil
}

func (s *Store) normalize() {
	d := defaults()
	st := &s.settings
	if st.Providers == nil {
		st.Providers = []Provider{}
	}
	if st.Prices == nil {
		st.Prices = map[string]llm.Price{}
	}
	if st.Translation.ThinkingMode == "" {
		st.Translation.ThinkingMode = d.Translation.ThinkingMode
	}
	if st.Translation.SourceLanguage == "" {
		st.Translation.SourceLanguage = d.Translation.SourceLanguage
	}
	if st.Translation.TargetLanguage == "" {
		st.Translation.TargetLanguage = d.Translation.TargetLanguage
	}
	if st.Translation.BatchChars <= 0 {
		st.Translation.BatchChars = d.Translation.BatchChars
	}
	st.Translation.BatchChars = min(max(st.Translation.BatchChars, 1000), 30000)
	if st.Translation.Concurrency <= 0 {
		st.Translation.Concurrency = d.Translation.Concurrency
	}
	st.Translation.Concurrency = min(st.Translation.Concurrency, 16)
	if st.Ask.ThinkingMode == "" {
		st.Ask.ThinkingMode = d.Ask.ThinkingMode
	}
	if st.Ask.MaxTokens <= 0 {
		st.Ask.MaxTokens = d.Ask.MaxTokens
	}
	if st.Ask.ContextChars <= 0 {
		st.Ask.ContextChars = d.Ask.ContextChars
	}
	normalizeSync(&st.Sync)
	if !slices.Contains(Themes, st.Appearance.Theme) {
		st.Appearance.Theme = d.Appearance.Theme
	}
	if !slices.Contains(TranslationFonts, st.Appearance.TranslationFont) {
		st.Appearance.TranslationFont = d.Appearance.TranslationFont
	}
}

func keyName(providerID string) string { return "provider-key:" + providerID }

// Get returns the settings. It does not touch the key store, which may ask
// the user for permission: HasKey is recorded when a key is saved.
func (s *Store) Get() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.settings
	out.Providers = append([]Provider(nil), s.settings.Providers...)
	out.Prices = maps.Clone(s.settings.Prices)
	return out
}

func (s *Store) save() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s.settings, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, s.path)
}

func newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// SaveProvider adds or updates a provider. A non-empty key replaces the
// saved one; clearKey removes it.
func (s *Store) SaveProvider(p Provider, key string, clearKey bool) (Provider, error) {
	p.Name = strings.TrimSpace(p.Name)
	p.BaseURL = strings.TrimRight(strings.TrimSpace(p.BaseURL), "/")
	if p.Name == "" {
		return Provider{}, errors.New("请填写服务名称")
	}
	if p.Format != llm.FormatOpenAI && p.Format != llm.FormatAnthropic {
		return Provider{}, errors.New("API 格式只能是 OpenAI 或 Anthropic")
	}
	if err := llm.ValidateBaseURL(p.BaseURL); err != nil {
		return Provider{}, err
	}
	s.mu.Lock()
	var oldHasKey bool
	existed := false
	for i := range s.settings.Providers {
		if s.settings.Providers[i].ID == p.ID {
			existed = true
			oldHasKey = s.settings.Providers[i].HasKey
		}
	}
	s.mu.Unlock()
	if p.ID != "" && !existed {
		return Provider{}, errors.New("服务不存在")
	}
	if p.ID == "" {
		p.ID = newID()
	}
	p.HasKey = oldHasKey
	// The key store may ask the user; keep the settings unlocked meanwhile.
	key = strings.TrimSpace(key)
	switch {
	case key != "":
		if err := s.keys.Set(keyName(p.ID), key); err != nil {
			return Provider{}, fmt.Errorf("API Key 保存失败：%w", err)
		}
		p.HasKey = true
	case clearKey:
		_ = s.keys.Delete(keyName(p.ID))
		p.HasKey = false
	}

	s.mu.Lock()
	if p.ID != "" && existed {
		stillExists := false
		for _, current := range s.settings.Providers {
			if current.ID == p.ID {
				stillExists = true
				break
			}
		}
		if !stillExists {
			s.mu.Unlock()
			if key != "" {
				_ = s.keys.Delete(keyName(p.ID))
			}
			return Provider{}, errors.New("服务已被删除")
		}
	}
	previous := s.settings
	previous.Providers = slices.Clone(s.settings.Providers)
	previous.Prices = maps.Clone(s.settings.Prices)
	replaced := false
	for i := range s.settings.Providers {
		if s.settings.Providers[i].ID == p.ID {
			s.settings.Providers[i] = p
			replaced = true
		}
	}
	if !replaced {
		s.settings.Providers = append(s.settings.Providers, p)
	}
	// The first provider becomes the default of both features.
	if s.settings.Translation.ProviderID == "" {
		s.settings.Translation.ProviderID = p.ID
	}
	if s.settings.Ask.ProviderID == "" {
		s.settings.Ask.ProviderID = p.ID
	}
	if err := s.save(); err != nil {
		s.settings = previous
		s.mu.Unlock()
		return Provider{}, err
	}
	s.mu.Unlock()
	return p, nil
}

// DeleteProvider removes a provider and its key.
func (s *Store) DeleteProvider(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.settings.Providers[:0]
	for _, p := range s.settings.Providers {
		if p.ID != id {
			out = append(out, p)
		}
	}
	s.settings.Providers = out
	if s.settings.Translation.ProviderID == id {
		s.settings.Translation.ProviderID = ""
	}
	if s.settings.Ask.ProviderID == id {
		s.settings.Ask.ProviderID = ""
	}
	for k := range s.settings.Prices {
		if strings.HasPrefix(k, id+"/") {
			delete(s.settings.Prices, k)
		}
	}
	if err := s.save(); err != nil {
		return err
	}
	go func() { _ = s.keys.Delete(keyName(id)) }()
	return nil
}

// SaveTranslation replaces the translation settings.
func (s *Store) SaveTranslation(t TranslationSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.Translation = t
	s.normalize()
	return s.save()
}

// SaveLibraryDir records the library folder; "" is the default.
func (s *Store) SaveLibraryDir(dir string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.settings.LibraryDir
	s.settings.LibraryDir = dir
	if err := s.save(); err != nil {
		s.settings.LibraryDir = prev
		return err
	}
	return nil
}

// SaveAppearance replaces the appearance settings.
func (s *Store) SaveAppearance(a AppearanceSettings) error {
	if !slices.Contains(Themes, a.Theme) {
		return errors.New("主题无效")
	}
	if !slices.Contains(TranslationFonts, a.TranslationFont) {
		return errors.New("译文字体无效")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.settings.Appearance
	s.settings.Appearance = a
	if err := s.save(); err != nil {
		s.settings.Appearance = prev
		return err
	}
	return nil
}

// SaveAsk replaces the question settings.
func (s *Store) SaveAsk(a AskSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	a.ContextChars = min(max(a.ContextChars, 4000), 400000)
	a.MaxTokens = min(max(a.MaxTokens, 256), 64000)
	s.settings.Ask = a
	s.normalize()
	return s.save()
}

// SaveAskModel makes a provider's model the default of questions, keeping
// the other question settings. The assistant panel's model picker saves
// the user's choice here so new threads keep using it.
func (s *Store) SaveAskModel(providerID, model string) error {
	model = strings.TrimSpace(model)
	if model == "" {
		return errors.New("请填写模型名称")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.hasProvider(providerID) {
		return errors.New("服务不存在")
	}
	s.settings.Ask.ProviderID, s.settings.Ask.Model = providerID, model
	return s.save()
}

func (s *Store) hasProvider(id string) bool {
	for _, p := range s.settings.Providers {
		if p.ID == id {
			return true
		}
	}
	return false
}

// Price returns the price of a provider's model; unset if unknown.
func (s *Store) Price(providerID, model string) llm.Price {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.Prices[PriceKey(providerID, model)]
}

// SavePrice sets the price of a provider's model; an unset price removes it.
func (s *Store) SavePrice(providerID, model string, p llm.Price) error {
	if providerID == "" || strings.TrimSpace(model) == "" {
		return errors.New("请先选择服务和模型")
	}
	if p.Input < 0 || p.CachedInput < 0 || p.Output < 0 {
		return errors.New("价格不能为负数")
	}
	if p.Currency != "USD" {
		p.Currency = "CNY"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := PriceKey(providerID, model)
	if p.Set() {
		s.settings.Prices[key] = p
	} else {
		delete(s.settings.Prices, key)
	}
	return s.save()
}

// Endpoint resolves a provider ID to an endpoint with its key.
func (s *Store) Endpoint(providerID string) (llm.Endpoint, Provider, error) {
	s.mu.Lock()
	var p *Provider
	for i := range s.settings.Providers {
		if s.settings.Providers[i].ID == providerID {
			cp := s.settings.Providers[i]
			p = &cp
		}
	}
	s.mu.Unlock()
	if p == nil {
		return llm.Endpoint{}, Provider{}, errors.New("尚未选择模型服务，请先在设置中配置")
	}
	key, err := s.keys.Get(keyName(p.ID))
	if err != nil {
		key = ""
	}
	return llm.Endpoint{Format: p.Format, BaseURL: p.BaseURL, APIKey: key}, *p, nil
}

// SyncSettings configure syncing the library folder over WebDAV. The
// password is kept in the key store, never in the settings file.
type SyncSettings struct {
	// Enabled turns automatic syncing on; syncing by hand works whenever
	// a server is set.
	Enabled  bool   `json:"enabled"`
	URL      string `json:"url"`
	Username string `json:"username"`
	// Folder is the folder on the server that holds the library.
	Folder string `json:"folder"`
	// HasPassword reports whether a password is saved.
	HasPassword bool `json:"hasPassword"`
	OnStart     bool `json:"onStart"`
	OnQuit      bool `json:"onQuit"`
	// Interval is the minutes between automatic syncs; 0 is never.
	Interval int `json:"interval"`
}

const syncPasswordKey = "webdav-password"

// DefaultSyncFolder is the folder on the server when none is set.
const DefaultSyncFolder = "InfiArxiv"

// MinSyncInterval and MaxSyncInterval bound the minutes between syncs.
const (
	MinSyncInterval = 5
	MaxSyncInterval = 24 * 60
)

func normalizeSync(s *SyncSettings) {
	s.URL = strings.TrimSpace(s.URL)
	s.Username = strings.TrimSpace(s.Username)
	s.Folder = strings.Trim(strings.TrimSpace(s.Folder), "/")
	if s.Folder == "" {
		s.Folder = DefaultSyncFolder
	}
	if s.Interval < 0 {
		s.Interval = 0
	}
	if s.Interval > 0 {
		s.Interval = min(max(s.Interval, MinSyncInterval), MaxSyncInterval)
	}
}

// SaveSync replaces the sync settings. A non-empty password replaces the
// saved one; clearPassword removes it.
func (s *Store) SaveSync(sync SyncSettings, password string, clearPassword bool) (SyncSettings, error) {
	normalizeSync(&sync)
	if sync.URL != "" && !strings.HasPrefix(sync.URL, "https://") && !strings.HasPrefix(sync.URL, "http://") {
		return SyncSettings{}, errors.New("WebDAV 地址应以 https:// 或 http:// 开头")
	}
	if sync.Enabled && sync.URL == "" {
		return SyncSettings{}, errors.New("请先填写 WebDAV 地址")
	}
	s.mu.Lock()
	previousURL := s.settings.Sync.URL
	sync.HasPassword = s.settings.Sync.HasPassword
	s.mu.Unlock()
	if !sameSyncOrigin(previousURL, sync.URL) && password == "" {
		clearPassword = true
	}
	// The key store may ask the user; keep the settings unlocked meanwhile.
	switch {
	case password != "":
		if err := s.keys.Set(syncPasswordKey, password); err != nil {
			return SyncSettings{}, fmt.Errorf("密码保存失败：%w", err)
		}
		sync.HasPassword = true
	case clearPassword:
		_ = s.keys.Delete(syncPasswordKey)
		sync.HasPassword = false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.Sync = sync
	if err := s.save(); err != nil {
		return SyncSettings{}, err
	}
	return sync, nil
}

func sameSyncOrigin(a, b string) bool {
	ua, ea := url.Parse(strings.TrimSpace(a))
	ub, eb := url.Parse(strings.TrimSpace(b))
	return ea == nil && eb == nil && strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host) && ua.Host != ""
}

// SyncPassword returns the saved WebDAV password, "" for none.
func (s *Store) SyncPassword() string {
	if !s.Get().Sync.HasPassword {
		return ""
	}
	p, err := s.keys.Get(syncPasswordKey)
	if err != nil {
		return ""
	}
	return p
}
