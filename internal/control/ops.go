package control

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/assistant"
	"infiarxiv/internal/library"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/translate"
)

// LocalHandler executes control operations directly against a library.
// Both the App's control server and the CLI's direct mode use it so their
// semantics (including tag handling and sync deletion tombstones) match.
type LocalHandler struct {
	DataDir string
	Paths   storage.Paths
	Lib     *library.Library
	Asst    *assistant.Assistant
	Queue   *translate.Queue

	// SyncEnabled reports whether WebDAV sync is configured (Sync.URL != ""),
	// in which case NoteDeleted records a deletion tombstone.
	SyncEnabled func() bool
	NoteDeleted func(id string)

	// Optional hooks used by the running App.
	OnPaperChanged      func(p library.Paper)
	OnPaperRemoved      func(id string)
	OnCategoriesChanged func()
	OnOpen              func(id string, page int) error
	OnTranslate         func(id string, appendix bool) (TranslateResponse, error)
	OnNoteChanged       func(id, hash string)
}

func (h *LocalHandler) Ping(context.Context) (PingResponse, error) {
	return PingResponse{
		OK:         true,
		PID:        os.Getpid(),
		DataDir:    h.DataDir,
		LibraryDir: h.Lib.Root(),
	}, nil
}

func (h *LocalHandler) Papers(context.Context) (PapersResponse, error) {
	return PapersResponse{
		LibraryDir: h.Lib.Root(),
		Papers:     h.Lib.List(),
	}, nil
}

func (h *LocalHandler) Tags(context.Context) (TagsResponse, error) {
	cats := h.Lib.Categories()
	if cats == nil {
		cats = []string{}
	}
	return TagsResponse{
		Categories: cats,
		Tags:       CountTags(cats, h.Lib.List()),
	}, nil
}

func cleanTagArgs(tags []string) ([]string, error) {
	out := make([]string, 0, len(tags))
	for _, raw := range tags {
		name, err := library.CategoryName(raw)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(out, name) {
			out = append(out, name)
		}
	}
	return out, nil
}

func (h *LocalHandler) Add(ctx context.Context, req AddRequest) (AddResponse, error) {
	if len(req.Refs) == 0 {
		return AddResponse{}, errors.New("请提供至少一个 arXiv 编号或链接")
	}
	tags, err := cleanTagArgs(req.Tags)
	if err != nil {
		return AddResponse{}, err
	}
	res := AddResponse{
		LibraryDir: h.Lib.Root(),
		Added:      []library.Paper{},
		Skipped:    []library.Paper{},
		Failed:     []RefError{},
	}
	for _, ref := range req.Refs {
		bare, version, ok := arxiv.ParseID(ref)
		if !ok {
			res.Failed = append(res.Failed, RefError{Ref: ref, Error: "无效的 arXiv 编号或链接"})
			continue
		}
		id := library.IDForArxiv(bare)
		if existing, err := h.Lib.Get(id); err == nil {
			res.Skipped = append(res.Skipped, existing)
			continue
		}
		meta, err := arxiv.Get(ctx, bare+version)
		if err != nil {
			res.Failed = append(res.Failed, RefError{Ref: ref, Error: err.Error()})
			continue
		}
		tmp, err := os.MkdirTemp("", "infiarxiv-cli-dl-")
		if err != nil {
			res.Failed = append(res.Failed, RefError{Ref: ref, Error: err.Error()})
			continue
		}
		dest := filepath.Join(tmp, "paper.pdf")
		err = arxiv.Download(ctx, meta.PDFURL, dest, nil)
		if err != nil {
			_ = os.RemoveAll(tmp)
			res.Failed = append(res.Failed, RefError{Ref: ref, Error: err.Error()})
			continue
		}
		p, err := h.Lib.AddArxiv(meta, dest)
		_ = os.RemoveAll(tmp)
		if err != nil {
			res.Failed = append(res.Failed, RefError{Ref: ref, Error: err.Error()})
			continue
		}
		for _, t := range tags {
			if tp, terr := h.Lib.AddTag(p.ID, t); terr == nil {
				p = tp
			}
		}
		if h.OnPaperChanged != nil {
			h.OnPaperChanged(p)
		}
		if len(tags) > 0 && h.OnCategoriesChanged != nil {
			h.OnCategoriesChanged()
		}
		res.Added = append(res.Added, p)
	}
	return res, nil
}

