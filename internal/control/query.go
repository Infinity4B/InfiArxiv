package control

import (
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/library"
)

// ListOptions filters, orders, and limits a list of papers.
type ListOptions struct {
	Tags    []string
	Starred bool
	// Sort is "", "added", "opened", "title", or "published".
	// Empty uses the library's default recent order (max(openedAt, addedAt) desc).
	Sort  string
	Limit int
}

// ResolvePaper resolves ref (library ID, arXiv ID with or without version,
// or arXiv abs/pdf URL) to a paper in papers.
func ResolvePaper(papers []library.Paper, ref string) (library.Paper, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return library.Paper{}, fmt.Errorf("请提供论文 ID 或 arXiv 编号")
	}
	for _, p := range papers {
		if p.ID == ref {
			return p, nil
		}
	}
	if bare, _, ok := arxiv.ParseID(ref); ok {
		id := library.IDForArxiv(bare)
		for _, p := range papers {
			if p.ID == id || p.ArxivID == bare {
				return p, nil
			}
		}
	}
	lower := strings.ToLower(ref)
	for _, p := range papers {
		if strings.ToLower(p.ID) == lower || (p.ArxivID != "" && strings.ToLower(p.ArxivID) == lower) {
			return p, nil
		}
	}
	return library.Paper{}, fmt.Errorf("文献库中找不到论文：%s", ref)
}

// FilterAndSort filters and sorts papers deterministically. Both direct mode
// and App mode run this helper so read output is identical in both modes.
func FilterAndSort(papers []library.Paper, opts ListOptions) ([]library.Paper, error) {
	if opts.Limit < 0 {
		return nil, fmt.Errorf("--limit 不能为负数")
	}
	switch opts.Sort {
	case "", "added", "opened", "title", "published":
	default:
		return nil, fmt.Errorf("不支持的排序方式 %q（可选：added、opened、title、published）", opts.Sort)
	}
	wantTags := make([]string, 0, len(opts.Tags))
	for _, t := range opts.Tags {
		t = strings.TrimSpace(t)
		if t != "" {
			wantTags = append(wantTags, t)
		}
	}
	out := make([]library.Paper, 0, len(papers))
	for _, p := range papers {
		if opts.Starred && !p.Starred {
			continue
		}
		if len(wantTags) > 0 && !hasAllTags(p.Tags, wantTags) {
			continue
		}
		out = append(out, p)
	}
	sortPapers(out, opts.Sort)
	if opts.Limit > 0 && len(out) > opts.Limit {
		out = out[:opts.Limit]
	}
	return out, nil
}

func hasAllTags(have, want []string) bool {
	for _, w := range want {
		if !slices.Contains(have, w) {
			return false
		}
	}
	return true
}

func recentTime(p library.Paper) time.Time {
	if p.OpenedAt.After(p.AddedAt) {
		return p.OpenedAt
	}
	return p.AddedAt
}

func sortPapers(list []library.Paper, key string) {
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		switch key {
		case "added":
			if c := a.AddedAt.Compare(b.AddedAt); c != 0 {
				return c > 0
			}
		case "opened":
			if a.OpenedAt.IsZero() != b.OpenedAt.IsZero() {
				return !a.OpenedAt.IsZero()
			}
			if c := a.OpenedAt.Compare(b.OpenedAt); c != 0 {
				return c > 0
			}
			if c := a.AddedAt.Compare(b.AddedAt); c != 0 {
				return c > 0
			}
		case "title":
			ta, tb := strings.ToLower(strings.TrimSpace(a.Title)), strings.ToLower(strings.TrimSpace(b.Title))
			if ta != tb {
				return ta < tb
			}
		case "published":
			pa, oka := parsePublished(a.Published)
			pb, okb := parsePublished(b.Published)
			if oka != okb {
				return oka
			}
			if oka && !pa.Equal(pb) {
				return pa.After(pb)
			}
		default:
			if c := recentTime(a).Compare(recentTime(b)); c != 0 {
				return c > 0
			}
		}
		return a.ID < b.ID
	})
}

