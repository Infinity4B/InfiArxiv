package engine

import (
	"regexp"
	"strings"
	"unicode"
)

// Bold text inside a paragraph is marked <b>…</b> in a block's text (the
// reader finds it from the fonts), in the segments sent to the model, and in
// the translations it gives back. These tags are the only markup: any other
// "<" or ">" is the text's own. A translation keeps only well-formed spans,
// one level deep, outside $…$ math; Plain drops them where plain text is
// wanted.

const (
	boldOpen  = "<b>"
	boldClose = "</b>"
)

// tagRE finds the bold tags of a block's text, which the reader writes.
var tagRE = regexp.MustCompile(`<(/?)b>`)

// looseTagRE finds what reads as a bold tag in a model's answer: <b>, </b>,
// in either case, with stray spaces, or as <strong>.
var looseTagRE = regexp.MustCompile(`(?i)<\s*(/?)\s*(?:b|strong)\s*>`)

// mathRE finds inline math as the reader renders it.
var mathRE = regexp.MustCompile(`\$[^$\n]{1,400}?\$`)

// Plain returns a block's text, or a translation, without its bold tags.
func Plain(text string) string {
	if !strings.Contains(text, "<") {
		return text
	}
	return tagRE.ReplaceAllString(text, "")
}

// hasBold reports whether text has bold tags.
func hasBold(text string) bool { return strings.Contains(text, boldOpen) }

// span is a bold span of a text's plain runes, [start, end).
type span struct{ start, end int }

// parseBold splits text into its plain runes and the well-formed bold spans
// over them, finding tags with re. A tag inside math, one that opens a span already open or
// closes none, and a span left open are dropped; so are empty spans, and
// white space at a span's edges is taken out of it. Spans that touch, or
// that only white space parts, are joined.
func parseBold(text string, re *regexp.Regexp) ([]rune, []span) {
	var math [][]int
	if strings.Contains(text, "$") {
		math = mathRE.FindAllStringIndex(text, -1)
	}
	inMath := func(i int) bool {
		for _, m := range math {
			if i > m[0] && i < m[1] {
				return true
			}
		}
		return false
	}
	var plain []rune
	var spans []span
	open := -1
	last := 0
	add := func(s string) { plain = append(plain, []rune(s)...) }
	for _, m := range re.FindAllStringSubmatchIndex(text, -1) {
		add(text[last:m[0]])
		last = m[1]
		if inMath(m[0]) {
			continue
		}
		closing := m[3] > m[2]
		switch {
		case !closing && open < 0:
			open = len(plain)
		case closing && open >= 0:
			spans = append(spans, span{open, len(plain)})
			open = -1
		}
	}
	add(text[last:])
	// Tidy: trim each span's edges, drop the empty, join the touching.
	var out []span
	for _, s := range spans {
		for s.start < s.end && unicode.IsSpace(plain[s.start]) {
			s.start++
		}
		for s.end > s.start && unicode.IsSpace(plain[s.end-1]) {
			s.end--
		}
		if s.start == s.end {
			continue
		}
		if n := len(out); n > 0 && onlySpace(plain[out[n-1].end:s.start]) {
			out[n-1].end = s.end
			continue
		}
		out = append(out, s)
	}
	return plain, out
}

func onlySpace(r []rune) bool {
	for _, c := range r {
		if !unicode.IsSpace(c) {
			return false
		}
	}
	return true
}

// writeBold writes plain[from:to] with the parts of spans in it marked,
// each span cut by the range closed and opened again; escape, if set, writes
// the text between the tags.
func writeBold(b *strings.Builder, plain []rune, spans []span, from, to int, escape func(string) string) {
	if escape == nil {
		escape = func(s string) string { return s }
	}
	at := from
	for _, s := range spans {
		start, end := max(s.start, from), min(s.end, to)
		if start >= end {
			continue
		}
		b.WriteString(escape(string(plain[at:start])))
		b.WriteString(boldOpen)
		b.WriteString(escape(string(plain[start:end])))
		b.WriteString(boldClose)
		at = end
	}
	b.WriteString(escape(string(plain[at:to])))
}

// cleanBold keeps a translation's well-formed bold spans and drops any
// other bold tags, or all of them when the source had none.
func cleanBold(text string, source bool) string {
	if !strings.Contains(text, "<") {
		return text
	}
	if !source {
		return looseTagRE.ReplaceAllString(text, "")
	}
	plain, spans := parseBold(text, looseTagRE)
	var b strings.Builder
	writeBold(&b, plain, spans, 0, len(plain), nil)
	return b.String()
}

// promptText writes a source text for the model: its bold spans as tags,
// any other < and > escaped.
func promptText(text string) string {
	plain, spans := parseBold(text, tagRE)
	var b strings.Builder
	writeBold(&b, plain, spans, 0, len(plain), strings.NewReplacer("<", "&lt;", ">", "&gt;").Replace)
	return b.String()
}
