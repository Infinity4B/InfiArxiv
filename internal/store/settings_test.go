package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infiarxiv/internal/llm"
)

// memKeys is a KeyStore in memory.
type memKeys map[string]string

func (m memKeys) Get(name string) (string, error) { return m[name], nil }
func (m memKeys) Set(name, value string) error    { m[name] = value; return nil }
func (m memKeys) Delete(name string) error        { delete(m, name); return nil }

func TestSaveAskModelKeepsTheOtherQuestionSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	p1, err := s.SaveProvider(Provider{Name: "A", Format: llm.FormatOpenAI, BaseURL: "https://a.example.com/v1"}, "", false)
	if err != nil {
		t.Fatal(err)
	}
	p2, err := s.SaveProvider(Provider{Name: "B", Format: llm.FormatAnthropic, BaseURL: "https://b.example.com"}, "", false)
	if err != nil {
		t.Fatal(err)
	}
	ask := AskSettings{
		ProviderID: p1.ID, Model: "model-a", ThinkingMode: "auto", AnswerLanguage: "简体中文",
		MaxTokens: 4096, ContextChars: 20000, CustomPrompt: "多用类比。",
	}
	if err := s.SaveAsk(ask); err != nil {
		t.Fatal(err)
	}

	if err := s.SaveAskModel(p2.ID, "  model-b "); err != nil {
		t.Fatal(err)
	}
	want := ask
	want.ProviderID, want.Model = p2.ID, "model-b"
	if got := s.Get().Ask; got != want {
		t.Errorf("ask settings %+v, want %+v", got, want)
	}
	// The choice outlives the app.
	reopened, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().Ask; got != want {
		t.Errorf("reopened ask settings %+v, want %+v", got, want)
	}

	if err := s.SaveAskModel("gone", "model-c"); err == nil {
		t.Error("saving a model of a missing provider succeeded")
	}
	if err := s.SaveAskModel(p1.ID, " "); err == nil {
		t.Error("saving an empty model succeeded")
	}
	if got := s.Get().Ask; got != want {
		t.Errorf("failed saves changed the ask settings to %+v", got)
	}
}

func TestSyncPasswordStaysOutOfTheSettingsFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	keys := memKeys{}
	s, err := Open(path, keys)
	if err != nil {
		t.Fatal(err)
	}
	if d := s.Get().Sync; d.Folder != DefaultSyncFolder || !d.OnStart || d.Interval != 30 {
		t.Errorf("defaults %+v", d)
	}
	saved, err := s.SaveSync(SyncSettings{Enabled: true, URL: " https://dav.example.com/dav/ ", Username: "me", Folder: "/Papers/", Interval: 1}, "hunter2", false)
	if err != nil {
		t.Fatal(err)
	}
	if !saved.HasPassword || saved.Folder != "Papers" || saved.Interval != MinSyncInterval || saved.URL != "https://dav.example.com/dav/" {
		t.Errorf("saved %+v", saved)
	}
	data, _ := os.ReadFile(path)
	if strings.Contains(string(data), "hunter2") {
		t.Error("the password is in the settings file")
	}
	again, err := Open(path, keys)
	if err != nil {
		t.Fatal(err)
	}
	if again.SyncPassword() != "hunter2" || !again.Get().Sync.Enabled {
		t.Errorf("reopened: %+v", again.Get().Sync)
	}
	// Saving without a password keeps it; clearing removes it.
	if saved, _ = again.SaveSync(again.Get().Sync, "", false); !saved.HasPassword {
		t.Error("password lost")
	}
	if saved, _ = again.SaveSync(SyncSettings{URL: "https://other.example.com/dav", Username: "me"}, "", false); saved.HasPassword {
		t.Error("password survived a WebDAV origin change")
	}
	if saved, _ = again.SaveSync(again.Get().Sync, "", true); saved.HasPassword || keys[syncPasswordKey] != "" {
		t.Error("password not cleared")
	}
	if _, err := again.SaveSync(SyncSettings{URL: "ftp://x"}, "", false); err == nil {
		t.Error("ftp URL accepted")
	}
}

func TestAppearanceDefaultsForAnOlderSettingsFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	// Written before the appearance could be set.
	old := `{"providers":[],"translation":{"targetLanguage":"en"},"ask":{},"sync":{}}`
	if err := os.WriteFile(path, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	got := s.Get()
	if want := (AppearanceSettings{Theme: ThemeSystem, TranslationFont: FontSongti, LinkPreview: true, AutoNoteHighlight: true}); got.Appearance != want {
		t.Fatalf("appearance %+v, want %+v", got.Appearance, want)
	}
	if got.Translation.TargetLanguage != "en" {
		t.Fatalf("translation settings lost: %+v", got.Translation)
	}
}

func TestAppearancePersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	want := AppearanceSettings{Theme: ThemeDark, TranslationFont: FontHeiti, LinkPreview: false, AutoNoteHighlight: false}
	if err := s.SaveAppearance(want); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().Appearance; got != want {
		t.Fatalf("reopened with %+v, want %+v", got, want)
	}
}

func TestLinkPreviewDefaultsOnForOlderAppearanceFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	// Written before linkPreview and autoNoteHighlight existed: appearance has theme/font only.
	old := `{"appearance":{"theme":"dark","translationFont":"heiti"}}`
	if err := os.WriteFile(path, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if want := (AppearanceSettings{Theme: ThemeDark, TranslationFont: FontHeiti, LinkPreview: true, AutoNoteHighlight: true}); s.Get().Appearance != want {
		t.Fatalf("appearance %+v, want %+v", s.Get().Appearance, want)
	}
}

func TestAppearanceRejectsUnknownValues(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range []AppearanceSettings{
		{Theme: "sepia", TranslationFont: FontSongti},
		{Theme: ThemeLight, TranslationFont: "kaiti"},
		{},
	} {
		if err := s.SaveAppearance(a); err == nil {
			t.Fatalf("saved %+v", a)
		}
	}
	if got := s.Get().Appearance; got.Theme != ThemeSystem || got.TranslationFont != FontSongti {
		t.Fatalf("appearance changed to %+v", got)
	}
	// A file edited by hand to an unknown value falls back to the default.
	if err := os.WriteFile(path, []byte(`{"appearance":{"theme":"sepia","translationFont":"heiti"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().Appearance; got.Theme != ThemeSystem || got.TranslationFont != FontHeiti {
		t.Fatalf("reopened with %+v", got)
	}
}

func TestAppendixDefaultFalseAndPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	// Old settings file without "appendix" defaults to false.
	old := `{"providers":[],"translation":{"targetLanguage":"zh-Hans","references":false},"ask":{},"sync":{}}`
	if err := os.WriteFile(path, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if s.Get().Translation.Appendix {
		t.Fatal("appendix should default to false for older settings files")
	}
	tr := s.Get().Translation
	tr.Appendix = true
	if err := s.SaveTranslation(tr); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path, memKeys{})
	if err != nil {
		t.Fatal(err)
	}
	if !reopened.Get().Translation.Appendix {
		t.Fatal("appendix=true did not persist")
	}
}
