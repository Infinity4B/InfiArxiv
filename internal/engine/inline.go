package engine

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Text set in bold inside a paragraph is marked <b>…</b> in a block's text,
// text set in italics <i>…</i> (the reader finds both from the fonts), and
// underlined text <u>…</u> (from the rules drawn under it), in the segments
// sent to the model, and in the translations it gives back. These tags are
// the only markup: any other "<" or ">" is the text's own. A translation
// keeps only well-formed spans outside $…$ math, each style one level deep,
// nested in the others or not; Plain drops them where plain text is wanted.

// style is a set of inline styles.
type style uint8

const (
	bold style = 1 << iota
	italic
	underline
)

// styles are the inline styles, with their tags.
var styles = []struct {
	style       style
	open, close string
}{
	{bold, "<b>", "</b>"},
	{italic, "<i>", "</i>"},
	{underline, "<u>", "</u>"},
}

// tagRE finds the tags of a block's text, which the reader writes.
var tagRE = regexp.MustCompile(`<(/?)([biu])>`)

// looseTagRE finds what reads as a tag in a model's answer: <b>, </i>, <u>,
// in either case, with stray spaces, or as <strong>, <em> or <ins>.
var looseTagRE = regexp.MustCompile(`(?i)<\s*(/?)\s*(b|strong|i|em|u|ins)\s*>`)

// mathRE finds inline math as the reader renders it.
var mathRE = regexp.MustCompile(`\$[^$\n]{1,400}?\$`)

// Plain returns a block's text, or a translation, without its tags.
func Plain(text string) string {
	if !strings.Contains(text, "<") {
		return text
	}
	return tagRE.ReplaceAllString(text, "")
}

// stylesOf returns the styles a block's text has tags of.
func stylesOf(text string) style {
	var s style
	if !strings.Contains(text, "<") {
		return s
	}
	for _, st := range styles {
		if strings.Contains(text, st.open) {
			s |= st.style
		}
	}
	return s
}

// tagStyle is the style a tag's name stands for.
func tagStyle(name string) style {
	switch strings.ToLower(name) {
	case "b", "strong":
		return bold
	case "u", "ins":
		return underline
	default: // i, em
		return italic
	}
}

// span is a styled span of a text's plain runes, [start, end).
type span struct {
	start, end int
	style      style
}

// parseInline splits text into its plain runes and the well-formed spans
// over them, finding tags with re; each style pairs its own tags. A tag
// inside math, one that opens a span of its style already open or closes
// none, and a span left open are dropped; so are empty spans, and white
// space at a span's edges is taken out of it. Spans of a style that touch,
// or that only white space parts, are joined.
func parseInline(text string, re *regexp.Regexp) ([]rune, []span) {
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
	open := map[style]int{}
	last := 0
	add := func(s string) { plain = append(plain, []rune(s)...) }
	for _, m := range re.FindAllStringSubmatchIndex(text, -1) {
		add(text[last:m[0]])
		last = m[1]
		if inMath(m[0]) {
			continue
		}
		closing := m[3] > m[2]
		st := tagStyle(text[m[4]:m[5]])
		start, isOpen := open[st]
		switch {
		case !closing && !isOpen:
			open[st] = len(plain)
		case closing && isOpen:
			spans = append(spans, span{start, len(plain), st})
			delete(open, st)
		}
	}
	add(text[last:])
	// Tidy: trim each span's edges, drop the empty, join the touching.
	var out []span
	for _, st := range styles {
		var mine []span
		for _, s := range spans {
			if s.style != st.style {
				continue
			}
			for s.start < s.end && unicode.IsSpace(plain[s.start]) {
				s.start++
			}
			for s.end > s.start && unicode.IsSpace(plain[s.end-1]) {
				s.end--
			}
			if s.start == s.end {
				continue
			}
			if n := len(mine); n > 0 && onlySpace(plain[mine[n-1].end:s.start]) {
				mine[n-1].end = s.end
				continue
			}
			mine = append(mine, s)
		}
		out = append(out, mine...)
	}
	return plain, out
}

func onlySpace(r []rune) bool {
	for _, c := range r {
		if c == '\n' || !unicode.IsSpace(c) {
			return false
		}
	}
	return true
}

// writeInline writes plain[from:to] with the parts of spans in it marked,
// each span cut by the range closed and opened again; escape, if set, writes
// the text between the tags. Of two spans that open together, or one inside
// the other, the longer goes outside; one that ends inside another closes
// it, to open it again after. (The reader writes a block's tags alike: see
// writeTags in src/layout.ts.)
func writeInline(b *strings.Builder, plain []rune, spans []span, from, to int, escape func(string) string) {
	if escape == nil {
		escape = func(s string) string { return s }
	}
	if from >= to {
		return
	}
	marks := make([]style, to-from)
	for _, s := range spans {
		for i := max(s.start, from); i < min(s.end, to); i++ {
			marks[i-from] |= s.style
		}
	}
	end := func(k int, st style) int {
		for k < len(marks) && marks[k]&st != 0 {
			k++
		}
		return k
	}
	tag := func(st style, closing bool) string {
		for _, x := range styles {
			if x.style == st {
				if closing {
					return x.close
				}
				return x.open
			}
		}
		return ""
	}
	var stack []style
	at := 0 // the start of the text not yet written
	for k := 0; k <= len(marks); k++ {
		var want style
		if k < len(marks) {
			want = marks[k]
		}
		// Close the first span on the stack that ends here, and those in it.
		var closing []style
		if d := slices.IndexFunc(stack, func(st style) bool { return want&st == 0 }); d >= 0 {
			closing = slices.Clone(stack[d:])
			stack = stack[:d]
		}
		var opening []style
		for _, x := range styles {
			if want&x.style != 0 && !slices.Contains(stack, x.style) {
				opening = append(opening, x.style)
			}
		}
		if len(closing) == 0 && len(opening) == 0 {
			continue
		}
		b.WriteString(escape(string(plain[from+at : from+k])))
		at = k
		for i := len(closing) - 1; i >= 0; i-- {
			b.WriteString(tag(closing[i], true))
		}
		slices.SortStableFunc(opening, func(a, c style) int { return end(k, c) - end(k, a) })
		for _, st := range opening {
			b.WriteString(tag(st, false))
			stack = append(stack, st)
		}
	}
	b.WriteString(escape(string(plain[from+at : to])))
}

// cleanInline keeps a translation's well-formed spans of the styles keep
// (those the source has) and drops any other tags.
func cleanInline(text string, keep style) string {
	if !strings.Contains(text, "<") {
		return text
	}
	plain, spans := parseInline(text, looseTagRE)
	spans = slices.DeleteFunc(spans, func(s span) bool { return keep&s.style == 0 })
	var b strings.Builder
	writeInline(&b, plain, spans, 0, len(plain), nil)
	return b.String()
}

// promptText writes a source text for the model: its spans as tags, any
// other < and > escaped.
func promptText(text string) string {
	plain, spans := parseInline(text, tagRE)
	var b strings.Builder
	writeInline(&b, plain, spans, 0, len(plain), strings.NewReplacer("<", "&lt;", ">", "&gt;").Replace)
	return b.String()
}
