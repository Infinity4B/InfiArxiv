package control

import (
	"infiarxiv/internal/library"
	"infiarxiv/internal/translate"
)

// PingResponse is returned by GET /v1/ping.
type PingResponse struct {
	OK         bool   `json:"ok"`
	PID        int    `json:"pid"`
	DataDir    string `json:"dataDir"`
	LibraryDir string `json:"libraryDir"`
}

// PapersResponse is returned by GET /v1/papers.
type PapersResponse struct {
	LibraryDir string          `json:"libraryDir"`
	Papers     []library.Paper `json:"papers"`
}

// TagCount is a tag/category name paired with how many papers carry it.
type TagCount struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// TagsResponse is returned by GET /v1/tags.
type TagsResponse struct {
	Categories []string   `json:"categories"`
	Tags       []TagCount `json:"tags"`
}

// AddRequest asks the App to download and add arXiv papers with optional tags.
type AddRequest struct {
	Refs []string `json:"refs"`
	Tags []string `json:"tags,omitempty"`
}

// RefError records a paper ref that failed to be added.
type RefError struct {
	Ref   string `json:"ref"`
	Error string `json:"error"`
}

// AddResponse reports which papers were added, skipped, or failed.
type AddResponse struct {
	LibraryDir string          `json:"libraryDir"`
	Added      []library.Paper `json:"added"`
	Skipped    []library.Paper `json:"skipped"`
	Failed     []RefError      `json:"failed"`
}

// ImportRequest asks the App to import local PDF files with optional tags.
type ImportRequest struct {
	Paths []string `json:"paths"`
	Tags  []string `json:"tags,omitempty"`
}

// PathError records a local file path that failed to import.
type PathError struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

// ImportResponse reports imported papers and failures.
type ImportResponse struct {
	LibraryDir string          `json:"libraryDir"`
	Imported   []library.Paper `json:"imported"`
	Failed     []PathError     `json:"failed"`
}

// TagEditRequest adds or removes tags on a single paper.
type TagEditRequest struct {
	Ref  string   `json:"ref"`
	Tags []string `json:"tags"`
}

// TagRenameRequest renames a tag across the library.
type TagRenameRequest struct {
	Old string `json:"old"`
	New string `json:"new"`
}

// TagRenameResponse is returned after renaming a tag.
type TagRenameResponse struct {
	Old  string     `json:"old"`
	New  string     `json:"new"`
	Tags []TagCount `json:"tags"`
}

// StarRequest stars or unstars a paper.
type StarRequest struct {
	Ref     string `json:"ref"`
	Starred bool   `json:"starred"`
}

// RemoveRequest deletes one or more papers by ID/arXiv ref.
type RemoveRequest struct {
	Refs []string `json:"refs"`
}

// RemovedPaper identifies a paper that was deleted.
type RemovedPaper struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// RemoveResponse reports the papers deleted.
type RemoveResponse struct {
	Removed []RemovedPaper `json:"removed"`
}

// OpenRequest opens a paper in the App, optionally jumping to Page (1-based).
type OpenRequest struct {
	Ref  string `json:"ref"`
	Page int    `json:"page,omitempty"`
}

// OpenResponse confirms which paper was opened.
type OpenResponse struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Page  int    `json:"page,omitempty"`
}

// TranslateRequest enqueues a paper in the App's translation queue.
type TranslateRequest struct {
	Ref      string `json:"ref"`
	Appendix bool   `json:"appendix,omitempty"`
}

// TranslateResponse wraps the queued translation task.
type TranslateResponse struct {
	Task translate.Task `json:"task"`
}

// NoteShowRequest asks for a paper's Markdown note.
type NoteShowRequest struct {
	Ref string `json:"ref"`
}

// NoteShowResponse returns a paper's Markdown note and metadata.
type NoteShowResponse struct {
	ID     string   `json:"id"`
	Title  string   `json:"title"`
	Path   string   `json:"path"`
	Exists bool     `json:"exists"`
	Text   string   `json:"text"`
	Hash   string   `json:"hash,omitempty"`
	Images []string `json:"images"`
}

// NoteAppendRequest appends Markdown text to a paper's notes.md.
type NoteAppendRequest struct {
	Ref  string `json:"ref"`
	Text string `json:"text"`
}

// NoteAppendResponse confirms a note append.
type NoteAppendResponse struct {
	ID            string `json:"id"`
	Title         string `json:"title"`
	Path          string `json:"path"`
	Hash          string `json:"hash"`
	AppendedBytes int    `json:"appendedBytes"`
}

// NoteExportRequest exports a paper's notes.md and referenced images into OutDir.
type NoteExportRequest struct {
	Ref    string `json:"ref"`
	OutDir string `json:"outDir"`
}

// NoteExportResponse reports exported files.
type NoteExportResponse struct {
	ID           string   `json:"id"`
	Title        string   `json:"title"`
	OutDir       string   `json:"outDir"`
	MarkdownPath string   `json:"markdownPath"`
	Images       []string `json:"images"`
}

// AnnotationsListRequest asks for a paper's non-deleted highlights and annotations.
type AnnotationsListRequest struct {
	Ref string `json:"ref"`
}

// AnnotationsListResponse returns a paper's active annotations and metadata.
type AnnotationsListResponse struct {
	ID          string               `json:"id"`
	Title       string               `json:"title"`
	Path        string               `json:"path"`
	Count       int                  `json:"count"`
	Annotations []library.Annotation `json:"annotations"`
}

// ErrorResponse is returned on non-2xx responses from the control socket.
type ErrorResponse struct {
	Error string `json:"error"`
}