func parsePublished(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// SearchPapers searches papers by title, authors, abstract, and arXiv/library ID.
// Every whitespace-separated term must match (case-insensitively).
func SearchPapers(papers []library.Paper, query string) []library.Paper {
	query = strings.TrimSpace(query)
	if query == "" {
		return []library.Paper{}
	}
	// If query is an arXiv URL or arXiv:<id>, also search by its bare ID.
	bareID, _, hasArxiv := arxiv.ParseID(query)
	terms := strings.Fields(strings.ToLower(query))

	type scored struct {
		paper library.Paper
		score int
	}
	var hits []scored
	for _, p := range papers {
		if hasArxiv && (p.ArxivID == bareID || p.ID == library.IDForArxiv(bareID)) {
			hits = append(hits, scored{paper: p, score: 100})
			continue
		}
		title := strings.ToLower(p.Title)
		authors := strings.ToLower(strings.Join(p.Authors, " "))
		abstract := strings.ToLower(p.Abstract)
		arxivID := strings.ToLower(p.ArxivID)
		id := strings.ToLower(p.ID)

		matched := true
		score := 0
		for _, term := range terms {
			switch {
			case arxivID != "" && strings.Contains(arxivID, term):
				score += 30
			case strings.Contains(id, term):
				score += 25
			case strings.Contains(title, term):
				score += 20
			case strings.Contains(authors, term):
				score += 10
			case strings.Contains(abstract, term):
				score += 5
			default:
				matched = false
			}
			if !matched {
				break
			}
		}
		if matched {
			hits = append(hits, scored{paper: p, score: score})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		if c := recentTime(hits[i].paper).Compare(recentTime(hits[j].paper)); c != 0 {
			return c > 0
		}
		return hits[i].paper.ID < hits[j].paper.ID
	})
	out := make([]library.Paper, len(hits))
	for i, h := range hits {
		out[i] = h.paper
	}
	return out
}

// CountTags returns all tags in category order (followed by any unlisted tags
// present on papers, sorted) with their paper counts.
func CountTags(categories []string, papers []library.Paper) []TagCount {
	counts := map[string]int{}
	for _, p := range papers {
		for _, t := range p.Tags {
			counts[t]++
		}
	}
	seen := map[string]bool{}
	out := make([]TagCount, 0, len(categories)+len(counts))
	for _, c := range categories {
		if seen[c] {
			continue
		}
		seen[c] = true
		out = append(out, TagCount{Name: c, Count: counts[c]})
	}
	var extra []string
	for t := range counts {
		if !seen[t] {
			extra = append(extra, t)
		}
	}
	slices.Sort(extra)
	for _, t := range extra {
		out = append(out, TagCount{Name: t, Count: counts[t]})
	}
	return out
}

var (
	yearRE     = regexp.MustCompile(`\b(19\d{2}|20\d{2})\b`)
	newArxivYY = regexp.MustCompile(`^(\d{2})\d{2}\.\d{4,5}$`)
	nonAlnumRE = regexp.MustCompile(`[^a-z0-9]+`)
)

// BibTeX formats a paper as a BibTeX @misc entry and returns its citation key
// and formatted entry. usedKeys (optional) deduplicates keys across entries.
func BibTeX(p library.Paper, usedKeys map[string]int) (string, string) {
	year := paperYear(p)
	key := citeKey(p, year)
	if usedKeys != nil {
		usedKeys[key]++
		if n := usedKeys[key]; n > 1 {
			key = fmt.Sprintf("%s_%d", key, n)
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "@misc{%s,\n", key)
	fmt.Fprintf(&b, "  title = {%s},\n", bibEscape(p.Title))
	if len(p.Authors) > 0 {
		authors := make([]string, len(p.Authors))
		for i, a := range p.Authors {
			authors[i] = bibEscape(a)
		}
		fmt.Fprintf(&b, "  author = {%s},\n", strings.Join(authors, " and "))
	}
	if year != "" {
		fmt.Fprintf(&b, "  year = {%s},\n", year)
	}
	if p.ArxivID != "" {
		fmt.Fprintf(&b, "  eprint = {%s},\n", p.ArxivID)
		b.WriteString("  archivePrefix = {arXiv},\n")
		if len(p.Categories) > 0 && p.Categories[0] != "" {
			fmt.Fprintf(&b, "  primaryClass = {%s},\n", bibEscape(p.Categories[0]))
		}
		absURL := p.AbsURL
		if absURL == "" {
			absURL = "https://arxiv.org/abs/" + p.ArxivID + p.Version
		}
		fmt.Fprintf(&b, "  url = {%s},\n", absURL)
	} else if p.AbsURL != "" {
		fmt.Fprintf(&b, "  url = {%s},\n", p.AbsURL)
	}
	b.WriteString("}")
	return key, b.String()
}

func paperYear(p library.Paper) string {
	if m := yearRE.FindStringSubmatch(p.Published); m != nil {
		return m[1]
	}
	if m := newArxivYY.FindStringSubmatch(p.ArxivID); m != nil {
		return "20" + m[1]
	}
	return ""
}

func citeKey(p library.Paper, year string) string {
	var authorPart string
	if len(p.Authors) > 0 {
		fields := strings.Fields(p.Authors[0])
		if len(fields) > 0 {
			authorPart = asciiLower(fields[len(fields)-1])
		}
	}
	var titlePart string
	for _, w := range strings.Fields(p.Title) {
		cw := asciiLower(w)
		if len(cw) >= 3 && !isStopWord(cw) {
			titlePart = cw
			break
		}
	}
	if authorPart != "" || titlePart != "" {
		return authorPart + year + titlePart
	}
	id := nonAlnumRE.ReplaceAllString(strings.ToLower(p.ID), "")
	if id == "" {
		return "paper"
	}
	return "arxiv" + id
}

func asciiLower(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if r > unicode.MaxASCII {
			continue
		}
	}
	return b.String()
}

func isStopWord(w string) bool {
	switch w {
	case "the", "and", "for", "with", "from", "towards", "toward", "using", "via", "into", "over", "under":
		return true
	}
	return false
}

func bibEscape(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	// Keep TeX math intact while escaping bare % or &.
	var b strings.Builder
	inMath := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '$' && (i == 0 || s[i-1] != '\\') {
			inMath = !inMath
			b.WriteByte(c)
			continue
		}
		if !inMath && (c == '&' || c == '%') && (i == 0 || s[i-1] != '\\') {
			b.WriteByte('\\')
		}
		b.WriteByte(c)
	}
	return b.String()
}
