package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"

	"infiarxiv/internal/library"
)

// Client talks to a running InfiArxiv App over its local Unix domain socket.
type Client struct {
	sockPath string
	http     *http.Client
	probe    *http.Client
}

// NewClient creates a control client for sockPath.
func NewClient(sockPath string) *Client {
	transport := func(dialTimeout time.Duration) *http.Transport {
		d := &net.Dialer{Timeout: dialTimeout}
		return &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return d.DialContext(ctx, "unix", sockPath)
			},
		}
	}
	return &Client{
		sockPath: sockPath,
		http:     &http.Client{Transport: transport(5 * time.Second), Timeout: 15 * time.Minute},
		probe:    &http.Client{Transport: transport(300 * time.Millisecond), Timeout: 1 * time.Second},
	}
}

// Ping checks whether the App is running and listening on the control socket.
func (c *Client) Ping(ctx context.Context) (PingResponse, error) {
	var out PingResponse
	err := c.do(ctx, c.probe, http.MethodGet, "/v1/ping", nil, &out)
	return out, err
}

func (c *Client) Papers(ctx context.Context) (PapersResponse, error) {
	var out PapersResponse
	err := c.do(ctx, c.http, http.MethodGet, "/v1/papers", nil, &out)
	return out, err
}

func (c *Client) Tags(ctx context.Context) (TagsResponse, error) {
	var out TagsResponse
	err := c.do(ctx, c.http, http.MethodGet, "/v1/tags", nil, &out)
	return out, err
}

func (c *Client) Add(ctx context.Context, req AddRequest) (AddResponse, error) {
	var out AddResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/add", req, &out)
	return out, err
}

func (c *Client) Import(ctx context.Context, req ImportRequest) (ImportResponse, error) {
	var out ImportResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/import", req, &out)
	return out, err
}

func (c *Client) TagAdd(ctx context.Context, req TagEditRequest) (library.Paper, error) {
	var out library.Paper
	err := c.do(ctx, c.http, http.MethodPost, "/v1/tag/add", req, &out)
	return out, err
}

func (c *Client) TagRemove(ctx context.Context, req TagEditRequest) (library.Paper, error) {
	var out library.Paper
	err := c.do(ctx, c.http, http.MethodPost, "/v1/tag/rm", req, &out)
	return out, err
}

func (c *Client) TagRename(ctx context.Context, req TagRenameRequest) (TagRenameResponse, error) {
	var out TagRenameResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/tag/rename", req, &out)
	return out, err
}

func (c *Client) Star(ctx context.Context, req StarRequest) (library.Paper, error) {
	var out library.Paper
	err := c.do(ctx, c.http, http.MethodPost, "/v1/star", req, &out)
	return out, err
}

func (c *Client) Remove(ctx context.Context, req RemoveRequest) (RemoveResponse, error) {
	var out RemoveResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/rm", req, &out)
	return out, err
}

func (c *Client) Open(ctx context.Context, req OpenRequest) (OpenResponse, error) {
	var out OpenResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/open", req, &out)
	return out, err
}

func (c *Client) Translate(ctx context.Context, req TranslateRequest) (TranslateResponse, error) {
	var out TranslateResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/translate", req, &out)
	return out, err
}

func (c *Client) NoteShow(ctx context.Context, req NoteShowRequest) (NoteShowResponse, error) {
	var out NoteShowResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/notes/show", req, &out)
	return out, err
}

func (c *Client) NoteAppend(ctx context.Context, req NoteAppendRequest) (NoteAppendResponse, error) {
	var out NoteAppendResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/notes/append", req, &out)
	return out, err
}

func (c *Client) NoteExport(ctx context.Context, req NoteExportRequest) (NoteExportResponse, error) {
	var out NoteExportResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/notes/export", req, &out)
	return out, err
}

func (c *Client) AnnotationsList(ctx context.Context, req AnnotationsListRequest) (AnnotationsListResponse, error) {
	var out AnnotationsListResponse
	err := c.do(ctx, c.http, http.MethodPost, "/v1/annotations/list", req, &out)
	return out, err
}

func (c *Client) do(ctx context.Context, hc *http.Client, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var er ErrorResponse
		if json.Unmarshal(raw, &er) == nil && er.Error != "" {
			return errors.New(er.Error)
		}
		return fmt.Errorf("应用控制接口返回 HTTP %d", resp.StatusCode)
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("无法解析应用响应：%w", err)
		}
	}
	return nil
}
