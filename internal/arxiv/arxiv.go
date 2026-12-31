// Package arxiv searches arXiv and downloads papers.
package arxiv

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"infiarxiv/internal/fsutil"
)

// Paper is an arXiv entry.
type Paper struct {
	ID         string   `json:"id"`      // e.g. 2401.01234 or hep-th/9901001, without version
	Version    string   `json:"version"` // e.g. v2
	Title      string   `json:"title"`
	Authors    []string `json:"authors"`
	Abstract   string   `json:"abstract"`
	Categories []string `json:"categories"`
	Published  string   `json:"published"`
	Updated    string   `json:"updated"`
	Comment    string   `json:"comment,omitempty"`
	PDFURL     string   `json:"pdfUrl"`
	AbsURL     string   `json:"absUrl"`
}

// SearchResult is one page of results.
type SearchResult struct {
	Total  int     `json:"total"`
	Start  int     `json:"start"`
	Papers []Paper `json:"papers"`
}

var (
	client        = &http.Client{Timeout: 90 * time.Second}
	apiBase       = "https://export.arxiv.org"
	webBase       = "https://arxiv.org"
	paceGap       = 3 * time.Second
	allowTestHost = ""
)

// SetEndpointsForTest redirects arXiv API, abstract page, and PDF requests
// to base (e.g. an httptest.Server URL) and disables request pacing. Call
// the returned function to restore production settings.
func SetEndpointsForTest(base string) func() {
	u, err := url.Parse(base)
	if err != nil {
		panic(err)
	}
	prevAPI, prevWeb, prevGap, prevHost := apiBase, webBase, paceGap, allowTestHost
	apiBase = strings.TrimRight(base, "/")
	webBase = strings.TrimRight(base, "/")
	paceGap = 0
	allowTestHost = u.Host
	paceMu.Lock()
	lastCall = time.Time{}
	paceMu.Unlock()
	return func() {
		apiBase, webBase, paceGap, allowTestHost = prevAPI, prevWeb, prevGap, prevHost
		paceMu.Lock()
		lastCall = time.Time{}
		paceMu.Unlock()
	}
}

// userAgent identifies the app to arXiv, as its API terms ask.
const userAgent = "InfiArxiv/0.1 (desktop paper reader)"

var (
	newID = regexp.MustCompile(`(\d{4}\.\d{4,5})(v\d+)?`)
	oldID = regexp.MustCompile(`([a-z\-]+(?:\.[A-Z]{2})?/\d{7})(v\d+)?`)
)

// ParseID finds an arXiv identifier in s: a bare ID or an abs/pdf URL.
func ParseID(s string) (id, version string, ok bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", "", false
	}
	s = strings.TrimPrefix(strings.TrimPrefix(s, "arXiv:"), "arxiv:")
	if m := newID.FindStringSubmatch(s); m != nil && (looksLikeID(s) || strings.Contains(s, "arxiv.org")) {
		return m[1], m[2], true
	}
	if m := oldID.FindStringSubmatch(s); m != nil && (looksLikeID(s) || strings.Contains(s, "arxiv.org")) {
		return m[1], m[2], true
	}
	return "", "", false
}

func looksLikeID(s string) bool {
	return regexp.MustCompile(`^(\d{4}\.\d{4,5}|[a-z\-]+(\.[A-Z]{2})?/\d{7})(v\d+)?$`).MatchString(s)
}

type atomFeed struct {
	Total   int         `xml:"totalResults"`
	Start   int         `xml:"startIndex"`
	Entries []atomEntry `xml:"entry"`
}

type atomEntry struct {
	ID        string `xml:"id"`
	Title     string `xml:"title"`
	Summary   string `xml:"summary"`
	Published string `xml:"published"`
	Updated   string `xml:"updated"`
	Comment   string `xml:"comment"`
	Authors   []struct {
		Name string `xml:"name"`
	} `xml:"author"`
	Links []struct {
		Href  string `xml:"href,attr"`
		Type  string `xml:"type,attr"`
		Title string `xml:"title,attr"`
	} `xml:"link"`
	Categories []struct {
		Term string `xml:"term,attr"`
	} `xml:"category"`
}

var spaces = regexp.MustCompile(`\s+`)

func clean(s string) string { return strings.TrimSpace(spaces.ReplaceAllString(s, " ")) }

