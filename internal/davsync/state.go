package davsync

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"infiarxiv/internal/fsutil"
)

// FileState is what a file was, here and on the server, when it was last
// synced: the base each side's changes are measured from.
type FileState struct {
	// Size, MTime (Unix nanoseconds) and Hash (SHA-256, hex) are of the
	// local file.
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"`
	Hash  string `json:"hash"`
	// ETag, RSize and RMod (Unix seconds) are what the server listed.
	// RSize is -1 when the server's copy is not known.
	ETag  string `json:"etag,omitempty"`
	RSize int64  `json:"rsize"`
	RMod  int64  `json:"rmod,omitempty"`
}

// State is what this computer knows of the last sync. It is kept in the
// app's data folder, never in the library folder.
type State struct {
	// Key names the server, folder and user; another key starts afresh.
	Key string `json:"key"`
	// Root is the library folder synced last. Another folder (the library
	// moved, or another was opened) keeps Files only as a hint.
	Root string `json:"root"`
	// Device names this computer's temporary files on the server.
	Device string `json:"device"`
	// Depth is how the server lists folders: "infinity", "1", or "" for
	// not known yet.
	Depth string `json:"depth,omitempty"`
	// Files are the synced files, by path in the library folder.
	Files map[string]FileState `json:"files"`
	// Papers are the IDs of the papers in the index after the last sync.
	Papers []string `json:"papers"`
	// Categories is the category list after the last sync.
	Categories []string `json:"categories,omitempty"`
	// TagColors is the tag color map after the last sync.
	TagColors map[string]string `json:"tagColors,omitempty"`
	// Deleted are papers deleted here, with when, still to be recorded on
	// the server.
	Deleted map[string]time.Time `json:"deleted,omitempty"`

	LastSync    time.Time `json:"lastSync,omitzero"`
	LastError   string    `json:"lastError,omitempty"`
	LastErrorAt time.Time `json:"lastErrorAt,omitzero"`
}

// stateFile keeps the State at path; its methods are safe to call at once.
// Changes are saved at most every saveEvery, and when flushed: a change
// lost with a crash only makes the next sync compare a file afresh.
type stateFile struct {
	path string

	mu    sync.Mutex
	s     State
	dirty bool
	saved time.Time
}

const saveEvery = time.Second

func openState(path string) *stateFile {
	f := &stateFile{path: path}
	if data, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(data, &f.s)
	}
	if f.s.Device == "" {
		b := make([]byte, 6)
		_, _ = rand.Read(b)
		f.s.Device = hex.EncodeToString(b)
	}
	f.norm()
	return f
}

func (f *stateFile) norm() {
	if f.s.Files == nil {
		f.s.Files = map[string]FileState{}
	}
	if f.s.Deleted == nil {
		f.s.Deleted = map[string]time.Time{}
	}
}

// update changes the state with fn, saving it unless it was saved a moment
// ago.
func (f *stateFile) update(fn func(s *State)) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn(&f.s)
	f.norm()
	f.dirty = true
	if time.Since(f.saved) < saveEvery {
		return nil
	}
	return f.saveLocked()
}

// flush saves the changes not saved yet.
func (f *stateFile) flush() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.dirty {
		return nil
	}
	return f.saveLocked()
}

// get returns a copy of the state.
func (f *stateFile) get() State {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := f.s
	s.Files = make(map[string]FileState, len(f.s.Files))
	for k, v := range f.s.Files {
		s.Files[k] = v
	}
	s.Deleted = make(map[string]time.Time, len(f.s.Deleted))
	for k, v := range f.s.Deleted {
		s.Deleted[k] = v
	}
	s.Papers = append([]string(nil), f.s.Papers...)
	s.Categories = append([]string(nil), f.s.Categories...)
	if f.s.TagColors != nil {
		s.TagColors = make(map[string]string, len(f.s.TagColors))
		for k, v := range f.s.TagColors {
			s.TagColors[k] = v
		}
	}
	return s
}

func (f *stateFile) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(f.s)
	if err != nil {
		return err
	}
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := fsutil.ReplaceFile(tmp, f.path); err != nil {
		return errors.Join(err, os.Remove(tmp))
	}
	f.dirty, f.saved = false, time.Now()
	return nil
}
