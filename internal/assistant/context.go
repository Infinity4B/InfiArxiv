// Package assistant answers questions about passages the user selects in
// a paper, giving the model the context it needs to understand them.
package assistant

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"infiarxiv/internal/library"
)

// Selection is what the user selected and where.
type Selection struct {
	Text string `json:"text"`
	// Page is the 1-based page the selection starts on.
	Page int `json:"page"`
	// View is "original" or "translated".
	View string `json:"view"`
	// Before and After are the text of the page just around the selection,
	// as the viewer's text layer has it. Either may be empty.
	Before string `json:"before"`
	After  string `json:"after"`
}

// Material is everything known about the paper when a thread starts.
type Material struct {
	Paper library.Paper
	// Original holds the text of each page of the original PDF, if
	// extracted; Translated those of the translation being viewed.
	Original   []string
	Translated []string
	// TargetLanguage is the translation's language, for the translated view.
	TargetLanguage string
}

// Options shape the prompt.
type Options struct {
	AnswerLanguage string
	ContextChars   int
	CustomPrompt   string
}

const (
	beforeChars = 1500
	afterChars  = 800
)

// SystemPrompt tells the model its role and how to answer.
func SystemPrompt(o Options) string {
	lang := "使用与用户提问相同的语言回答（无法判断时用简体中文）"
	if strings.TrimSpace(o.AnswerLanguage) != "" {
		lang = "使用" + strings.TrimSpace(o.AnswerLanguage) + "回答"
	}
	var b strings.Builder
	b.WriteString(`你是一位严谨、耐心的科研论文阅读助手。用户正在阅读一篇学术论文（通常来自 arXiv），会在 PDF 中划选一段文字并就此提问。

你会收到：
- <paper>：论文的标题、作者、摘要等元数据；
- <paper_text>：论文正文（全文或围绕划选位置的节选，按页标注；文本由 PDF 提取，可能有断词、公式错乱、页眉页脚等噪声）；
- <selection>：用户划选的原文 <selected>，以及它在页面上的前文 <before> 和后文 <after>，并标注页码与所在章节；
- <question>：用户的问题。

回答要求：
1. 首先把问题落实到划选的这段文字上：结合前后文和所在章节，弄清楚它在论文论证中的作用，再作答。
2. 以论文内容为首要依据，必要时引用论文中的原句或指出页码/章节；论文没有提供的信息可以用你的专业知识补充，但要明确说明那是背景知识而非论文所述。
3. 解释术语、符号和公式时，说明它们在本文中的具体含义（例如某个变量在本文中指代什么），不要只给通用定义。
4. 遇到 PDF 提取造成的乱码或缺失公式，尽量根据上下文还原；无法确定时如实说明。
5. 数学公式使用 LaTeX：行内用 $...$，独立公式用 $$...$$。
6. `)
	b.WriteString(lang)
	b.WriteString("，专业术语首次出现时可附英文原文。\n7. 直接回答，条理清晰，篇幅与问题相称；不要复述整段上下文，也不要编造论文中不存在的实验、数据或引用。")
	if c := strings.TrimSpace(o.CustomPrompt); c != "" {
		b.WriteString("\n\n用户的额外要求：\n")
		b.WriteString(c)
	}
	return b.String()
}

var (
	wsRE         = regexp.MustCompile(`[ \t\f\v\r]+`)
	blankLinesRE = regexp.MustCompile(`\n\s*\n\s*\n+`)
)

// tidy collapses runs of spaces and blank lines.
func tidy(s string) string {
	if strings.Contains(s, "  ") || strings.ContainsAny(s, "\t\f\v\r") {
		s = wsRE.ReplaceAllString(s, " ")
	}
	// Horizontal whitespace is now a single space. A blank-line run cannot
	// match unless two line breaks are adjacent or separated by one space.
	if strings.Contains(s, "\n\n") || strings.Contains(s, "\n \n") {
		s = blankLinesRE.ReplaceAllString(s, "\n\n")
	}
	return strings.TrimSpace(s)
}

func flat(s string) string { return strings.Join(strings.Fields(s), " ") }

// tail returns the last n characters of s, cut at a word boundary.
func tail(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	cut := string(r[len(r)-n:])
	if i := strings.IndexAny(cut, " \n"); i >= 0 && i < 40 {
		cut = cut[i+1:]
	}
	return "…" + cut
}

// head returns the first n characters of s, cut at a word boundary.
func head(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	cut := string(r[:n])
	if i := strings.LastIndexAny(cut, " \n"); i > len(cut)-40 && i > 0 {
		cut = cut[:i]
	}
	return cut + "…"
}

