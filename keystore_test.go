package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
)

func TestKeyStoreFallbackAtomicAndCorruptFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "keys.json")
	k := &keyStore{fallback: path, fileOnly: true, cache: map[string]string{}}
	if err := k.Set("one", "secret"); err != nil {
		t.Fatal(err)
	}
	if got, err := k.Get("one"); err != nil || got != "secret" {
		t.Fatalf("get = %q %v", got, err)
	}
	if err := k.Delete("one"); err != nil {
		t.Fatal(err)
	}
	if _, err := k.Get("one"); !errors.Is(err, mygo.ErrSecretNotFound) {
		t.Fatalf("get deleted = %v", err)
	}
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	k.cache = map[string]string{}
	if _, err := k.Get("other"); err == nil {
		t.Fatal("corrupt keys file did not fail")
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "{" {
		t.Fatalf("corrupt file changed: %q %v", data, err)
	}
	if err := k.Set("other", "value"); err == nil {
		t.Fatal("set over corrupt keys file succeeded")
	}
}
