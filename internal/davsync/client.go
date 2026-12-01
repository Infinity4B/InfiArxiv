// Package davsync syncs the library folder with a folder on a WebDAV
// server, so several computers share their papers and translations.
//
// The client here speaks the few WebDAV methods syncing needs (PROPFIND,
// GET, PUT, MKCOL, DELETE, MOVE) over net/http: they are simple, the
// servers people use (Jianguoyun, Nextcloud, Synology, …) differ in small
// ways a client of our own can allow for, and it keeps the app free of a
// dependency for a few hundred lines.
package davsync

import (
	"context"
	"crypto/tls"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

// Entry is a file or folder on the server.
type Entry struct {
	// Path is relative to the client's folder, with "/" between names and
	// none at the end; "" is the folder itself.
	Path     string
	Dir      bool
	Size     int64
	ETag     string
	Modified time.Time
}

// Client talks to a folder on a WebDAV server.
type Client struct {
	base       *url.URL // the folder, its path ending in "/"
	user, pass string
	http       *http.Client
}

// NewClient returns a client of the folder folder, "" for the top, on the
// server at serverURL.
func NewClient(serverURL, folder, user, pass string) (*Client, error) {
	u, err := url.Parse(strings.TrimSpace(serverURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("WebDAV 地址无效，应以 https:// 或 http:// 开头")
	}
	u.RawQuery, u.Fragment, u.User = "", "", nil
	segs := []string{strings.TrimRight(u.Path, "/")}
	for _, s := range strings.Split(folder, "/") {
		s = strings.TrimSpace(s)
		if s == "" || s == "." {
			continue
		}
		if s == ".." {
			return nil, errors.New("远端文件夹无效")
		}
		segs = append(segs, s)
	}
	u.Path = strings.Join(segs, "/") + "/"
	u.RawPath = ""
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 90 * time.Second,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       60 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &Client{base: u, user: user, pass: pass, http: &http.Client{
		Transport: transport,
		// Redirects would drop the credentials or change the method.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// URL is the folder's address.
func (c *Client) URL() string { return c.base.String() }

func (c *Client) url(rel string) string {
	u := *c.base
	if rel != "" {
		u.Path += rel
	}
	return u.String()
}

// do sends a request for rel, written with a final "/" when it names a
// folder.
func (c *Client) do(ctx context.Context, method, rel string, dir bool, body io.Reader, size int64, header map[string]string) (*http.Response, error) {
	target := c.url(rel)
	if dir && rel != "" {
		target += "/"
	}
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.ContentLength = size
	}
	if c.user != "" || c.pass != "" {
		req.SetBasicAuth(c.user, c.pass)
	}
	req.Header.Set("User-Agent", "InfiArxiv")
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, netError(ctx, err)
	}
	return resp, nil
}

// ErrAuth is returned when the server rejects the user name or password.
var ErrAuth = errors.New("WebDAV 认证失败：用户名或密码错误。坚果云需要使用在“安全选项”中生成的应用密码，而不是登录密码")

// ErrCanceled is returned when a sync is stopped.
var ErrCanceled = errors.New("同步已取消")

// StatusError is a response the request did not expect.
type StatusError struct {
	Method string
	Path   string
	Code   int
}

func (e *StatusError) Error() string {
	what := e.Path
	if what == "" {
		what = "远端文件夹"
	}
	switch {
	case e.Code == http.StatusForbidden:
		return fmt.Sprintf("WebDAV 服务器拒绝访问“%s”（403），请检查账号权限和远端文件夹", what)
	case e.Code == http.StatusNotFound:
		return fmt.Sprintf("远端找不到“%s”（404）", what)
	case e.Code == http.StatusInsufficientStorage:
		return "远端存储空间已满（507）"
	case e.Code == http.StatusRequestEntityTooLarge:
		return fmt.Sprintf("“%s”超出服务器允许的文件大小（413）", what)
	case e.Code == http.StatusTooManyRequests || e.Code == http.StatusServiceUnavailable:
		return fmt.Sprintf("WebDAV 服务器繁忙或请求过于频繁（%d），请稍后再试。坚果云等服务限制了每段时间内的请求次数", e.Code)
	case e.Code >= 300 && e.Code < 400:
		return fmt.Sprintf("WebDAV 服务器要求跳转（%d），请检查地址是否完整，例如是否需要以 / 结尾", e.Code)
	case e.Code >= 500:
		return fmt.Sprintf("WebDAV 服务器出错（%d %s %s）", e.Code, e.Method, what)
	default:
		return fmt.Sprintf("WebDAV 请求失败（%d %s %s）", e.Code, e.Method, what)
	}
}

func statusError(method, rel string, resp *http.Response) error {
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrAuth
	}
	return &StatusError{Method: method, Path: rel, Code: resp.StatusCode}
}

// IsNotFound reports whether err is a 404 from the server.
func IsNotFound(err error) bool {
	var se *StatusError
	return errors.As(err, &se) && se.Code == http.StatusNotFound
}

func netError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ErrCanceled
	}
	var cert *tls.CertificateVerificationError
	if errors.As(err, &cert) {
		return fmt.Errorf("WebDAV 服务器的证书无效：%v", cert.Err)
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return fmt.Errorf("找不到 WebDAV 服务器“%s”，请检查地址和网络连接", dns.Name)
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return errors.New("连接 WebDAV 服务器超时，请检查网络连接")
	}
	return fmt.Errorf("无法连接到 WebDAV 服务器，请检查网络连接：%v", errors.Unwrap(err))
}

