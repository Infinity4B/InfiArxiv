package main

import (
	"infiarxiv/internal/control"
	"infiarxiv/internal/library"
)

// startControlServer starts the local Unix-socket JSON control server for
// the running App so the infiarxiv CLI delegates mutations to it and the UI
// updates immediately.
func startControlServer(c *core) (*control.Server, error) {
	h := &control.LocalHandler{
		DataDir: c.paths.Data,
		Paths:   c.paths,
		Lib:     c.lib,
		Asst:    c.assistant,
		Queue:   c.queue,
		SyncEnabled: func() bool {
			return c.settings.Get().Sync.URL != ""
		},
		NoteDeleted: func(id string) {
			c.sync.m.NoteDeleted(id)
		},
		OnPaperChanged: func(p library.Paper) {
			_ = PaperChanged.Broadcast(p)
		},
		OnPaperRemoved: func(id string) {
			_ = PaperRemoved.Broadcast(id)
		},
		OnCategoriesChanged: func() {
			categoriesChanged(c)
		},
		OnOpen: func(id string, page int) error {
			bringForward()
			opened.openPaperAt(id, page)
			return nil
		},
		OnTranslate: func(id string, appendix bool) (control.TranslateResponse, error) {
			if appendix {
				t, err := c.queue.TranslateAppendix(id, 0)
				return control.TranslateResponse{Task: t}, err
			}
			t, err := c.queue.Add(id, 0)
			return control.TranslateResponse{Task: t}, err
		},
		OnNoteChanged: func(id, hash string) {
			_ = NoteChanged.Broadcast(NoteChangedInfo{PaperID: id, Hash: hash, Source: "cli"})
		},
	}
	return control.StartServer(control.SocketPath(c.paths.Data), h)
}
