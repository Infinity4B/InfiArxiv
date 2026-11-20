package translate

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"infiarxiv/internal/llm"
	"infiarxiv/internal/store"
)

// stuckKeys is a key store whose reads wait until release is closed, as
// the Keychain does while macOS asks the user to allow the app.
type stuckKeys struct{ release chan struct{} }

func (k stuckKeys) Get(string) (string, error) { <-k.release; return "key", nil }
func (stuckKeys) Set(string, string) error     { return nil }
func (stuckKeys) Delete(string) error          { return nil }

func TestCancelWhileReadingTheKey(t *testing.T) {
	keys := stuckKeys{release: make(chan struct{})}
	defer close(keys.release)
	st, err := store.Open(filepath.Join(t.TempDir(), "settings.json"), keys)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveProvider(store.Provider{Name: "A", Format: llm.FormatOpenAI, BaseURL: "https://a.example.com/v1"}, "", false)
	if err != nil {
		t.Fatal(err)
	}

	old := keyHintAfter
	keyHintAfter = 10 * time.Millisecond
	defer func() { keyHintAfter = old }()
	hinted := make(chan string, 4)
	q := &Queue{settings: st, cancel: map[string]context.CancelFunc{},
		OnChange: func(t Task) { hinted <- t.Message }}
	task := &Task{ID: "t", Status: StatusPreparing}

	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	go func() {
		_, _, err := q.endpoint(ctx, task, p.ID)
		errc <- err
	}()
	select {
	case msg := <-hinted:
		if !strings.Contains(msg, "API Key") {
			t.Errorf("hint %q does not mention the API key", msg)
		}
	case <-time.After(time.Second):
		t.Error("no hint while the key read waits")
	}
	cancel()
	select {
	case err := <-errc:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("err = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelling did not stop the wait for the key")
	}
}

func TestEndpointReturnsTheKey(t *testing.T) {
	keys := stuckKeys{release: make(chan struct{})}
	close(keys.release)
	st, err := store.Open(filepath.Join(t.TempDir(), "settings.json"), keys)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.SaveProvider(store.Provider{Name: "A", Format: llm.FormatOpenAI, BaseURL: "https://a.example.com/v1"}, "", false)
	if err != nil {
		t.Fatal(err)
	}
	q := &Queue{settings: st, cancel: map[string]context.CancelFunc{}}
	ep, _, err := q.endpoint(context.Background(), &Task{}, p.ID)
	if err != nil || ep.APIKey != "key" {
		t.Errorf("endpoint = %+v, %v; want the key", ep, err)
	}
}

func TestActiveCount(t *testing.T) {
	q := &Queue{tasks: []*Task{
		{ID: "a", Status: StatusQueued},
		{ID: "b", Status: StatusPreparing},
		{ID: "c", Status: StatusRunning},
		{ID: "d", Status: StatusCompleted},
		{ID: "e", Status: StatusInterrupted},
		{ID: "f", Status: StatusFailed},
	}}
	if n := q.ActiveCount(); n != 3 {
		t.Errorf("ActiveCount = %d, want 3", n)
	}
}