// locate finds the selection in page text, ignoring differences in
// whitespace, and returns the text before and after it.
func locate(page, sel string) (before, after string, ok bool) {
	p, s := flat(page), flat(sel)
	if s == "" || p == "" {
		return "", "", false
	}
	if i := strings.Index(p, s); i >= 0 {
		return p[:i], p[i+len(s):], true
	}
	// Selections across columns or hyphenated words may not match whole:
	// anchor on their start and end.
	rs := []rune(s)
	if len(rs) > 60 {
		start, end := string(rs[:40]), string(rs[len(rs)-40:])
		i, j := strings.Index(p, start), strings.LastIndex(p, end)
		if i >= 0 && j >= i {
			return p[:i], p[j+len(end):], true
		}
		if i >= 0 {
			start := utf8.RuneCountInString(p[:i])
			runes := []rune(p)
			end := min(len(runes), start+len(rs))
			return p[:i], string(runes[end:]), true
		}
	}
	return "", "", false
}

var headingRE = regexp.MustCompile(`^(?:(?:\d+(?:\.\d+){0,3}\.?|[IVX]{1,5}\.|[A-H](?:\.\d+)*\.?)\s+[A-Z\p{Han}][^\n]{1,90}|Abstract|ABSTRACT|Introduction|INTRODUCTION|Related Work|RELATED WORK|Conclusions?|CONCLUSIONS?|References|REFERENCES|Appendix|APPENDIX|Acknowledge?ments?|摘要|引言|参考文献)$`)

func isHeading(line string) bool {
	line = strings.TrimSpace(line)
	// headingRE already requires a title after a numbered prefix: a bare
	// "IV." or a numeric table row cannot be a heading.
	n := utf8.RuneCountInString(line)
	return n >= 3 && n <= 100 && !strings.HasSuffix(line, ".") && headingRE.MatchString(line)
}

// lastHeading returns the last heading line of text, if any.
func lastHeading(text string) string {
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if isHeading(lines[i]) {
			return flat(lines[i])
		}
	}
	return ""
}

// section returns the last heading before the selection: in pages before
// it, and on its own page before the text that precedes it.
func section(pages []string, page int, beforeOnPage string) string {
	if page < 1 || page > len(pages) {
		return ""
	}
	// Only the current page needs the viewer's flattened byte offset.
	target, pos := len(flat(beforeOnPage)), 0
	last := ""
	for line := range strings.SplitSeq(pages[page-1], "\n") {
		if pos >= target {
			break
		}
		if isHeading(line) {
			last = flat(line)
		}
		pos += len(flat(line)) + 1
	}
	// No need to inspect pages earlier than the nearest heading.
	for i := page - 2; last == "" && i >= 0; i-- {
		last = lastHeading(pages[i])
	}
	return last
}

func refsStart(pages []string) int {
	for i := len(pages) - 1; i >= len(pages)/3 && i >= 0; i-- {
		for line := range strings.SplitSeq(pages[i], "\n") {
			// Match RE2's ASCII whitespace class (not all Unicode whitespace).
			switch strings.Trim(line, " \t\r\f") {
			case "References", "REFERENCES", "Bibliography", "BIBLIOGRAPHY", "参考文献":
				return i + 1
			}
		}
	}
	return len(pages) + 1
}

// pickPages chooses which pages fit in budget characters: all of them when
// they fit, else page 1 (title, abstract, introduction) and the pages
// nearest the selection, preferring those before the references.
func pickPages(pages []string, page, budget int) (chosen []bool, full bool) {
	chosen = make([]bool, len(pages))
	total := 0
	for _, p := range pages {
		total += utf8.RuneCountInString(p)
	}
	if total <= budget {
		for i := range chosen {
			chosen[i] = true
		}
		return chosen, true
	}
	used := 0
	take := func(i int) bool {
		if i < 0 || i >= len(pages) || chosen[i] {
			return false
		}
		n := utf8.RuneCountInString(pages[i])
		if used+n > budget {
			return false
		}
		chosen[i] = true
		used += n
		return true
	}
	if page < 1 || page > len(pages) {
		page = 1
	}
	take(page - 1)
	take(0)
	refs := refsStart(pages)
	for pass := 0; pass < 2; pass++ {
		for d := 1; d < len(pages); d++ {
			for _, i := range []int{page - 1 - d, page - 1 + d} {
				if i < 0 || i >= len(pages) {
					continue
				}
				// First pass: body pages only; second: references and appendix.
				if (pass == 0) == (i+1 < refs) {
					take(i)
				}
			}
		}
	}
	return chosen, false
}

func pageRanges(chosen []bool) string {
	var parts []string
	for i := 0; i < len(chosen); i++ {
		if !chosen[i] {
			continue
		}
		j := i
		for j+1 < len(chosen) && chosen[j+1] {
			j++
		}
		if i == j {
			parts = append(parts, fmt.Sprint(i+1))
		} else {
			parts = append(parts, fmt.Sprintf("%d–%d", i+1, j+1))
		}
		i = j
	}
	return strings.Join(parts, ", ")
}

// Keep the paper's text from closing our tags.
var promptEscapes = strings.NewReplacer("</paper_text>", "</ paper_text>", "</selection>", "</ selection>",
	"</selected>", "</ selected>", "</question>", "</ question>")

func escapeTags(s string) string { return promptEscapes.Replace(s) }

