package engine

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Text set in bold inside a paragraph is marked <b>…</b> in a block's text,
// text set in italics <i>…</i> (the reader finds both from the fonts),
// underlined text <u>…</u> (from the rules drawn under it), code, set in a
// monospaced font, <code>…</code>, and text drawn in a colour other than
// the ink's <c=#rrggbb>…</c>, in the segments sent to the model, and in the
// translations it gives back. These tags are the only markup: any other "<"
// or ">" is the text's own. A translation keeps only well-formed spans
// outside $…$ math, each style one level deep, nested in the others or not;
// Plain drops them where plain text is wanted. Code has no math: a $ in it
// is a $.

// style is a set of inline styles.
type style uint8

const (
	bold style = 1 << iota
	italic
	underline
	code
	// colored text has a colour of its own, the span's.
	colored
)

// styles are the inline styles, with their tags; a colour's opening tag
// has the colour in it, <c=#rrggbb>.
var styles = []struct {
	style       style
	open, close string
}{
	{bold, "<b>", "</b>"},
	{italic, "<i>", "</i>"},
	{underline, "<u>", "</u>"},
	{code, "<code>", "</code>"},
	{colored, "<c=", "</c>"},
}

// tagRE finds the tags of a block's text, which the reader writes: its
// groups are the closing slash and the tag's name, or a colour's value;
// </c> has none. A <c> without a colour is the text's own.
var tagRE = regexp.MustCompile(`<(/?)(b|i|u|code)>|<c=(#[0-9a-fA-F]{6})>|</c>`)

// looseTagRE finds what reads as a tag in a model's answer: <b>, </i>, <u>,
// <code>, <c=#aabbcc>, in either case, with stray spaces or quotes, or as
// <strong>, <em>, <ins> or <tt>.
var looseTagRE = regexp.MustCompile(`(?i)<\s*(/?)\s*(b|strong|i|em|u|ins|code|tt|c)\s*(?:=\s*["']?\s*(#[0-9a-f]{6})\s*["']?\s*)?>`)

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

// colorsOf returns the colours a block's text has spans of.
func colorsOf(text string) []string {
	var out []string
	if !strings.Contains(text, "<c=") {
		return out
	}
	for _, m := range tagRE.FindAllStringSubmatch(text, -1) {
		if m[3] != "" && !slices.Contains(out, strings.ToLower(m[3])) {
			out = append(out, strings.ToLower(m[3]))
		}
	}
	return out
}

// tagOf reads the tag m matched in text (tagRE or looseTagRE): its style,
// whether it closes a span, and a colour's value; ok is false for what is
// no tag of ours (<c> without a colour, </c=…>, <b=…>).
func tagOf(text string, m []int) (st style, closing bool, color string, ok bool) {
	if m[4] < 0 { // tagRE's <c=#…> or </c>
		if m[6] >= 0 {
			return colored, false, strings.ToLower(text[m[6]:m[7]]), true
		}
		return colored, true, "", true
	}
	st, closing = tagStyle(text[m[4]:m[5]]), m[3] > m[2]
	if m[6] >= 0 {
		color = strings.ToLower(text[m[6]:m[7]])
	}
	ok = st == colored && (closing == (color == "")) || st != colored && color == ""
	return st, closing, color, ok
}

// tagStyle is the style a tag's name stands for.
func tagStyle(name string) style {
	switch strings.ToLower(name) {
	case "b", "strong":
		return bold
	case "u", "ins":
		return underline
	case "code", "tt":
		return code
	case "c":
		return colored
	default: // i, em
		return italic
	}
}

// span is a styled span of a text's plain runes, [start, end); a colour's
// has its colour, "#rrggbb".
type span struct {
	start, end int
	style      style
	color      string
}

// codeRanges finds the stretches of text (byte offsets) that code spans
// take, from an opening tag to its closing one, as re finds them, math or
// not: math is found outside them.
func codeRanges(text string, re *regexp.Regexp) [][2]int {
	var out [][2]int
	open := -1
	for _, m := range re.FindAllStringSubmatchIndex(text, -1) {
		st, closing, _, ok := tagOf(text, m)
		if !ok || st != code {
			continue
		}
		switch {
		case !closing && open < 0:
			open = m[0]
		case closing && open >= 0:
			out = append(out, [2]int{open, m[1]})
			open = -1
		}
	}
	return out
}