func (e atomEntry) paper() (Paper, bool) {
	id, version, ok := ParseID(e.ID)
	if !ok {
		return Paper{}, false
	}
	p := Paper{
		ID: id, Version: version,
		Title:     clean(e.Title),
		Abstract:  clean(e.Summary),
		Published: e.Published, Updated: e.Updated,
		Comment: clean(e.Comment),
		AbsURL:  webBase + "/abs/" + id + version,
		PDFURL:  webBase + "/pdf/" + id + version,
	}
	for _, a := range e.Authors {
		p.Authors = append(p.Authors, clean(a.Name))
	}
	for _, c := range e.Categories {
		p.Categories = append(p.Categories, c.Term)
	}
	for _, l := range e.Links {
		if l.Title == "pdf" && strings.HasPrefix(l.Href, "http") {
			if allowTestHost != "" {
				if lu, err := url.Parse(l.Href); err == nil && (lu.Host == "arxiv.org" || lu.Host == "export.arxiv.org" || lu.Host == "www.arxiv.org") {
					p.PDFURL = webBase + lu.Path
					continue
				}
				p.PDFURL = l.Href
				continue
			}
			p.PDFURL = strings.Replace(l.Href, "http://", "https://", 1)
		}
	}
	return p, true
}

// arXiv asks API clients to leave three seconds between requests.
var (
	paceMu   sync.Mutex
	lastCall time.Time
)