func drain(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
	resp.Body.Close()
}

// ErrDepth is returned when the server does not list a folder's whole tree
// at once (PROPFIND Depth: infinity).
var ErrDepth = errors.New("服务器不支持一次列出整个目录树")

const propfindBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/><d:getlastmodified/></d:prop></d:propfind>`

type multistatus struct {
	Responses []struct {
		Href     string `xml:"DAV: href"`
		Propstat []struct {
			Status string `xml:"DAV: status"`
			Prop   struct {
				ResourceType struct {
					Collection *struct{} `xml:"DAV: collection"`
				} `xml:"DAV: resourcetype"`
				Length   string `xml:"DAV: getcontentlength"`
				ETag     string `xml:"DAV: getetag"`
				Modified string `xml:"DAV: getlastmodified"`
			} `xml:"DAV: prop"`
		} `xml:"DAV: propstat"`
	} `xml:"DAV: response"`
}

// List returns the entries of the folder rel, with depth "0" (the folder
// itself), "1" (its entries) or "infinity" (all below it). The folder is
// among them. A server that will not list to depth infinity gives ErrDepth.
func (c *Client) List(ctx context.Context, rel, depth string) ([]Entry, error) {
	return c.propfind(ctx, rel, true, depth)
}

// propfind sends a PROPFIND request. Files must not have a trailing slash on
// strict WebDAV servers, while directory listings do.
func (c *Client) propfind(ctx context.Context, rel string, dir bool, depth string) ([]Entry, error) {
	resp, err := c.do(ctx, "PROPFIND", rel, dir, strings.NewReader(propfindBody), int64(len(propfindBody)), map[string]string{
		"Depth":        depth,
		"Content-Type": "application/xml; charset=utf-8",
	})
	if err != nil {
		return nil, err
	}
	defer drain(resp)
	if resp.StatusCode != http.StatusMultiStatus {
		if depth == "infinity" && resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusNotFound {
			return nil, ErrDepth
		}
		return nil, statusError("PROPFIND", rel, resp)
	}
	var ms multistatus
	if err := xml.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(&ms); err != nil {
		if ctx.Err() != nil {
			return nil, ErrCanceled
		}
		return nil, fmt.Errorf("WebDAV 服务器的回复无法读取：%w", err)
	}
	var out []Entry
	for _, r := range ms.Responses {
		p, ok := c.relPath(r.Href)
		if !ok {
			continue
		}
		e := Entry{Path: p}
		found := false
		for _, ps := range r.Propstat {
			if ps.Status != "" && !strings.Contains(ps.Status, " 200") {
				continue
			}
			found = true
			if ps.Prop.ResourceType.Collection != nil {
				e.Dir = true
			}
			if n, err := strconv.ParseInt(strings.TrimSpace(ps.Prop.Length), 10, 64); err == nil {
				e.Size = n
			}
			if etag := strings.TrimSpace(ps.Prop.ETag); etag != "" {
				e.ETag = etag
			}
			if modified := strings.TrimSpace(ps.Prop.Modified); modified != "" {
				if t, err := http.ParseTime(modified); err == nil {
					e.Modified = t
				}
			}
		}
		if found || len(r.Propstat) == 0 {
			out = append(out, e)
		}
	}
	return out, nil
}

// Stat returns the entry at rel, or an error IsNotFound tells.
func (c *Client) Stat(ctx context.Context, rel string) (Entry, error) {
	list, err := c.propfind(ctx, rel, false, "0")
	if err != nil {
		return Entry{}, err
	}
	for _, e := range list {
		if e.Path == rel {
			return e, nil
		}
	}
	return Entry{}, &StatusError{Method: "PROPFIND", Path: rel, Code: http.StatusNotFound}
}

// relPath turns an href of a response into a path relative to the folder.
func (c *Client) relPath(href string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(href))
	if err != nil {
		return "", false
	}
	p := u.Path
	base := c.base.Path
	if !strings.HasPrefix(p+"/", base) {
		return "", false
	}
	rel := strings.Trim(strings.TrimPrefix(p+"/", base), "/")
	rel = path.Clean("/" + rel)[1:]
	return rel, true
}

// Get writes the file at rel to w and returns what the server says of it.
func (c *Client) Get(ctx context.Context, rel string, w io.Writer) (Entry, error) {
	resp, err := c.do(ctx, http.MethodGet, rel, false, nil, 0, nil)
	if err != nil {
		return Entry{}, err
	}
	defer drain(resp)
	if resp.StatusCode != http.StatusOK {
		return Entry{}, statusError("GET", rel, resp)
	}
	n, err := io.Copy(w, resp.Body)
	if err != nil {
		if ctx.Err() != nil {
			return Entry{}, ErrCanceled
		}
		return Entry{}, fmt.Errorf("下载“%s”时连接中断：%w", rel, err)
	}
	if resp.ContentLength >= 0 && n != resp.ContentLength {
		return Entry{}, fmt.Errorf("下载“%s”时连接中断", rel)
	}
	e := Entry{Path: rel, Size: n, ETag: resp.Header.Get("ETag")}
	if t, err := http.ParseTime(resp.Header.Get("Last-Modified")); err == nil {
		e.Modified = t
	}
	return e, nil
}

// Put writes the file at rel with the size bytes of r.
func (c *Client) Put(ctx context.Context, rel string, r io.Reader, size int64) error {
	if r == nil {
		r = strings.NewReader("")
	}
	resp, err := c.do(ctx, http.MethodPut, rel, false, r, size, map[string]string{"Content-Type": "application/octet-stream"})
	if err != nil {
		return err
	}
	defer drain(resp)
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		return nil
	}
	return statusError("PUT", rel, resp)
}

// Mkdir makes the folder rel; one already there is fine.
func (c *Client) Mkdir(ctx context.Context, rel string) error {
	resp, err := c.do(ctx, "MKCOL", rel, true, nil, 0, nil)
	if err != nil {
		return err
	}
	defer drain(resp)
	switch resp.StatusCode {
	case http.StatusCreated, http.StatusOK, http.StatusNoContent, http.StatusMethodNotAllowed:
		return nil
	}
	return statusError("MKCOL", rel, resp)
}

// MkdirAll makes the folder rel and those above it, from the client's
// folder down; "" makes the client's folder, and its parents on the server.
func (c *Client) MkdirAll(ctx context.Context, rel string) error {
	if rel == "" {
		return c.mkBase(ctx)
	}
	parts := strings.Split(rel, "/")
	for i := range parts {
		if err := c.Mkdir(ctx, strings.Join(parts[:i+1], "/")); err != nil {
			return err
		}
	}
	return nil
}

// mkBase makes the client's folder and the folders above it on the server
// that are missing.
func (c *Client) mkBase(ctx context.Context) error {
	if _, err := c.Stat(ctx, ""); err == nil {
		return nil
	} else if !IsNotFound(err) {
		return err
	}
	segs := strings.Split(strings.Trim(c.base.Path, "/"), "/")
	for i := range segs {
		u := *c.base
		u.Path = "/" + strings.Join(segs[:i+1], "/") + "/"
		req, err := http.NewRequestWithContext(ctx, "MKCOL", u.String(), nil)
		if err != nil {
			return err
		}
		if c.user != "" || c.pass != "" {
			req.SetBasicAuth(c.user, c.pass)
		}
		resp, err := c.http.Do(req)
		if err != nil {
			return netError(ctx, err)
		}
		drain(resp)
		if resp.StatusCode == http.StatusUnauthorized {
			return ErrAuth
		}
	}
	_, err := c.Stat(ctx, "")
	return err
}

// Delete removes the file, or the folder and all in it, at rel. One not
// there is fine.
func (c *Client) Delete(ctx context.Context, rel string, dir bool) error {
	resp, err := c.do(ctx, http.MethodDelete, rel, dir, nil, 0, nil)
	if err != nil {
		return err
	}
	defer drain(resp)
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNoContent, http.StatusAccepted, http.StatusNotFound:
		return nil
	}
	return statusError("DELETE", rel, resp)
}

// Move renames the file at from to to, replacing a file there.
func (c *Client) Move(ctx context.Context, from, to string) error {
	try := func() (int, error) {
		resp, err := c.do(ctx, "MOVE", from, false, nil, 0, map[string]string{"Destination": c.url(to), "Overwrite": "T"})
		if err != nil {
			return 0, err
		}
		drain(resp)
		switch resp.StatusCode {
		case http.StatusCreated, http.StatusNoContent, http.StatusOK:
			return resp.StatusCode, nil
		}
		return resp.StatusCode, statusError("MOVE", to, resp)
	}
	code, err := try()
	if err == nil || errors.Is(err, ErrAuth) || code == 0 {
		return err
	}
	// Some servers do not overwrite on MOVE: remove the old file, and try
	// once more. Between the two the file is missing, never half written.
	if code == http.StatusPreconditionFailed || code == http.StatusMethodNotAllowed {
		if derr := c.Delete(ctx, to, false); derr != nil {
			return err
		}
		_, err = try()
	}
	return err
}
