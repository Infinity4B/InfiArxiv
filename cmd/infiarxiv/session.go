package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"time"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/control"
	"infiarxiv/internal/davsync"
	"infiarxiv/internal/library"
)

var errAppBecameReady = errors.New("app became ready")

// withBackend connects to a running InfiArxiv App via control.sock when
// available; otherwise it acquires <dataDir>/lock and operates directly on
// the library folder.
func withBackend(ctx context.Context, dataDir string, fn func(client *control.Client, local *control.LocalHandler) error) error {
	sock := control.SocketPath(dataDir)
	client := control.NewClient(sock)
	if _, err := client.Ping(ctx); err == nil {
		return fn(client, nil)
	}
	lockCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	lock, err := control.AcquireLock(lockCtx, dataDir, func() error {
		if _, err := client.Ping(ctx); err == nil {
			return errAppBecameReady
		}
		return nil
	})
	if errors.Is(err, errAppBecameReady) {
		return fn(client, nil)
	}
	if err != nil {
		return err
	}
	defer lock.Release()

	// Final check in case the App started listening just before we acquired the lock.
	if _, err := client.Ping(ctx); err == nil {
		_ = lock.Release()
		return fn(client, nil)
	}

	paths, st, err := control.ResolveStorage(dataDir)
	if err != nil {
		return fmt.Errorf("无法读取应用设置：%w", err)
	}
	if !paths.LibraryExists() && st.Get().LibraryDir != "" {
		return fmt.Errorf("找不到配置的文库文件夹：%s（请检查外置磁盘是否已连接）", paths.Library)
	}
	lib, err := library.Open(paths.Library)
	if err != nil {
		return fmt.Errorf("无法打开文献库：%w", err)
	}
	asst := assistant.New(lib, paths.Conversations)
	var syncMgr *davsync.Manager
	local := &control.LocalHandler{
		DataDir: dataDir,
		Paths:   paths,
		Lib:     lib,
		Asst:    asst,
		SyncEnabled: func() bool {
			return st.Get().Sync.URL != ""
		},
		NoteDeleted: func(id string) {
			if syncMgr == nil {
				syncMgr = davsync.NewManager(filepath.Join(dataDir, "sync"), lib)
			}
			syncMgr.NoteDeleted(id)
		},
	}
	return fn(nil, local)
}
