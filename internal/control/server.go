package control

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"infiarxiv/internal/library"
)

// Handler handles control requests inside the running App (or a test server).
type Handler interface {
	Ping(ctx context.Context) (PingResponse, error)
	Papers(ctx context.Context) (PapersResponse, error)
	Tags(ctx context.Context) (TagsResponse, error)
	Add(ctx context.Context, req AddRequest) (AddResponse, error)
	Import(ctx context.Context, req ImportRequest) (ImportResponse, error)
	TagAdd(ctx context.Context, req TagEditRequest) (library.Paper, error)
	TagRemove(ctx context.Context, req TagEditRequest) (library.Paper, error)
	TagRename(ctx context.Context, req TagRenameRequest) (TagRenameResponse, error)
	Star(ctx context.Context, req StarRequest) (library.Paper, error)
	Remove(ctx context.Context, req RemoveRequest) (RemoveResponse, error)
	Open(ctx context.Context, req OpenRequest) (OpenResponse, error)
	Translate(ctx context.Context, req TranslateRequest) (TranslateResponse, error)
	NoteShow(ctx context.Context, req NoteShowRequest) (NoteShowResponse, error)
	NoteAppend(ctx context.Context, req NoteAppendRequest) (NoteAppendResponse, error)
	NoteExport(ctx context.Context, req NoteExportRequest) (NoteExportResponse, error)
	AnnotationsList(ctx context.Context, req AnnotationsListRequest) (AnnotationsListResponse, error)
}

// Server serves the JSON control API strictly over a local Unix domain socket.
type Server struct {
	path string
	ln   net.Listener
	srv  *http.Server
}

// StartServer listens on the Unix socket sockPath with mode 0600 and serves h.
// It never listens on TCP. Any stale socket file at sockPath is removed first.
func StartServer(sockPath string, h Handler) (*Server, error) {
	if err := os.MkdirAll(filepath.Dir(sockPath), 0o700); err != nil {
		return nil, err
	}
	if _, err := os.Lstat(sockPath); err == nil {
		_ = os.Remove(sockPath)
	}
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, err
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(sockPath, 0o600); err != nil {
			ln.Close()
			_ = os.Remove(sockPath)
			return nil, err
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/ping", func(w http.ResponseWriter, r *http.Request) {
		res, err := h.Ping(r.Context())
		writeResult(w, res, err)
	})
	mux.HandleFunc("GET /v1/papers", func(w http.ResponseWriter, r *http.Request) {
		res, err := h.Papers(r.Context())
		writeResult(w, res, err)
	})
	mux.HandleFunc("GET /v1/tags", func(w http.ResponseWriter, r *http.Request) {
		res, err := h.Tags(r.Context())
		writeResult(w, res, err)
	})
	mux.HandleFunc("POST /v1/add", handleJSON(func(ctx context.Context, req AddRequest) (any, error) {
		return h.Add(ctx, req)
	}))
	mux.HandleFunc("POST /v1/import", handleJSON(func(ctx context.Context, req ImportRequest) (any, error) {
		return h.Import(ctx, req)
	}))
	mux.HandleFunc("POST /v1/tag/add", handleJSON(func(ctx context.Context, req TagEditRequest) (any, error) {
		return h.TagAdd(ctx, req)
	}))
	mux.HandleFunc("POST /v1/tag/rm", handleJSON(func(ctx context.Context, req TagEditRequest) (any, error) {
		return h.TagRemove(ctx, req)
	}))
	mux.HandleFunc("POST /v1/tag/rename", handleJSON(func(ctx context.Context, req TagRenameRequest) (any, error) {
		return h.TagRename(ctx, req)
	}))
	mux.HandleFunc("POST /v1/star", handleJSON(func(ctx context.Context, req StarRequest) (any, error) {
		return h.Star(ctx, req)
	}))
	mux.HandleFunc("POST /v1/rm", handleJSON(func(ctx context.Context, req RemoveRequest) (any, error) {
		return h.Remove(ctx, req)
	}))
	mux.HandleFunc("POST /v1/open", handleJSON(func(ctx context.Context, req OpenRequest) (any, error) {
		return h.Open(ctx, req)
	}))
	mux.HandleFunc("POST /v1/translate", handleJSON(func(ctx context.Context, req TranslateRequest) (any, error) {
		return h.Translate(ctx, req)
	}))
	mux.HandleFunc("POST /v1/notes/show", handleJSON(func(ctx context.Context, req NoteShowRequest) (any, error) {
		return h.NoteShow(ctx, req)
	}))
	mux.HandleFunc("POST /v1/notes/append", handleJSON(func(ctx context.Context, req NoteAppendRequest) (any, error) {
		return h.NoteAppend(ctx, req)
	}))
	mux.HandleFunc("POST /v1/notes/export", handleJSON(func(ctx context.Context, req NoteExportRequest) (any, error) {
		return h.NoteExport(ctx, req)
	}))
	mux.HandleFunc("POST /v1/annotations/list", handleJSON(func(ctx context.Context, req AnnotationsListRequest) (any, error) {
		return h.AnnotationsList(ctx, req)
	}))

	s := &Server{
		path: sockPath,
		ln:   ln,
		srv:  &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second},
	}
	go func() {
		if err := s.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) && !strings.Contains(err.Error(), "closed") {
			// Best-effort; errors after Close are expected.
		}
	}()
	return s, nil
}

// Close shuts down the control server and removes the socket file.
func (s *Server) Close() error {
	if s == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := s.srv.Shutdown(ctx)
	_ = s.ln.Close()
	_ = os.Remove(s.path)
	return err
}

// Path returns the Unix socket path.
func (s *Server) Path() string { return s.path }

func handleJSON[Req any](fn func(context.Context, Req) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req Req
		body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
		if err != nil {
			writeError(w, http.StatusBadRequest, "读取请求失败："+err.Error())
			return
		}
		if len(body) > 0 {
			if err := json.Unmarshal(body, &req); err != nil {
				writeError(w, http.StatusBadRequest, "请求格式无效："+err.Error())
				return
			}
		}
		res, err := fn(r.Context(), req)
		writeResult(w, res, err)
	}
}

func writeResult(w http.ResponseWriter, v any, err error) {
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(ErrorResponse{Error: msg})
}
