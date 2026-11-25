package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/draw"
	"image/png"
	"math"

	"github.com/egoist/mygo"

	"infiarxiv/internal/library"
)

// NoteChanged tells the page that a paper's notes.md changed outside the
// editor (e.g. via CLI, assistant save, or WebDAV sync). PaperID == "" means
// a sync may have changed multiple papers' notes.
var NoteChanged = mygo.NewEvent[NoteChangedInfo]("note:changed")

// NoteChangedInfo identifies which paper's note changed.
type NoteChangedInfo struct {
	PaperID string `json:"paperId"`
	Hash    string `json:"hash,omitempty"`
	Source  string `json:"source,omitempty"`
}

// SaveNoteResponse is returned by NotesService.Save. When Conflict is true,
// the file on disk changed since baseHash and Note holds the current disk state.
type SaveNoteResponse struct {
	Note     library.NoteData `json:"note"`
	Conflict bool             `json:"conflict"`
}

// ExportNoteResponse is returned by NotesService.Export.
type ExportNoteResponse struct {
	Cancelled    bool     `json:"cancelled"`
	MarkdownPath string   `json:"markdownPath,omitempty"`
	Images       []string `json:"images"`
}

// NotesService exposes per-paper Markdown notes and note images to the frontend.
type NotesService struct{}

// Get returns a paper's current Markdown note, hash, and any WebDAV conflict copies.
func (NotesService) Get(paperID string) (library.NoteData, error) {
	c, err := app.get()
	if err != nil {
		return library.NoteData{}, err
	}
	return c.lib.Note(paperID)
}

// Save saves text to <paperID>/notes.md if its current SHA-256 matches baseHash.
// On conflict, it returns Conflict: true with the latest on-disk NoteData.
func (NotesService) Save(paperID, text, baseHash string) (SaveNoteResponse, error) {
	c, err := app.get()
	if err != nil {
		return SaveNoteResponse{}, err
	}
	hadBefore := c.lib.HasNotes(paperID)
	note, err := c.lib.SaveNote(paperID, text, baseHash)
	if errors.Is(err, library.ErrNoteConflict) {
		return SaveNoteResponse{Note: note, Conflict: true}, nil
	}
	if err != nil {
		return SaveNoteResponse{}, err
	}
	hasAfter := c.lib.HasNotes(paperID)
	if hadBefore != hasAfter {
		if p, gerr := c.lib.Get(paperID); gerr == nil {
			_ = PaperChanged.Broadcast(p)
		}
	}
	return SaveNoteResponse{Note: note, Conflict: false}, nil
}

// Append appends a Markdown block to the end of <paperID>/notes.md.
func (NotesService) Append(paperID, text string) (library.NoteData, error) {
	c, err := app.get()
	if err != nil {
		return library.NoteData{}, err
	}
	hadBefore := c.lib.HasNotes(paperID)
	note, err := c.lib.AppendNote(paperID, text)
	if err != nil {
		return library.NoteData{}, err
	}
	hasAfter := c.lib.HasNotes(paperID)
	if hadBefore != hasAfter {
		if p, gerr := c.lib.Get(paperID); gerr == nil {
			_ = PaperChanged.Broadcast(p)
		}
	}
	_ = NoteChanged.Broadcast(NoteChangedInfo{PaperID: paperID, Hash: note.Hash, Source: "app"})
	return note, nil
}

// AddImage stores raw image bytes in the paper's folder as note-<hash>.<ext>.
func (NotesService) AddImage(paperID string, data []byte, mime string) (string, error) {
	c, err := app.get()
	if err != nil {
		return "", err
	}
	return c.lib.AddNoteImage(paperID, data, mime)
}

// AddImageFromPath imports an image file from disk into the paper's folder.
func (NotesService) AddImageFromPath(paperID, path string) (string, error) {
	c, err := app.get()
	if err != nil {
		return "", err
	}
	return c.lib.AddNoteImageFromPath(paperID, path)
}

// CaptureRegion captures a screenshot of the current WebView, crops the CSS
// rectangle (x, y, w, h) relative to viewport (viewportW, viewportH) at full
// native Retina resolution, and saves it as a note PNG image.
func (NotesService) CaptureRegion(paperID string, x, y, w, h, viewportW, viewportH float64) (string, error) {
	c, err := app.get()
	if err != nil {
		return "", err
	}
	if w <= 0 || h <= 0 || viewportW <= 0 || viewportH <= 0 {
		return "", errors.New("选区尺寸无效")
	}
	notifier.mu.Lock()
	win := notifier.win
	notifier.mu.Unlock()
	if win == nil {
		return "", errors.New("窗口未就绪")
	}
	raw, err := win.CapturePage()
	if err != nil {
		return "", err
	}
	cropped, err := cropPNG(raw, x, y, w, h, viewportW, viewportH)
	if err != nil {
		return "", err
	}
	return c.lib.AddNoteImage(paperID, cropped, "image/png")
}

func cropPNG(raw []byte, x, y, w, h, viewportW, viewportH float64) ([]byte, error) {
	src, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	scaleX := float64(b.Dx()) / viewportW
	scaleY := float64(b.Dy()) / viewportH
	x0 := b.Min.X + int(math.Round(x*scaleX))
	y0 := b.Min.Y + int(math.Round(y*scaleY))
	x1 := b.Min.X + int(math.Round((x+w)*scaleX))
	y1 := b.Min.Y + int(math.Round((y+h)*scaleY))
	rect := image.Rect(x0, y0, x1, y1).Intersect(b)
	if rect.Empty() {
		return nil, errors.New("截取区域超出窗口范围")
	}
	dst := image.NewRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(dst, dst.Bounds(), src, rect.Min, draw.Src)
	var out bytes.Buffer
	if err := png.Encode(&out, dst); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// CleanUnusedImages deletes note images in the paper folder not referenced by notes.md.
func (NotesService) CleanUnusedImages(paperID string) ([]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.lib.CleanUnusedNoteImages(paperID)
}

// DeleteConflict deletes a WebDAV sync conflict copy of notes.md and returns
// the updated NoteData.
func (NotesService) DeleteConflict(paperID, name string) (library.NoteData, error) {
	c, err := app.get()
	if err != nil {
		return library.NoteData{}, err
	}
	if err := c.lib.DeleteNoteConflict(paperID, name); err != nil {
		return library.NoteData{}, err
	}
	return c.lib.Note(paperID)
}

// Export asks the user to choose a destination folder and exports <title>.md
// alongside all referenced note images.
func (NotesService) Export(ctx context.Context, paperID string) (ExportNoteResponse, error) {
	c, err := app.get()
	if err != nil {
		return ExportNoteResponse{}, err
	}
	dirs, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Title:     "选择导出 Markdown 笔记的文件夹",
		Directory: true,
	})
	if err != nil {
		return ExportNoteResponse{}, err
	}
	if len(dirs) == 0 || dirs[0] == "" {
		return ExportNoteResponse{Cancelled: true, Images: []string{}}, nil
	}
	res, err := c.lib.ExportNote(paperID, dirs[0])
	if err != nil {
		return ExportNoteResponse{}, err
	}
	return ExportNoteResponse{
		Cancelled:    false,
		MarkdownPath: res.MarkdownPath,
		Images:       res.Images,
	}, nil
}

// NoteTexts returns a map of paperID -> notes.md text for keyword search across
// the sidebar and library page.
func (NotesService) NoteTexts() (map[string]string, error) {
	c, err := app.get()
	if err != nil {
		return nil, err
	}
	return c.lib.NoteTexts(), nil
}
