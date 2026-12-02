package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"infiarxiv/internal/davsync"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/store"
)

// SyncStatus reports how syncing the library goes.
var SyncStatus = mygo.NewEvent[SyncInfo]("sync:status")

// SyncInfo is how syncing goes, as the page shows it.
type SyncInfo struct {
	Running bool   `json:"running"`
	Done    int    `json:"done"`
	Total   int    `json:"total"`
	File    string `json:"file"`
	// LastSync is when the last sync finished well, RFC 3339; "" for never.
	LastSync string `json:"lastSync"`
	// LastError is what went wrong with the last sync, "" when it went
	// well, and LastErrorAt when.
	LastError   string `json:"lastError"`
	LastErrorAt string `json:"lastErrorAt"`
	// Summary tells what the last sync did.
	Summary string `json:"summary"`
	// Changed is how many papers the last sync added, changed or removed
	// here.
	Changed int `json:"changed"`
	// Quitting is set while the app syncs before it quits.
	Quitting bool `json:"quitting"`
}

func rfc3339(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.Format(time.RFC3339)
}

func summary(r *davsync.Result) string {
	if r == nil {
		return ""
	}
	var parts []string
	if n := len(r.Changed); n > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 篇论文", n))
	}
	if n := len(r.Removed); n > 0 {
		parts = append(parts, fmt.Sprintf("移除 %d 篇已在其他设备上删除的论文", n))
	}
	if r.Uploaded > 0 {
		parts = append(parts, fmt.Sprintf("上传 %d 个文件", r.Uploaded))
	}
	if r.Downloaded > 0 {
		parts = append(parts, fmt.Sprintf("下载 %d 个文件", r.Downloaded))
	}
	if r.Deleted > 0 {
		parts = append(parts, fmt.Sprintf("删除 %d 个文件", r.Deleted))
	}
	if r.Conflicts > 0 {
		parts = append(parts, fmt.Sprintf("%d 个文件有冲突，已保留冲突副本", r.Conflicts))
	}
	if len(r.Skipped) > 0 {
		parts = append(parts, fmt.Sprintf("%d 篇正在翻译的论文下次再同步", len(r.Skipped)))
	}
	if len(parts) == 0 {
		return "文库已是最新"
	}
	return strings.Join(parts, "，")
}

// syncer syncs the library: when asked, at start, every few minutes and
// before quitting, as the settings say.
type syncer struct {
	c *core
	m *davsync.Manager

	mu       sync.Mutex
	timer    *time.Timer
	quitting bool
	quitDone bool
}

func newSyncer(c *core) *syncer {
	s := &syncer{c: c, m: davsync.NewManager(filepath.Join(c.paths.Data, "sync"), c.lib)}
	s.m.Busy = c.queue.ActiveFor
	s.m.Blocked = func() error {
		if libraryService.isRelocating() {
			return errors.New("正在更改文库位置，请等完成后再同步")
		}
		return nil
	}
	s.m.OnStatus = func(davsync.Status) { s.broadcast() }
	return s
}

func (s *syncer) info() SyncInfo {
	st := s.m.Status()
	s.mu.Lock()
	quitting := s.quitting
	s.mu.Unlock()
	info := SyncInfo{
		Running: st.Running, Done: st.Progress.Done, Total: st.Progress.Total, File: st.Progress.File,
		LastSync: rfc3339(st.LastSync), LastError: st.LastError, LastErrorAt: rfc3339(st.LastErrorAt),
		Summary: summary(st.Last), Quitting: quitting,
	}
	if st.Last != nil {
		info.Changed = len(st.Last.Changed) + len(st.Last.Removed)
	}
	return info
}

func (s *syncer) broadcast() { _ = SyncStatus.Broadcast(s.info()) }

// config is where to sync to; ok is false when no server is set.
func (s *syncer) config() (davsync.Config, bool) {
	st := s.c.settings.Get().Sync
	if st.URL == "" {
		return davsync.Config{}, false
	}
	return davsync.Config{URL: st.URL, Folder: st.Folder, Username: st.Username, Password: s.c.settings.SyncPassword()}, true
}

// run syncs now, and tells the page what changed.
func (s *syncer) run(ctx context.Context) (*davsync.Result, error) {
	cfg, ok := s.config()
	if !ok {
		return nil, errors.New("请先填写 WebDAV 地址")
	}
	res, err := s.m.Run(ctx, cfg)
	if res != nil {
		s.publish(res)
	}
	return res, err
}

// publish tells the page of the papers a sync changed here.
func (s *syncer) publish(res *davsync.Result) {
	for _, p := range res.Changed {
		_ = PaperChanged.Broadcast(p)
	}
	for _, p := range res.Removed {
		// Conversations stay, named by the paper's title.
		if s.c.assistant.Count(p.ID) > 0 {
			_ = s.c.assistant.KeepTitle(p.ID, p.Title)
		}
		storage.RemovePaperFiles(s.c.paths, p.ID)
		_ = PaperRemoved.Broadcast(p.ID)
	}
	// The category list may have changed with the index.
	categoriesChanged(s.c)
	// Notes, annotations, or conflict copies may have arrived during sync.
	if res.Downloaded > 0 || res.Deleted > 0 || res.Conflicts > 0 {
		_ = NoteChanged.Broadcast(NoteChangedInfo{PaperID: "", Source: "sync"})
		_ = AnnotationChanged.Broadcast(AnnotationChangedInfo{PaperID: "", Source: "sync"})
	}
}