func (h *LocalHandler) Import(_ context.Context, req ImportRequest) (ImportResponse, error) {
	if len(req.Paths) == 0 {
		return ImportResponse{}, errors.New("请提供至少一个 PDF 文件路径")
	}
	tags, err := cleanTagArgs(req.Tags)
	if err != nil {
		return ImportResponse{}, err
	}
	res := ImportResponse{
		LibraryDir: h.Lib.Root(),
		Imported:   []library.Paper{},
		Failed:     []PathError{},
	}
	for _, path := range req.Paths {
		p, err := h.Lib.Import(path)
		if err != nil {
			res.Failed = append(res.Failed, PathError{Path: path, Error: err.Error()})
			continue
		}
		for _, t := range tags {
			if tp, terr := h.Lib.AddTag(p.ID, t); terr == nil {
				p = tp
			}
		}
		if h.OnPaperChanged != nil {
			h.OnPaperChanged(p)
		}
		if len(tags) > 0 && h.OnCategoriesChanged != nil {
			h.OnCategoriesChanged()
		}
		res.Imported = append(res.Imported, p)
	}
	return res, nil
}

func (h *LocalHandler) TagAdd(_ context.Context, req TagEditRequest) (library.Paper, error) {
	if len(req.Tags) == 0 {
		return library.Paper{}, errors.New("请提供至少一个标签")
	}
	tags, err := cleanTagArgs(req.Tags)
	if err != nil {
		return library.Paper{}, err
	}
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return library.Paper{}, err
	}
	for _, t := range tags {
		p, err = h.Lib.AddTag(p.ID, t)
		if err != nil {
			return library.Paper{}, err
		}
	}
	if h.OnPaperChanged != nil {
		h.OnPaperChanged(p)
	}
	if h.OnCategoriesChanged != nil {
		h.OnCategoriesChanged()
	}
	return p, nil
}

func (h *LocalHandler) TagRemove(_ context.Context, req TagEditRequest) (library.Paper, error) {
	if len(req.Tags) == 0 {
		return library.Paper{}, errors.New("请提供至少一个标签")
	}
	drop, err := cleanTagArgs(req.Tags)
	if err != nil {
		return library.Paper{}, err
	}
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return library.Paper{}, err
	}
	keep := make([]string, 0, len(p.Tags))
	for _, t := range p.Tags {
		if !slices.Contains(drop, t) {
			keep = append(keep, t)
		}
	}
	p, err = h.Lib.SetTags(p.ID, keep)
	if err != nil {
		return library.Paper{}, err
	}
	if h.OnPaperChanged != nil {
		h.OnPaperChanged(p)
	}
	if h.OnCategoriesChanged != nil {
		h.OnCategoriesChanged()
	}
	return p, nil
}

func (h *LocalHandler) TagRename(_ context.Context, req TagRenameRequest) (TagRenameResponse, error) {
	oldName, err := library.CategoryName(req.Old)
	if err != nil {
		return TagRenameResponse{}, err
	}
	newName, err := library.CategoryName(req.New)
	if err != nil {
		return TagRenameResponse{}, err
	}
	cats, err := h.Lib.RenameCategory(oldName, newName)
	if err != nil {
		return TagRenameResponse{}, err
	}
	if h.OnCategoriesChanged != nil {
		h.OnCategoriesChanged()
	}
	return TagRenameResponse{
		Old:  oldName,
		New:  newName,
		Tags: CountTags(cats, h.Lib.List()),
	}, nil
}

func (h *LocalHandler) Star(_ context.Context, req StarRequest) (library.Paper, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return library.Paper{}, err
	}
	p, err = h.Lib.Update(p.ID, func(p *library.Paper) { p.Starred = req.Starred })
	if err != nil {
		return library.Paper{}, err
	}
	if h.OnPaperChanged != nil {
		h.OnPaperChanged(p)
	}
	return p, nil
}

func (h *LocalHandler) Remove(_ context.Context, req RemoveRequest) (RemoveResponse, error) {
	if len(req.Refs) == 0 {
		return RemoveResponse{}, errors.New("请提供至少一个论文 ID")
	}
	all := h.Lib.List()
	var targets []library.Paper
	seen := map[string]bool{}
	for _, ref := range req.Refs {
		p, err := ResolvePaper(all, ref)
		if err != nil {
			return RemoveResponse{}, err
		}
		if seen[p.ID] {
			continue
		}
		seen[p.ID] = true
		targets = append(targets, p)
	}
	syncing := h.SyncEnabled != nil && h.SyncEnabled()
	res := RemoveResponse{Removed: []RemovedPaper{}}
	var errs []error
	for _, p := range targets {
		if h.Queue != nil {
			h.Queue.CancelFor(p.ID)
		}
		if h.Asst != nil && h.Asst.Count(p.ID) > 0 {
			if err := h.Asst.KeepTitle(p.ID, p.Title); err != nil {
				errs = append(errs, err)
				continue
			}
		}
		if err := h.Lib.Delete(p.ID); err != nil {
			errs = append(errs, err)
			continue
		}
		if syncing && h.NoteDeleted != nil {
			h.NoteDeleted(p.ID)
		}
		if h.Paths.Logs != "" {
			storage.RemovePaperFiles(h.Paths, p.ID)
		}
		if h.OnPaperRemoved != nil {
			h.OnPaperRemoved(p.ID)
		}
		res.Removed = append(res.Removed, RemovedPaper{ID: p.ID, Title: p.Title})
	}
	if len(errs) > 0 {
		return res, errors.Join(errs...)
	}
	return res, nil
}