// parseInline splits text into its plain runes and the well-formed spans
// over them, finding tags with re; each style pairs its own tags. A tag
// inside math, one that opens a span of its style already open or closes
// none, and a span left open are dropped; so are empty spans, and white
// space at a span's edges is taken out of it. What re takes for a tag but
// is none (a colour's without a colour) is text.
// Spans of a style that touch, or that only white space parts, are joined,
// a colour's if they are of one colour. Math is found outside code.
func parseInline(text string, re *regexp.Regexp) ([]rune, []span) {
	var math [][]int
	if strings.Contains(text, "$") {
		codes := codeRanges(text, re)
		for _, m := range mathRE.FindAllStringIndex(text, -1) {
			if !slices.ContainsFunc(codes, func(c [2]int) bool { return m[0] < c[1] && m[1] > c[0] }) {
				math = append(math, m)
			}
		}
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
	type opened struct {
		at    int
		color string
	}
	open := map[style]opened{}
	last := 0
	add := func(s string) { plain = append(plain, []rune(s)...) }
	for _, m := range re.FindAllStringSubmatchIndex(text, -1) {
		st, closing, color, ok := tagOf(text, m)
		if !ok {
			continue // left in the text
		}
		add(text[last:m[0]])
		last = m[1]
		if inMath(m[0]) {
			continue
		}
		o, isOpen := open[st]
		switch {
		case !closing && !isOpen:
			open[st] = opened{len(plain), color}
		case closing && isOpen:
			spans = append(spans, span{o.at, len(plain), st, o.color})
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
			if n := len(mine); n > 0 && mine[n-1].color == s.color && onlySpace(plain[mine[n-1].end:s.start]) {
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
// it, to open it again after. Where the colour changes, its span closes and
// the next opens. (The reader writes a block's tags alike: see writeTags in
// src/layout.ts.)
func writeInline(b *strings.Builder, plain []rune, spans []span, from, to int, escape func(string) string) {
	if escape == nil {
		escape = func(s string) string { return s }
	}
	if from >= to {
		return
	}
	marks := make([]style, to-from)
	colors := make([]string, to-from)
	for _, s := range spans {
		for i := max(s.start, from); i < min(s.end, to); i++ {
			marks[i-from] |= s.style
			if s.style == colored {
				colors[i-from] = s.color
			}
		}
	}
	end := func(k int, st style) int {
		j := k
		for j < len(marks) && marks[j]&st != 0 && (st != colored || colors[j] == colors[k]) {
			j++
		}
		return j
	}
	tag := func(st style, closing bool, color string) string {
		for _, x := range styles {
			if x.style == st {
				if closing {
					return x.close
				}
				if st == colored {
					return x.open + color + ">"
				}
				return x.open
			}
		}
		return ""
	}
	var stack []style
	color := ""
	at := 0 // the start of the text not yet written
	for k := 0; k <= len(marks); k++ {
		var want style
		var wantColor string
		if k < len(marks) {
			want, wantColor = marks[k], colors[k]
		}
		// Close the first span on the stack that ends here, and those in it.
		var closing []style
		if d := slices.IndexFunc(stack, func(st style) bool { return want&st == 0 || st == colored && wantColor != color }); d >= 0 {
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
			b.WriteString(tag(closing[i], true, ""))
		}
		slices.SortStableFunc(opening, func(a, c style) int { return end(k, c) - end(k, a) })
		for _, st := range opening {
			if st == colored {
				color = wantColor
			}
			b.WriteString(tag(st, false, wantColor))
			stack = append(stack, st)
		}
	}
	b.WriteString(escape(string(plain[from+at : to])))
}

// cleanInline keeps a translation's well-formed spans of the styles keep
// (those the source has), a colour's only in the colours the source has
// (colors; any, if none is given), and drops any other tags. Code written as
// math loses its $ signs (unmath): it is code.
func cleanInline(text string, keep style, colors ...string) string {
	if !strings.Contains(text, "<") {
		return text
	}
	plain, spans := parseInline(text, looseTagRE)
	spans = slices.DeleteFunc(spans, func(s span) bool {
		return keep&s.style == 0 || s.style == colored && len(colors) > 0 && !slices.Contains(colors, s.color)
	})
	plain, spans = unmath(plain, spans)
	var b strings.Builder
	writeInline(&b, plain, spans, 0, len(plain), nil)
	return b.String()
}

// unmath takes out the $ signs a model put around code, as if it were
// math: those that open and close all of a code span, inside its tags or
// just outside them (<code>$[x,y]$</code>, $<code>[x,y]</code>$), with no
// other $ in it. The spans are moved to match.
func unmath(plain []rune, spans []span) ([]rune, []span) {
	drop := map[int]bool{}
	for _, s := range spans {
		if s.style != code {
			continue
		}
		in := plain[s.start:s.end]
		switch n := strings.Count(string(in), "$"); {
		case n == 2 && len(in) > 2 && in[0] == '$' && in[len(in)-1] == '$':
			drop[s.start], drop[s.end-1] = true, true
		case n == 0 && s.start > 0 && s.end < len(plain) && plain[s.start-1] == '$' && plain[s.end] == '$':
			drop[s.start-1], drop[s.end] = true, true
		}
	}
	if len(drop) == 0 {
		return plain, spans
	}
	// at maps each index of plain to the same place in what is kept: a
	// dropped rune's to the next kept one's.
	at := make([]int, len(plain)+1)
	var out []rune
	for i, c := range plain {
		at[i] = len(out)
		if !drop[i] {
			out = append(out, c)
		}
	}
	at[len(plain)] = len(out)
	var moved []span
	for _, s := range spans {
		if s.start, s.end = at[s.start], at[s.end]; s.start < s.end {
			moved = append(moved, s)
		}
	}
	return out, moved
}

// promptText writes a source text for the model: its spans as tags, any
// other < and > escaped.
func promptText(text string) string {
	plain, spans := parseInline(text, tagRE)
	var b strings.Builder
	writeInline(&b, plain, spans, 0, len(plain), strings.NewReplacer("<", "&lt;", ">", "&gt;").Replace)
	return b.String()
}
