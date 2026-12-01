package store

import (
	"sync"
	"testing"

	"infiarxiv/internal/llm"
)

type lockedKeys struct {
	mu      sync.Mutex
	values  map[string]string
	entered chan struct{}
	release chan struct{}
}

func (k *lockedKeys) Get(name string) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.values[name], nil
}
func (k *lockedKeys) Set(name, value string) error {
	k.mu.Lock()
	k.values[name] = value
	k.mu.Unlock()
	close(k.entered)
	<-k.release
	return nil
}
func (k *lockedKeys) Delete(name string) error {
	k.mu.Lock()
	delete(k.values, name)
	k.mu.Unlock()
	return nil
}

func TestSaveProviderDeleteDoesNotResurrect(t *testing.T) {
	keys := &lockedKeys{values: map[string]string{}, entered: make(chan struct{}), release: make(chan struct{})}
	s, err := Open(t.TempDir()+"/settings.json", keys)
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.SaveProvider(Provider{Name: "old", Format: llm.FormatOpenAI, BaseURL: "https://old.example"}, "", false)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, e := s.SaveProvider(Provider{ID: p.ID, Name: "new", Format: llm.FormatOpenAI, BaseURL: "https://new.example"}, "secret", false)
		done <- e
	}()
	<-keys.entered
	if err := s.DeleteProvider(p.ID); err != nil {
		t.Fatal(err)
	}
	close(keys.release)
	if err := <-done; err == nil {
		t.Fatal("save succeeded after deletion")
	}
	if len(s.Get().Providers) != 0 {
		t.Fatalf("provider resurrected: %+v", s.Get().Providers)
	}
}

func TestSaveProviderRollsBackOnSaveFailure(t *testing.T) {
	keys := memKeys{}
	s, err := Open(t.TempDir()+"/settings.json", keys)
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.SaveProvider(Provider{Name: "old", Format: llm.FormatOpenAI, BaseURL: "https://old.example"}, "", false)
	if err != nil {
		t.Fatal(err)
	}
	s.path = t.TempDir() // rename temp file onto directory fails
	if _, err := s.SaveProvider(Provider{ID: p.ID, Name: "changed", Format: llm.FormatOpenAI, BaseURL: "https://changed.example"}, "", false); err == nil {
		t.Fatal("save unexpectedly succeeded")
	}
	got := s.Get().Providers
	if len(got) != 1 || got[0].Name != "old" || got[0].BaseURL != "https://old.example" {
		t.Fatalf("state not rolled back: %+v", got)
	}
}