// FirstPrompt builds the first user message of a thread: the paper, its
// text, the selection in context, and the question.
func FirstPrompt(m Material, sel Selection, question string, o Options) string {
	var b strings.Builder
	p := m.Paper
	if strings.TrimSpace(sel.Text) != "" {
		b.WriteString("我正在阅读下面这篇论文，在 PDF 中划选了一段文字，想就此提问。\n\n")
	} else {
		b.WriteString("我正在阅读下面这篇论文，想就它提问。\n\n")
	}

	b.WriteString("<paper>\n")
	fmt.Fprintf(&b, "标题：%s\n", p.Title)
	if len(p.Authors) > 0 {
		authors := p.Authors
		suffix := ""
		if len(authors) > 10 {
			authors, suffix = authors[:10], fmt.Sprintf(" 等 %d 人", len(p.Authors))
		}
		fmt.Fprintf(&b, "作者：%s%s\n", strings.Join(authors, ", "), suffix)
	}
	if p.ArxivID != "" {
		fmt.Fprintf(&b, "arXiv：%s%s", p.ArxivID, p.Version)
		if len(p.Categories) > 0 {
			fmt.Fprintf(&b, "（%s）", strings.Join(p.Categories, ", "))
		}
		b.WriteString("\n")
	}
	if p.Published != "" && len(p.Published) >= 10 {
		published := []rune(p.Published)
		fmt.Fprintf(&b, "发表日期：%s\n", string(published[:min(10, len(published))]))
	}
	if p.Abstract != "" {
		fmt.Fprintf(&b, "摘要：%s\n", p.Abstract)
	}
	b.WriteString("</paper>\n\n")

	// The model reads the original text: it is what the authors wrote, and
	// a translation would add its own errors.
	pages := m.Original
	textLang := "原文"
	if len(pages) == 0 {
		pages, textLang = m.Translated, "译文"
	}
	budget := o.ContextChars
	if budget <= 0 {
		budget = 60000
	}
	if len(pages) > 0 {
		chosen, full := pickPages(pages, sel.Page, budget)
		if full {
			fmt.Fprintf(&b, "<paper_text scope=\"全文\" pages=\"%d\" language=\"%s\">\n", len(pages), textLang)
		} else {
			fmt.Fprintf(&b, "<paper_text scope=\"节选\" pages=\"%s / 共 %d 页\" language=\"%s\">\n", pageRanges(chosen), len(pages), textLang)
			b.WriteString("（论文较长，以下只包含第 1 页和划选位置附近的页面，其余页面未提供。）\n")
		}
		for i, text := range pages {
			if !chosen[i] {
				continue
			}
			fmt.Fprintf(&b, "\n[第 %d 页]\n%s\n", i+1, escapeTags(tidy(text)))
		}
		b.WriteString("</paper_text>\n\n")
	}

	if strings.TrimSpace(sel.Text) != "" {
		viewPages := m.Original
		viewName := "原文 PDF"
		if sel.View == "translated" {
			viewPages = m.Translated
			viewName = "译文 PDF（" + m.TargetLanguage + "，机器翻译）"
		}
		before, after := flat(sel.Before), flat(sel.After)
		if before == "" && after == "" && sel.Page >= 1 && sel.Page <= len(viewPages) {
			if bf, af, ok := locate(viewPages[sel.Page-1], sel.Text); ok {
				before, after = bf, af
			}
		}
		before, after = strings.TrimSpace(before), strings.TrimSpace(after)
		// The nearest heading above the selection: in the text the viewer saw
		// before it, which keeps line breaks, else in the original's pages.
		sec := lastHeading(sel.Before)
		if sec == "" && sel.View == "translated" {
			sec = section(m.Original, sel.Page, "")
		} else if sec == "" {
			sec = section(m.Original, sel.Page, before)
		}
		fmt.Fprintf(&b, "<selection page=\"%d\" source=\"%s\"", sel.Page, viewName)
		if sec != "" {
			fmt.Fprintf(&b, " section=\"%s\"", strings.ReplaceAll(sec, `"`, "'"))
		}
		b.WriteString(">\n")
		if before != "" {
			fmt.Fprintf(&b, "<before>%s</before>\n", escapeTags(tail(before, beforeChars)))
		}
		fmt.Fprintf(&b, "<selected>%s</selected>\n", escapeTags(strings.TrimSpace(sel.Text)))
		if after != "" {
			fmt.Fprintf(&b, "<after>%s</after>\n", escapeTags(head(after, afterChars)))
		}
		b.WriteString("</selection>\n")
		if sel.View == "translated" && len(m.Original) > 0 {
			fmt.Fprintf(&b, "（注意：这段文字是在机器翻译的译文上划选的，可能与原意有偏差。请对照 <paper_text> 中第 %d 页的原文理解，必要时指出译文的问题。）\n", sel.Page)
		}
		b.WriteString("\n")
	} else if sel.Page > 0 {
		fmt.Fprintf(&b, "（我当前正在看第 %d 页。）\n\n", sel.Page)
	}

	fmt.Fprintf(&b, "<question>%s</question>", escapeTags(strings.TrimSpace(question)))
	return b.String()
}
