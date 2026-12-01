package davsync

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"infiarxiv/internal/library"
)

// Config is where to sync to.
type Config struct {
	URL      string
	Folder   string
	Username string
	Password string
}

func (c Config) client() (*Client, error) {
	if strings.TrimSpace(c.URL) == "" {
		return nil, errors.New("请先填写 WebDAV 地址")
	}
	return NewClient(c.URL, c.Folder, c.Username, c.Password)
}

// Status is how syncing goes.
type Status struct {
	Running  bool     `json:"running"`
	Progress Progress `json:"progress"`
	// LastSync is when the last sync finished well, LastError what went
	// wrong with the last one if it failed, and Last what it did.
	LastSync    time.Time `json:"lastSync,omitzero"`
	LastError   string    `json:"lastError"`
	LastErrorAt time.Time `json:"lastErrorAt,omitzero"`
	Last        *Result   `json:"last,omitempty"`
}

// ErrRunning is returned when a sync is asked for while one runs.
var ErrRunning = errors.New("正在同步，请稍候")

// Manager runs one sync at a time of a library, and keeps its state in
// the folder dir of the app's data folder.
type Manager struct {
	dir string
	lib *library.Library

	// Host names this computer in conflict copies.
	Host string
	// Busy reports papers not to sync now.
	Busy func(paperID string) bool
	// Blocked, if not nil, tells why syncing cannot start now, such as the
	// library moving.
	Blocked func() error
	// OnStatus, if not nil, is told every change of the status.
	OnStatus func(Status)

	st *stateFile

	mu      sync.Mutex
	running bool
	cancel  context.CancelFunc
	gen     uint64
	status  Status
}

// NewManager returns the manager of syncing lib, with its state in dir.
func NewManager(dir string, lib *library.Library) *Manager {
	m := &Manager{dir: dir, lib: lib, st: openState(filepath.Join(dir, "state.json")), Host: hostName()}
	s := m.st.get()
	m.status = Status{LastSync: s.LastSync, LastError: s.LastError, LastErrorAt: s.LastErrorAt}
	return m
}

func hostName() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "Mac"
	}
	return strings.TrimSuffix(h, ".local")
}

// Status returns how syncing goes.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

// Running reports whether a sync runs.
func (m *Manager) Running() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running
}

func (m *Manager) set(fn func(s *Status)) {
	m.mu.Lock()
	fn(&m.status)
	s := m.status
	m.mu.Unlock()
	if m.OnStatus != nil {
		m.OnStatus(s)
	}
}

// NoteDeleted records that the user deleted a paper, so the next sync
// deletes it everywhere.
func (m *Manager) NoteDeleted(id string) {
	_ = m.st.update(func(s *State) { s.Deleted[id] = time.Now() })
	_ = m.st.flush()
}

// Forget drops what is known of the last sync and the deletions still to
// sync, as when syncing with another server: the next sync compares every
// file afresh.
func (m *Manager) Forget() {
	m.Cancel()
	m.mu.Lock()
	m.gen++
	m.mu.Unlock()
	_ = m.st.update(func(s *State) { *s = State{Device: s.Device} })
	_ = m.st.flush()
	m.set(func(s *Status) { *s = Status{Running: s.Running} })
}

// Cancel stops the sync that runs, if any.
func (m *Manager) Cancel() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
	}
}

// Run syncs the library with cfg. It fails with ErrRunning while another
// sync runs.
func (m *Manager) Run(ctx context.Context, cfg Config) (*Result, error) {
	c, err := cfg.client()
	if err != nil {
		return nil, err
	}
	if m.Blocked != nil {
		if err := m.Blocked(); err != nil {
			return nil, err
		}
	}
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return nil, ErrRunning
	}
	ctx, cancel := context.WithCancel(ctx)
	m.gen++
	runGen := m.gen
	m.running, m.cancel = true, cancel
	m.status.Running, m.status.Progress = true, Progress{}
	s := m.status
	m.mu.Unlock()
	if m.OnStatus != nil {
		m.OnStatus(s)
	}
	defer cancel()

	var last time.Time
	res, err := Sync(ctx, c, cfg.Username, m.lib, m.st, Options{
		Dir:  m.dir,
		Host: m.Host,
		Busy: m.Busy,
		Progress: func(p Progress) {
			if p.Done < p.Total && time.Since(last) < 150*time.Millisecond {
				return
			}
			last = time.Now()
			m.set(func(s *Status) { s.Progress = p })
		},
	})
	now := time.Now()
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	m.mu.Lock()
	current := m.gen == runGen
	if current {
		_ = m.st.update(func(s *State) {
			s.LastError = msg
			if err != nil {
				s.LastErrorAt = now
			}
		})
		_ = m.st.flush()
	}
	// Forget may invalidate this generation while the sync is unwinding. The
	// run still owns the active slot because a new Run cannot start while it
	// is set, so always release it, while only the current generation records
	// completion details.
	m.running, m.cancel = false, nil
	m.status.Running = false
	if current {
		m.status.LastError = msg
		m.status.Last = res
		if err == nil {
			m.status.LastSync = now
		} else {
			m.status.LastErrorAt = now
		}
	}
	doneStatus := m.status
	m.mu.Unlock()
	if m.OnStatus != nil {
		m.OnStatus(doneStatus)
	}
	return res, err
}

// Test checks that the server can be reached with cfg, and tells what is
// in the folder.
func Test(ctx context.Context, cfg Config) (string, error) {
	c, err := cfg.client()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	entries, err := c.List(ctx, "", "1")
	if IsNotFound(err) {
		top, err := NewClient(cfg.URL, "", cfg.Username, cfg.Password)
		if err != nil {
			return "", err
		}
		if _, err := top.Stat(ctx, ""); err != nil {
			return "", err
		}
		return fmt.Sprintf("连接成功。远端文件夹“%s”还不存在，第一次同步时会自动创建。", strings.Trim(cfg.Folder, "/")), nil
	}
	if err != nil {
		return "", err
	}
	papers := 0
	index := false
	for _, e := range entries {
		switch {
		case e.Path == library.IndexFile:
			index = true
		case e.Dir && e.Path != "" && e.Path != metaDir && library.ValidID(e.Path):
			papers++
		}
	}
	if index {
		return fmt.Sprintf("连接成功。远端文件夹中已有文库，约 %d 篇论文，同步时会与本机文库合并。", papers), nil
	}
	return "连接成功。远端文件夹中还没有文库，第一次同步时会上传本机文库。", nil
}