func (h *LocalHandler) Open(_ context.Context, req OpenRequest) (OpenResponse, error) {
	if req.Page < 0 {
		return OpenResponse{}, errors.New("页码不能为负数")
	}
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return OpenResponse{}, err
	}
	if h.OnOpen == nil {
		return OpenResponse{}, errors.New("InfiArxiv 未运行")
	}
	if err := h.OnOpen(p.ID, req.Page); err != nil {
		return OpenResponse{}, err
	}
	return OpenResponse{ID: p.ID, Title: p.Title, Page: req.Page}, nil
}

func (h *LocalHandler) Translate(_ context.Context, req TranslateRequest) (TranslateResponse, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return TranslateResponse{}, err
	}
	if h.OnTranslate == nil {
		return TranslateResponse{}, fmt.Errorf("InfiArxiv 未运行，无法提交翻译任务。请先打开 InfiArxiv 后再试。")
	}
	return h.OnTranslate(p.ID, req.Appendix)
}

func (h *LocalHandler) NoteShow(_ context.Context, req NoteShowRequest) (NoteShowResponse, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return NoteShowResponse{}, err
	}
	n, err := h.Lib.Note(p.ID)
	if err != nil {
		return NoteShowResponse{}, err
	}
	imgs := library.ExtractNoteImages(n.Text)
	if imgs == nil {
		imgs = []string{}
	}
	return NoteShowResponse{
		ID:     p.ID,
		Title:  p.Title,
		Path:   h.Lib.NotePath(p.ID),
		Exists: n.Exists,
		Text:   n.Text,
		Hash:   n.Hash,
		Images: imgs,
	}, nil
}

func (h *LocalHandler) NoteAppend(_ context.Context, req NoteAppendRequest) (NoteAppendResponse, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return NoteAppendResponse{}, err
	}
	hadBefore := h.Lib.HasNotes(p.ID)
	n, err := h.Lib.AppendNote(p.ID, req.Text)
	if err != nil {
		return NoteAppendResponse{}, err
	}
	if hadBefore != h.Lib.HasNotes(p.ID) && h.OnPaperChanged != nil {
		if updated, gerr := h.Lib.Get(p.ID); gerr == nil {
			h.OnPaperChanged(updated)
		}
	}
	if h.OnNoteChanged != nil {
		h.OnNoteChanged(p.ID, n.Hash)
	}
	return NoteAppendResponse{
		ID:            p.ID,
		Title:         p.Title,
		Path:          h.Lib.NotePath(p.ID),
		Hash:          n.Hash,
		AppendedBytes: len(req.Text),
	}, nil
}

func (h *LocalHandler) NoteExport(_ context.Context, req NoteExportRequest) (NoteExportResponse, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return NoteExportResponse{}, err
	}
	res, err := h.Lib.ExportNote(p.ID, req.OutDir)
	if err != nil {
		return NoteExportResponse{}, err
	}
	imgs := res.Images
	if imgs == nil {
		imgs = []string{}
	}
	return NoteExportResponse{
		ID:           p.ID,
		Title:        p.Title,
		OutDir:       req.OutDir,
		MarkdownPath: res.MarkdownPath,
		Images:       imgs,
	}, nil
}

func (h *LocalHandler) AnnotationsList(_ context.Context, req AnnotationsListRequest) (AnnotationsListResponse, error) {
	p, err := ResolvePaper(h.Lib.List(), req.Ref)
	if err != nil {
		return AnnotationsListResponse{}, err
	}
	anns, err := h.Lib.Annotations(p.ID)
	if err != nil {
		return AnnotationsListResponse{}, err
	}
	if anns == nil {
		anns = []library.Annotation{}
	}
	return AnnotationsListResponse{
		ID:          p.ID,
		Title:       p.Title,
		Path:        h.Lib.AnnotationsPath(p.ID),
		Count:       len(anns),
		Annotations: anns,
	}, nil
}
