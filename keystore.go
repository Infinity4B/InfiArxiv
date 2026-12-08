package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"

	"infiarxiv/internal/fsutil"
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

func (k *keyStore) fileKeys() (map[string]string, error) {
	m := map[string]string{}
	data, err := os.ReadFile(k.fallback)
	if errors.Is(err, os.ErrNotExist) {
		return m, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	return m, nil
}

func (k *keyStore) writeFile(m map[string]string) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(k.fallback), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(k.fallback), ".keys-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, k.fallback)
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
		m, ferr := k.fileKeys()
		if ferr != nil {
			return "", ferr
		}
		v := m[name]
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
		m, ferr := k.fileKeys()
		if ferr != nil {
			return ferr
		}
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
	err := k.secretDelete(name)
	if errors.Is(err, errors.ErrUnsupported) {
		m, ferr := k.fileKeys()
		if ferr != nil {
			return ferr
		}
		if m[name] != "" {
			delete(m, name)
			if ferr = k.writeFile(m); ferr != nil {
				return ferr
			}
		}
		err = nil
	}
	if err == nil {
		k.cache[name] = ""
	}
	return err
}