// auto syncs in the background when syncing is on.
func (s *syncer) auto(why string) {
	if !s.c.settings.Get().Sync.Enabled {
		return
	}
	if _, ok := s.config(); !ok {
		return
	}
	if _, err := s.run(context.Background()); err != nil && !errors.Is(err, davsync.ErrRunning) {
		log.Printf("sync (%s): %v", why, err)
	}
}

// schedule sets the timer of syncing every few minutes from the settings.
func (s *syncer) schedule() {
	st := s.c.settings.Get().Sync
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	if !st.Enabled || st.Interval <= 0 || st.URL == "" {
		return
	}
	every := time.Duration(st.Interval) * time.Minute
	var timer *time.Timer
	tick := func() {
		s.auto("interval")
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.timer == timer {
			timer.Reset(every)
		}
	}
	timer = time.AfterFunc(every, tick)
	s.timer = timer
}

// start syncs at start when asked to, and from then on as scheduled.
func (s *syncer) start() {
	st := s.c.settings.Get().Sync
	if st.Enabled && st.OnStart {
		go s.auto("start")
	}
	s.schedule()
}

// quitTimeout is how long syncing may hold up quitting.
const quitTimeout = 90 * time.Second

// beforeQuit syncs before the app quits, when asked to: the quit waits for
// the sync, then goes on.
func (s *syncer) beforeQuit(e *mygo.QuitEvent) {
	st := s.c.settings.Get().Sync
	s.mu.Lock()
	if s.quitDone || s.quitting || !st.Enabled || !st.OnQuit || st.URL == "" {
		if s.quitting {
			e.PreventDefault()
		}
		s.mu.Unlock()
		return
	}
	s.quitting = true
	s.mu.Unlock()
	e.PreventDefault()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), quitTimeout)
		defer cancel()
		s.broadcast()
		_, err := s.run(ctx)
		if errors.Is(err, davsync.ErrRunning) {
			// One already runs: let it finish.
			for s.m.Running() && ctx.Err() == nil {
				time.Sleep(200 * time.Millisecond)
			}
		}
		if ctx.Err() != nil {
			s.m.Cancel()
		}
		if err != nil {
			log.Printf("sync (quit): %v", err)
		}
		s.mu.Lock()
		s.quitting, s.quitDone = false, true
		s.mu.Unlock()
		mygo.App.Quit()
	}()
}

// ------------------------------------------------------------------ service

// SyncService syncs the library folder over WebDAV.
type SyncService struct{}

func syncerOf() (*syncer, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.sync, nil
}

// Status returns how syncing goes.
func (SyncService) Status() (SyncInfo, error) {
	s, err := syncerOf()
	if err != nil {
		return SyncInfo{}, err
	}
	return s.info(), nil
}

// Save saves the sync settings. A non-empty password replaces the saved
// one; clearPassword removes it.
func (SyncService) Save(st store.SyncSettings, password string, clearPassword bool) (store.SyncSettings, error) {
	s, err := syncerOf()
	if err != nil {
		return store.SyncSettings{}, err
	}
	prev := s.c.settings.Get().Sync
	saved, err := s.c.settings.SaveSync(st, password, clearPassword)
	if err != nil {
		return store.SyncSettings{}, err
	}
	if prev.URL != saved.URL || prev.Folder != saved.Folder || prev.Username != saved.Username {
		// Another place: a deletion noted for the old one is not for it.
		s.m.Cancel()
		s.m.Forget()
		s.broadcast()
	}
	s.schedule()
	return saved, nil
}

// Test checks the server with settings that may not be saved yet; an empty
// password stands for the saved one.
func (SyncService) Test(ctx context.Context, st store.SyncSettings, password string) (string, error) {
	s, err := syncerOf()
	if err != nil {
		return "", err
	}
	if password == "" && sameSyncOrigin(st.URL, s.c.settings.Get().Sync.URL) {
		password = s.c.settings.SyncPassword()
	}
	folder := strings.Trim(strings.TrimSpace(st.Folder), "/")
	if folder == "" {
		folder = store.DefaultSyncFolder
	}
	return davsync.Test(ctx, davsync.Config{URL: strings.TrimSpace(st.URL), Folder: folder, Username: strings.TrimSpace(st.Username), Password: password})
}

func sameSyncOrigin(a, b string) bool {
	ua, ea := url.Parse(strings.TrimSpace(a))
	ub, eb := url.Parse(strings.TrimSpace(b))
	return ea == nil && eb == nil && strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host) && ua.Host != ""
}

// SyncNow syncs the library now and returns the status after.
func (SyncService) SyncNow(ctx context.Context) (SyncInfo, error) {
	s, err := syncerOf()
	if err != nil {
		return SyncInfo{}, err
	}
	// A sync runs to its end even when the page stops waiting.
	_, err = s.run(context.WithoutCancel(ctx))
	return s.info(), err
}

// Cancel stops the sync that runs; what it did so far is kept.
func (SyncService) Cancel() error {
	s, err := syncerOf()
	if err != nil {
		return err
	}
	s.m.Cancel()
	return nil
}
