package engine

import (
	"math"
	"strings"
	"unicode"
)

// joinParts joins the texts of a paragraph's blocks back into one: a word
// hyphenated across the break is made whole ("sim-" and "ilar"), text in a
// script without spaces runs on, and anything else is joined by a space.
func joinParts(parts []string) string {
	var b strings.Builder
	for i, p := range parts {
		p = strings.TrimSpace(p)
		if i > 0 && p != "" && b.Len() > 0 {
			s := b.String()
			last, _ := lastRune(s)
			first := []rune(p)[0]
			switch {
			case strings.HasSuffix(s, "-") && len(s) > 1 && unicode.IsLetter(beforeLast(s)) && unicode.IsLower(first):
				b.Reset()
				b.WriteString(strings.TrimSuffix(s, "-"))
			case unspaced(last) && unspaced(first):
			default:
				b.WriteByte(' ')
			}
		}
		b.WriteString(p)
	}
	return b.String()
}

func lastRune(s string) (rune, bool) {
	r := []rune(s)
	if len(r) == 0 {
		return 0, false
	}
	return r[len(r)-1], true
}

func beforeLast(s string) rune {
	r := []rune(s)
	if len(r) < 2 {
		return 0
	}
	return r[len(r)-2]
}

// unspaced reports whether r belongs to a script written without spaces
// between words.
func unspaced(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Thai) ||
		r >= 0x3000 && r <= 0x303f || r >= 0xff00 && r <= 0xffef
}

// splitTranslation divides the translation of a paragraph broken across
// len(weights) blocks into as many parts, one for each block, in
// proportion to the weights (the blocks' source lengths). Each cut goes
// where a sentence or clause ends near the proportional point, else at a
// space or between characters of a script without spaces; never inside
// $…$ math or a word, if it can be helped, and no part is left empty
// while the text has enough characters. The cuts are found in the text
// without its tags; a bold or italic span a cut goes through is closed at
// the end of one part and opened again at the start of the next.
func splitTranslation(text string, weights []int) []string {
	k := len(weights)
	if k <= 1 {
		return []string{text}
	}
	r, spans := parseInline(text, tagRE)
	out := make([]string, 0, k)
	start := 0
	for _, end := range append(cutPoints(r, weights), len(r)) {
		a, b := start, end
		for a < b && unicode.IsSpace(r[a]) {
			a++
		}
		for b > a && unicode.IsSpace(r[b-1]) {
			b--
		}
		var sb strings.Builder
		writeInline(&sb, r, spans, a, b, nil)
		out = append(out, sb.String())
		start = end
	}
	return out
}

// cutPoints finds where splitTranslation cuts the runes r: len(weights)-1
// indices, in order.
func cutPoints(r []rune, weights []int) []int {
	k := len(weights)
	n := len(r)
	total := 0
	for _, w := range weights {
		total += max(w, 1)
	}
	inMath := mathCuts(r)
	depth := bracketDepth(r, inMath)
	// left[i] counts the non-space runes in r[i:], to leave each later part
	// one at least.
	left := make([]int, n+1)
	for i := n - 1; i >= 0; i-- {
		left[i] = left[i+1]
		if !unicode.IsSpace(r[i]) {
			left[i]++
		}
	}
	// A cut one strength stronger is worth this many runes further from
	// the proportional point.
	worth := min(max(float64(n)/25, 3), 15)

	out := make([]int, 0, k-1)
	start, acc := 0, 0
	for p := 0; p < k-1; p++ {
		acc += max(weights[p], 1)
		target := float64(n) * float64(acc) / float64(total)
		// The best cut outside brackets (a citation, an aside), or else
		// inside them.
		best := -1
		for _, brackets := range []bool{false, true} {
			bestScore := math.Inf(1)
			for i := start + 1; i < n && left[i] >= k-1-p; i++ {
				if left[start]-left[i] == 0 || inMath[i] || depth[i] > 0 && !brackets {
					continue // an empty part, or a cut inside math or brackets
				}
				if score := math.Abs(float64(i)-target) - worth*cutStrength(r, i); score < bestScore {
					best, bestScore = i, score
				}
			}
			if best >= 0 {
				break
			}
		}
		if best < 0 {
			// All math, or too short: cut at the point itself.
			best = min(max(int(math.Round(target)), start), n)
		}
		out = append(out, best)
		start = best
	}
	return out
}

// mathCuts marks the cuts (before rune i) that fall inside a $…$ span.
func mathCuts(r []rune) []bool {
	in := make([]bool, len(r)+1)
	open := -1
	for i, c := range r {
		if c != '$' || i > 0 && r[i-1] == '\\' {
			continue
		}
		if open < 0 {
			open = i
			continue
		}
		for j := open + 1; j <= i; j++ {
			in[j] = true
		}
		open = -1
	}
	return in
}

// bracketDepth is how many brackets are open at each cut, outside math.
func bracketDepth(r []rune, inMath []bool) []int {
	d := make([]int, len(r)+1)
	depth := 0
	for i, c := range r {
		if !inMath[i] && !inMath[i+1] {
			switch c {
			case '(', '[', '（', '【', '「', '『':
				depth++
			case ')', ']', '）', '】', '」', '』':
				depth = max(depth-1, 0)
			}
		}
		d[i+1] = depth
	}
	return d
}

// closers may follow the punctuation that ends a sentence or clause.
const closers = `"'”’)）]】」』`

// cutStrength rates a cut before rune i: 3 after a sentence, 2 after a
// clause (；：), 1 after a comma, less at a space or between characters
// of a script without spaces, and below zero inside a word or before
// punctuation.
func cutStrength(r []rune, i int) float64 {
	next := r[i]
	if strings.ContainsRune("。！？，、；：.!?,;:"+closers, next) {
		return -2 // the next part would open with punctuation
	}
	j := i - 1
	for j > 0 && strings.ContainsRune(closers, r[j]) {
		j--
	}
	prev := r[j]
	spaced := unicode.IsSpace(next)
	switch {
	case strings.ContainsRune("。！？", prev) || strings.ContainsRune(".!?", prev) && spaced:
		return 3
	case strings.ContainsRune("；：", prev) || strings.ContainsRune(";:", prev) && spaced:
		return 2
	case strings.ContainsRune("，、", prev) || prev == ',' && spaced:
		return 1
	case unicode.IsSpace(r[i-1]) || spaced:
		return 0.3
	case strings.ContainsRune("([（【「『", next):
		return -1 // a citation goes with the text before it
	case unspaced(r[i-1]) && unspaced(next):
		return 0
	default:
		return -3 // inside a word or number
	}
}