func pace(ctx context.Context) error {
	paceMu.Lock()
	defer paceMu.Unlock()
	if paceGap <= 0 {
		return nil
	}
	if wait := time.Until(lastCall.Add(paceGap)); wait > 0 {
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	lastCall = time.Now()
	return nil
}

func query(ctx context.Context, params url.Values) (SearchResult, error) {
	var resp *http.Response
	for attempt := 0; ; attempt++ {
		if err := pace(ctx); err != nil {
			return SearchResult{}, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBase+"/api/query?"+params.Encode(), nil)
		if err != nil {
			return SearchResult{}, err
		}
		req.Header.Set("User-Agent", userAgent)
		resp, err = client.Do(req)
		if err != nil {
			return SearchResult{}, fmt.Errorf("无法连接 arXiv：%w", err)
		}
		if (resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable) && attempt < 3 {
			resp.Body.Close()
			wait := time.Duration(attempt+1) * 4 * time.Second
			if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && s > 0 && s <= 60 {
				wait = time.Duration(s) * time.Second
			}
			select {
			case <-time.After(wait):
				continue
			case <-ctx.Done():
				return SearchResult{}, ctx.Err()
			}
		}
		break
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		return SearchResult{}, errors.New("arXiv 请求过于频繁，请稍等片刻再试")
	}
	if resp.StatusCode != http.StatusOK {
		return SearchResult{}, fmt.Errorf("arXiv 返回 HTTP %d", resp.StatusCode)
	}
	var feed atomFeed
	if err := xml.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(&feed); err != nil {
		return SearchResult{}, fmt.Errorf("arXiv 结果无法解析：%w", err)
	}
	out := SearchResult{Total: feed.Total, Start: feed.Start, Papers: []Paper{}}
	for _, e := range feed.Entries {
		if p, ok := e.paper(); ok {
			out.Papers = append(out.Papers, p)
		}
	}
	return out, nil
}

// SortBy orders search results.
type SortBy string

const (
	SortRelevance SortBy = "relevance"
	SortSubmitted SortBy = "submittedDate"
	SortUpdated   SortBy = "lastUpdatedDate"
)

var fieldPrefixRE = regexp.MustCompile(`\b(ti|au|abs|co|jr|cat|rn|all):`)

// luceneStopWords matches Apache Lucene's ENGLISH_STOP_WORDS_SET, which arXiv
// drops from its text index. Requiring any of them with AND (e.g. "all:is")
// empties the result set for titles like "Attention Is All You Need".
var luceneStopWords = map[string]bool{
	"a": true, "an": true, "and": true, "are": true, "as": true, "at": true,
	"be": true, "but": true, "by": true,
	"for": true,
	"if":  true, "in": true, "into": true, "is": true, "it": true,
	"no": true, "not": true,
	"of": true, "on": true, "or": true,
	"such": true,
	"that": true, "the": true, "their": true, "then": true, "there": true,
	"these": true, "they": true, "this": true, "to": true,
	"was": true, "will": true, "with": true,
}

type queryTokenKind int

const (
	tokenWord queryTokenKind = iota
	tokenPhrase
	tokenOp
)

type queryToken struct {
	kind queryTokenKind
	text string
}

func cleanPhrase(s string) string {
	s = strings.NewReplacer(`"`, " ", `\`, " ").Replace(s)
	return clean(s)
}

func cleanTerm(s string) string {
	for {
		prev := s
		s = strings.Trim(s, ".,;:!?\"'“”‘’\\")
		switch {
		case strings.HasPrefix(s, "(") && strings.HasSuffix(s, ")"):
			s = s[1 : len(s)-1]
		case strings.HasPrefix(s, "(") && !strings.Contains(s, ")"):
			s = s[1:]
		case strings.HasSuffix(s, ")") && !strings.Contains(s, "("):
			s = s[:len(s)-1]
		case strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]"):
			s = s[1 : len(s)-1]
		case strings.HasPrefix(s, "[") && !strings.Contains(s, "]"):
			s = s[1:]
		case strings.HasSuffix(s, "]") && !strings.Contains(s, "["):
			s = s[:len(s)-1]
		case strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}"):
			s = s[1 : len(s)-1]
		case strings.HasPrefix(s, "{") && !strings.Contains(s, "}"):
			s = s[1:]
		case strings.HasSuffix(s, "}") && !strings.Contains(s, "{"):
			s = s[:len(s)-1]
		}
		if s == prev {
			return s
		}
	}
}

func formatAllTerm(term string) string {
	if strings.ContainsAny(term, "()[]{}:^~*?\"\\") {
		p := cleanPhrase(term)
		if p == "" {
			return ""
		}
		return `all:"` + p + `"`
	}
	return "all:" + term
}

// tokenizeQuery splits a plain query into words, double-quoted phrases, and
// explicit uppercase boolean operators (AND, OR, ANDNOT). Unclosed quotes are
// treated as ordinary text so malformed queries never break arXiv syntax.
func tokenizeQuery(q string) []queryToken {
	rs := []rune(q)
	var tokens []queryToken
	for i := 0; i < len(rs); {
		for i < len(rs) && unicode.IsSpace(rs[i]) {
			i++
		}
		if i >= len(rs) {
			break
		}
		if rs[i] == '"' {
			j := i + 1
			for j < len(rs) && rs[j] != '"' {
				j++
			}
			if j < len(rs) {
				if phrase := cleanPhrase(string(rs[i+1 : j])); phrase != "" {
					tokens = append(tokens, queryToken{kind: tokenPhrase, text: phrase})
				}
				i = j + 1
				continue
			}
			i++
			continue
		}
		j := i
		for j < len(rs) && !unicode.IsSpace(rs[j]) && rs[j] != '"' {
			j++
		}
		word := string(rs[i:j])
		if word == "AND" || word == "OR" || word == "ANDNOT" {
			tokens = append(tokens, queryToken{kind: tokenOp, text: word})
		} else {
			tokens = append(tokens, queryToken{kind: tokenWord, text: word})
		}
		i = j
	}
	return tokens
}

// buildSearchQuery turns user input into an arXiv API search_query expression.
// Queries that already use arXiv field prefixes (ti:, au:, cat:, …) are passed
// through as is. Plain queries preserve quoted phrases and uppercase boolean
// operators, drop Lucene stop words from AND clauses (otherwise titles like
// "Attention Is All You Need" match nothing), and boost exact phrase matches
// alongside the keyword AND clause.
func buildSearchQuery(q string) string {
	q = strings.TrimSpace(q)
	if q == "" || fieldPrefixRE.MatchString(q) {
		return q
	}
	tokens := tokenizeQuery(q)
	if len(tokens) == 0 {
		return q
	}
	hasExplicit := false
	for _, tok := range tokens {
		if tok.kind == tokenPhrase || tok.kind == tokenOp {
			hasExplicit = true
			break
		}
	}
	if hasExplicit {
		var parts []string
		pendingOp := ""
		for _, tok := range tokens {
			switch tok.kind {
			case tokenOp:
				if len(parts) > 0 {
					pendingOp = tok.text
				}
			case tokenPhrase:
				if len(parts) > 0 {
					if pendingOp != "" {
						parts = append(parts, pendingOp)
					} else {
						parts = append(parts, "AND")
					}
					pendingOp = ""
				}
				parts = append(parts, `all:"`+tok.text+`"`)
			case tokenWord:
				w := cleanTerm(tok.text)
				if w == "" || luceneStopWords[strings.ToLower(w)] {
					continue
				}
				formatted := formatAllTerm(w)
				if formatted == "" {
					continue
				}
				if len(parts) > 0 {
					if pendingOp != "" {
						parts = append(parts, pendingOp)
					} else {
						parts = append(parts, "AND")
					}
					pendingOp = ""
				}
				parts = append(parts, formatted)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, " ")
		}
		if phrase := cleanPhrase(q); phrase != "" {
			return `all:"` + phrase + `"`
		}
		return q
	}

	var rawTerms []string
	var terms []string
	for _, tok := range tokens {
		w := cleanTerm(tok.text)
		if w == "" {
			continue
		}
		rawTerms = append(rawTerms, w)
		if !luceneStopWords[strings.ToLower(w)] {
			if formatted := formatAllTerm(w); formatted != "" {
				terms = append(terms, formatted)
			}
		}
	}
	phrase := cleanPhrase(q)
	if len(terms) == 0 {
		if len(rawTerms) > 1 && phrase != "" {
			return `all:"` + phrase + `"`
		}
		if len(rawTerms) == 1 {
			if formatted := formatAllTerm(rawTerms[0]); formatted != "" {
				return formatted
			}
		}
		return q
	}
	if len(rawTerms) == 1 {
		return terms[0]
	}
	if len(terms) == 1 {
		return `all:"` + phrase + `" OR ` + terms[0]
	}
	return `all:"` + phrase + `" OR (` + strings.Join(terms, " AND ") + `)`
}

func hasExplicitBooleanOp(q string) bool {
	for _, tok := range tokenizeQuery(q) {
		if tok.kind == tokenOp {
			return true
		}
	}
	return false
}

func normalizeTitle(s string) string {
	var b strings.Builder
	inSpace := true
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			inSpace = false
		} else if !inSpace {
			b.WriteByte(' ')
			inSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

// promoteExactTitle stably moves papers whose normalized title exactly equals
// the user's query to the front of the first relevance-sorted page.
func promoteExactTitle(q string, papers []Paper) {
	if len(papers) < 2 || fieldPrefixRE.MatchString(q) || hasExplicitBooleanOp(q) {
		return
	}
	want := normalizeTitle(q)
	if want == "" {
		return
	}
	exact := make([]Paper, 0, len(papers))
	rest := make([]Paper, 0, len(papers))
	for _, p := range papers {
		if normalizeTitle(p.Title) == want {
			exact = append(exact, p)
		} else {
			rest = append(rest, p)
		}
	}
	if len(exact) == 0 || len(exact) == len(papers) {
		return
	}
	copy(papers, exact)
	copy(papers[len(exact):], rest)
}

// Search runs a query. A query that is an arXiv ID or URL looks that paper
// up; one that already uses arXiv's field syntax (ti:, au:, cat:, …) is
// passed as is; anything else searches all fields.
func Search(ctx context.Context, q string, start, max int, sort SortBy) (SearchResult, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return SearchResult{Papers: []Paper{}}, nil
	}
	if id, version, ok := ParseID(q); ok {
		p, err := Get(ctx, id+version)
		if err != nil {
			return SearchResult{}, err
		}
		return SearchResult{Total: 1, Papers: []Paper{p}}, nil
	}
	if max <= 0 || max > 100 {
		max = 25
	}
	if sort == "" {
		sort = SortRelevance
	}
	sq := buildSearchQuery(q)
	res, err := query(ctx, url.Values{
		"search_query": {sq},
		"start":        {fmt.Sprint(start)},
		"max_results":  {fmt.Sprint(max)},
		"sortBy":       {string(sort)},
		"sortOrder":    {"descending"},
	})
	if err != nil {
		return SearchResult{}, err
	}
	if start == 0 && sort == SortRelevance {
		promoteExactTitle(q, res.Papers)
	}
	return res, nil
}

// Get looks up one paper by ID, optionally with a version. When the API is
// unavailable or throttled, it reads the paper's abstract page instead.
func Get(ctx context.Context, id string) (Paper, error) {
	res, err := query(ctx, url.Values{"id_list": {id}, "max_results": {"1"}})
	if err == nil && len(res.Papers) > 0 {
		return res.Papers[0], nil
	}
	if p, absErr := getFromAbs(ctx, id); absErr == nil {
		return p, nil
	}
	if err != nil {
		return Paper{}, err
	}
	return Paper{}, fmt.Errorf("arXiv 上找不到 %s", id)
}

var metaRE = regexp.MustCompile(`<meta\s+(?:name|property)="(citation_title|citation_author|citation_date|citation_abstract|citation_arxiv_id)"\s+content="([^"]*)"`)

// getFromAbs reads the citation metadata of a paper's abstract page.
func getFromAbs(ctx context.Context, id string) (Paper, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, webBase+"/abs/"+id, nil)
	if err != nil {
		return Paper{}, err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return Paper{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Paper{}, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return Paper{}, err
	}
	bare, version, _ := ParseID(id)
	p := Paper{ID: bare, Version: version, Authors: []string{}, Categories: []string{}}
	for _, m := range metaRE.FindAllStringSubmatch(string(body), -1) {
		v := clean(html.UnescapeString(m[2]))
		switch m[1] {
		case "citation_title":
			p.Title = v
		case "citation_author":
			// "Last, First" → "First Last"
			if last, first, ok := strings.Cut(v, ", "); ok {
				v = first + " " + last
			}
			p.Authors = append(p.Authors, v)
		case "citation_date":
			p.Published = strings.ReplaceAll(v, "/", "-") + "T00:00:00Z"
		case "citation_abstract":
			p.Abstract = v
		}
	}
	if p.Title == "" {
		return Paper{}, errors.New("abs 页面缺少元数据")
	}
	if m := regexp.MustCompile(`primary-subject">[^(]*\(([^)]+)\)`).FindSubmatch(body); m != nil {
		p.Categories = []string{string(m[1])}
	}
	p.AbsURL = webBase + "/abs/" + bare + version
	p.PDFURL = webBase + "/pdf/" + bare + version
	return p, nil
}

// Download saves the paper's PDF to dest and calls progress with the bytes
// received and the total (0 when unknown).
func Download(ctx context.Context, pdfURL, dest string, progress func(done, total int64)) error {
	u, err := url.Parse(pdfURL)
	allowedHost := err == nil && ((u.Scheme == "https" && (u.Host == "arxiv.org" || u.Host == "export.arxiv.org" || u.Host == "www.arxiv.org")) ||
		(allowTestHost != "" && u.Host == allowTestHost && (u.Scheme == "http" || u.Scheme == "https")))
	if !allowedHost {
		return errors.New("只能从 arxiv.org 下载 PDF")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pdfURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	dl := &http.Client{Timeout: 10 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		u := req.URL
		ok := u.Scheme == "https" && (u.Host == "arxiv.org" || u.Host == "export.arxiv.org" || u.Host == "www.arxiv.org")
		if allowTestHost != "" && u.Host == allowTestHost && (u.Scheme == "http" || u.Scheme == "https") {
			ok = true
		}
		if !ok {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	resp, err := dl.Do(req)
	if err != nil {
		return fmt.Errorf("PDF 下载失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("PDF 下载失败：HTTP %d", resp.StatusCode)
	}
	tmp := dest + ".partial"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	var done int64
	buf := make([]byte, 128<<10)
	head := make([]byte, 0, 5)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if len(head) < 5 {
				head = append(head, buf[:min(n, 5-len(head))]...)
			}
			if _, werr := f.Write(buf[:n]); werr != nil {
				f.Close()
				return werr
			}
			done += int64(n)
			if progress != nil {
				progress(done, resp.ContentLength)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			os.Remove(tmp)
			return fmt.Errorf("PDF 下载中断：%w", rerr)
		}
	}
	if err := f.Close(); err != nil {
		return err
	}
	if string(head) != "%PDF-" {
		os.Remove(tmp)
		return errors.New("arXiv 返回的不是 PDF（论文可能还在处理中，请稍后重试）")
	}
	return fsutil.ReplaceFile(tmp, dest)
}
