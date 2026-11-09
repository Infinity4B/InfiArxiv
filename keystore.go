package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"
)

// keyStore keeps API keys in the system credential store (the Keychain on
// macOS). Where there is none, and in development builds, it uses a file
// readable only by the user instead: `mygo dev` signs every rebuild anew,
// and macOS would ask the user to allow each one to read the Keychain.
// Keys are cached in memory, so the store is asked once per run.
type keyStore struct {
	fallback string
	fileOnly bool

	mu    sync.Mutex
	cache map[string]string
}

func newKeyStore(dataDir string) *keyStore {
	return &keyStore{fallback: filepath.Join(dataDir, "keys.json"), fileOnly: mygo.IsDev(), cache: map[string]string{}}
}

// secrets returns the system store, or an unsupported error in file mode.
func (k *keyStore) secretGet(name string) ([]byte, error) {
	if k.fileOnly {
		return nil, errors.ErrUnsupported
	}
	return mygo.Secrets.Get(name)
}

func (k *keyStore) secretSet(name string, value []byte) error {
	if k.fileOnly {
		return errors.ErrUnsupported
	}
	return mygo.Secrets.Set(name, value)
}

func (k *keyStore) secretDelete(name string) error {
	if k.fileOnly {
		return errors.ErrUnsupported
	}
	return mygo.Secrets.Delete(name)
}

func (k *keyStore) fileKeys() map[string]string {
	m := map[string]string{}
	if data, err := os.ReadFile(k.fallback); err == nil {
		_ = json.Unmarshal(data, &m)
	}
	return m
}

func (k *keyStore) writeFile(m map[string]string) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return os.WriteFile(k.fallback, data, 0o600)
}

func (k *keyStore) Get(name string) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if v, ok := k.cache[name]; ok {
		if v == "" {
			return "", mygo.ErrSecretNotFound
		}
		return v, nil
	}
	b, err := k.secretGet(name)
	switch {
	case err == nil:
		k.cache[name] = string(b)
		return string(b), nil
	case errors.Is(err, mygo.ErrSecretNotFound):
		k.cache[name] = ""
		return "", err
	case errors.Is(err, errors.ErrUnsupported):
		v := k.fileKeys()[name]
		k.cache[name] = v
		if v == "" {
			return "", mygo.ErrSecretNotFound
		}
		return v, nil
	default:
		return "", err
	}
}

func (k *keyStore) Set(name, value string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	err := k.secretSet(name, []byte(value))
	if errors.Is(err, errors.ErrUnsupported) {
		m := k.fileKeys()
		m[name] = value
		err = k.writeFile(m)
	}
	if err == nil {
		k.cache[name] = value
	}
	return err
}

func (k *keyStore) Delete(name string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.cache[name] = ""
	err := k.secretDelete(name)
	if m := k.fileKeys(); m[name] != "" {
		delete(m, name)
		_ = k.writeFile(m)
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return nil
	}
	return err
}
