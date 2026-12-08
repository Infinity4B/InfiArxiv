// Package engine is InfiArxiv's translation engine. The reader finds
// the paragraphs of a PDF (their text and where they are on the page); this
// package packs many paragraphs into each model request, so the model sees
// whole stretches of the paper at once, then splits the answer back into
// paragraphs, which the reader lays over the originals.
package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"infiarxiv/internal/fsutil"
	"infiarxiv/internal/llm"
)

// LayoutVersion changes when the reader's paragraph detection does, so
// that layouts found by an older version are found again.
const LayoutVersion = 16

// Rect is a box in PDF points from the page's top left corner.
type Rect struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

// Block is a paragraph, heading or caption on a page. Coordinates are PDF
// points from the page's top left corner.
type Block struct {
	ID   int     `json:"id"`
	Page int     `json:"page"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	W    float64 `json:"w"`
	H    float64 `json:"h"`
	// Size is the font size of the block's text.
	Size float64 `json:"size"`
	// Lines is how many lines the block has.
	Lines int `json:"lines"`
	// Kind is "text", "heading", "caption", "reference" or "cell": a cell
	// of a table, translated on its own and laid out in the cell's box.
	Kind string `json:"kind"`
	// Align tells how a cell is set in its box: "center", "right", or
	// flush left ("").
	Align string `json:"align,omitempty"`
	// Text is the block's text, with the spans set in bold within it marked
	// <b>…</b>, those in italics <i>…</i>, the underlined ones <u>…</u>, its
	// code <code>…</code>, the spans drawn in a colour <c=#rrggbb>…</c>, and
	// its sub- and superscripts written $_{…}$ and $^{…}$; see Plain. A line
	// list's lines (a figure's label and its value) are set apart by "\n".
	Text string `json:"text"`
	// Next is the ID of the block the paragraph goes on in when a column or
	// page break, or a table or figure set beside it, broke it off; 0 if
	// it ends in this one. The parts are translated as one paragraph.
	Next int `json:"next,omitempty"`
	// Underlines are the original PDF rules attributed as underlines of text
	// in this block, in top-left page points, so the reader and PDF export
	// can erase them alongside the block's glyphs.
	Underlines []Rect `json:"underlines,omitempty"`
	// Appendix reports whether the block belongs to an appendix.
	Appendix bool `json:"appendix,omitempty"`
}

// Page is the size of a page in points.
type Page struct {
	W float64 `json:"w"`
	H float64 `json:"h"`
}

// Layout is the paragraphs of a paper, in reading order.
type Layout struct {
	Version int     `json:"version"`
	Pages   []Page  `json:"pages"`
	Blocks  []Block `json:"blocks"`
}

// Hash identifies a layout's text, to tell whether saved translations
// still belong to it.
func (l *Layout) Hash() string {
	h := sha256.New()
	for _, b := range l.Blocks {
		fmt.Fprintf(h, "%d\x00%s\x00", b.ID, b.Text)
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

const layoutFile = "layout.json"

// SaveLayout writes a paper's layout into its directory.
func SaveLayout(dir string, l *Layout) error {
	if l.Version != LayoutVersion {
		return errors.New("段落数据版本不符，请重新打开论文")
	}
	if len(l.Blocks) == 0 {
		return errors.New("没有在 PDF 中找到可翻译的文字（可能是扫描版 PDF，目前不支持）")
	}
	continued := map[int]bool{}
	for i := range l.Blocks {
		b := &l.Blocks[i]
		if b.ID != i || b.Next != 0 && (b.Next <= i || b.Next >= len(l.Blocks) || continued[b.Next]) {
			return errors.New("段落编号无效")
		}
		if b.Next != 0 {
			continued[b.Next] = true
		}
		b.Text = strings.TrimSpace(b.Text)
	}
	return writeJSON(filepath.Join(dir, layoutFile), l)
}

// LoadLayout reads a paper's layout, or returns nil without one. A layout
// of an older version still shows its translation; Current tells whether
// a new translation should find the paragraphs again.
func LoadLayout(dir string) *Layout {
	var l Layout
	if readJSON(filepath.Join(dir, layoutFile), &l) != nil || l.Version < 1 || l.Version > LayoutVersion {
		return nil
	}
	return &l
}

// Current reports whether the layout is of the current version.
func (l *Layout) Current() bool { return l != nil && l.Version == LayoutVersion }

// Result is a translation of a paper's paragraphs.
type Result struct {
	Language   string `json:"language"`
	Model      string `json:"model"`
	LayoutHash string `json:"layoutHash"`
	// Items maps block IDs to their translations.
	Items map[int]string `json:"items"`
	// Failed lists blocks the model did not translate.
	Failed   []int `json:"failed,omitempty"`
	Complete bool  `json:"complete"`
	// Appendix reports whether this translation includes the paper's appendix.
	Appendix bool `json:"appendix,omitempty"`
	// Usage adds up the requests of every run that built the result.
	Usage     llm.Totals `json:"usage"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// ResultFile is the name of the translation into language.
func ResultFile(language string) string {
	if !regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`).MatchString(language) {
		return ""
	}
	return "translation." + language + ".json"
}

// LoadResult reads the translation into language, or nil.
func LoadResult(dir, language string) *Result {
	var r Result
	name := ResultFile(language)
	if name == "" || readJSON(filepath.Join(dir, name), &r) != nil {
		return nil
	}
	if r.Items == nil {
		r.Items = map[int]string{}
	}
	return &r
}

// Settings tune a translation.
type Settings struct {
	Model          string
	SourceLanguage string // a tag, or "auto"
	TargetLanguage string
	// BatchChars caps the source characters of one request.
	BatchChars int
	// Concurrency is how many requests run at once.
	Concurrency int
	// References also translates the bibliography.
	References bool
	// Appendix also translates the appendix.
	Appendix bool
	// Extra goes into the body of OpenAI-format requests, such as the
	// switch that turns a model's reasoning off.
	Extra        map[string]any
	CustomPrompt string
	Title        string
	Abstract     string
	// StartPage is the page (1-based) translating starts at, the one the
	// reader shows, going round to the first page after the last; 0 starts
	// at the beginning.
	StartPage int
}

// Segment is a translated block.
type Segment struct {
	ID   int    `json:"id"`
	Text string `json:"text"`
}

// Progress reports how far a translation is.
type Progress struct {
	Done, Total   int // blocks
	Requests      int // requests sent so far
	Failed        int
	DoneChars     int
	TotalChars    int
	ActiveBatches int
	// Usage is Result.Usage so far.
	Usage llm.Totals
}

// Translator sends batches to a model.
type Translator struct {
	Endpoint llm.Endpoint
	Settings Settings
	// OnSegments is called with segments as they arrive, from several
	// goroutines one at a time.
	OnSegments func([]Segment)
	// OnProgress is called after each change of progress.
	OnProgress func(Progress)
	// OnBatch is called after each finished request, to save the result,
	// which nothing changes while it runs.
	OnBatch func()
	// Logf records what went wrong with a request, in the user's language.
	Logf func(format string, args ...any)

	mu sync.Mutex
	// budget is the max_tokens of each request: generous, as reasoning
	// models think before they answer, raised when an answer is cut off
	// and lowered when the service refuses it.
	budget int
	// extra is Settings.Extra until the service rejects it.
	extra map[string]any
	// problems counts what went wrong, for the summary.
	problems map[string]int
}

// Output budgets of a request, in tokens.
const (
	startBudget = 16384
	maxBudget   = 65536
	minBudget   = 2048
)

type batch struct {
	ids     []int
	chars   int
	attempt int
}

// chars is the length of a block's text, in characters, tags aside.
func chars(b Block) int { return len([]rune(Plain(b.Text))) }

// Translatable reports whether a block goes to the model.
func Translatable(b Block, references, appendix bool) bool {
	if b.Kind == "reference" && !references {
		return false
	}
	if b.Appendix && !appendix {
		return false
	}
	letters := 0
	for _, r := range Plain(b.Text) {
		if unicode.IsLetter(r) {
			letters++
		}
	}
	return letters >= 2
}

// units groups ids into what is translated as one segment, in reading
// order: the blocks of a paragraph broken across blocks (see Block.Next),
// as far as they are all in ids, or else a single block.
func units(blocks []Block, ids []int) [][]int {
	in := map[int]bool{}
	for _, id := range ids {
		in[id] = true
	}
	continued := map[int]bool{}
	for _, id := range ids {
		if n := blocks[id].Next; n > id && in[n] {
			continued[n] = true
		}
	}
	var out [][]int
	for _, id := range ids {
		if continued[id] {
			continue // in the unit of the block it continues
		}
		u := []int{id}
		for n := blocks[id].Next; n > u[len(u)-1] && n < len(blocks) && in[n]; n = blocks[n].Next {
			u = append(u, n)
		}
		out = append(out, u)
	}
	return out
}

// plan packs the blocks of todo into batches of about max source
// characters, keeping reading order. A batch ends early at a heading once
// it is more than half full, so that sections stay together. The blocks of
// a broken paragraph always share a batch.
func plan(blocks []Block, todo []int, max int) []*batch {
	var out []*batch
	cur := &batch{}
	for _, u := range units(blocks, todo) {
		b := blocks[u[0]]
		n := 0
		for _, id := range u {
			n += chars(blocks[id])
		}
		full := cur.chars > 0 && (cur.chars+n > max || len(cur.ids) >= 120 ||
			b.Kind == "heading" && cur.chars > max/2)
		if full {
			out = append(out, cur)
			cur = &batch{}
		}
		cur.ids = append(cur.ids, u...)
		cur.chars += n
	}
	if len(cur.ids) > 0 {
		out = append(out, cur)
	}
	return out
}

// fromPage splits ids, in reading order, into the runs they are sent in
// when translating starts at page start: from the first paragraph with a
// block on that page or after it to the end, then from the beginning. The
// blocks of a broken paragraph stay in one run, so one that goes on onto
// the page leads. With start before the first page, or after the last
// paragraph's, it is ids alone.
func fromPage(blocks []Block, ids []int, start int) [][]int {
	if len(ids) == 0 {
		return nil
	}
	us := units(blocks, ids)
	k := slices.IndexFunc(us, func(u []int) bool {
		return slices.ContainsFunc(u, func(id int) bool { return blocks[id].Page >= start })
	})
	if start <= 1 || k <= 0 {
		return [][]int{ids}
	}
	var lead, rest []int
	for i, u := range us {
		if i < k {
			rest = append(rest, u...)
		} else {
			lead = append(lead, u...)
		}
	}
	return [][]int{lead, rest}
}

// planFrom plans the runs of fromPage one after the other: no batch takes
// the end of the paper and its beginning together, as the model is told it
// reads on.
func planFrom(blocks []Block, ids []int, max, start int) []*batch {
	var out []*batch
	for _, run := range fromPage(blocks, ids, start) {
		out = append(out, plan(blocks, run, max)...)
	}
	return out
}

// maxAttempts is how many times a block is sent before it is left in the
// original.
const maxAttempts = 4

// retryWait is the first pause after a failed request, doubled each time;
// rescuePause the pause before the last pass. Tests shorten them.
var (
	retryWait   = 3 * time.Second
	rescuePause = 3 * time.Second
)

// Run translates the blocks of l that res lacks, adding them to res, and
// returns when every block is translated or has failed. Up to
// Settings.Concurrency requests run at once.
func (t *Translator) Run(ctx context.Context, l *Layout, res *Result) error {
	s := t.Settings
	if s.BatchChars <= 0 {
		s.BatchChars = 6000
	}
	if s.Concurrency <= 0 {
		s.Concurrency = 1
	}
	t.mu.Lock()
	if t.budget == 0 {
		t.budget = startBudget
	}
	t.extra = s.Extra
	t.problems = map[string]int{}
	t.mu.Unlock()

	var mu sync.Mutex // guards res and prog
	var todo, all []int
	prog := Progress{Usage: res.Usage}
	for _, b := range l.Blocks {
		if Translatable(b, s.References, s.Appendix) {
			all = append(all, b.ID)
		}
	}
	// A broken paragraph is translated whole: a part translated on its own
	// (by a version that did not join them) is translated again with the
	// rest.
	for _, u := range units(l.Blocks, all) {
		if slices.ContainsFunc(u, func(id int) bool { _, ok := res.Items[id]; return !ok }) {
			for _, id := range u {
				delete(res.Items, id)
			}
		}
	}
	for _, id := range all {
		n := chars(l.Blocks[id])
		prog.Total++
		prog.TotalChars += n
		if _, ok := res.Items[id]; ok {
			prog.Done++
			prog.DoneChars += n
			continue
		}
		todo = append(todo, id)
	}
	res.Failed = nil
	report := func() {
		if t.OnProgress != nil {
			mu.Lock()
			p := prog
			mu.Unlock()
			t.OnProgress(p)
		}
	}
	report()
	missing := func() []int {
		mu.Lock()
		defer mu.Unlock()
		var out []int
		for _, id := range todo {
			if _, ok := res.Items[id]; !ok {
				out = append(out, id)
			}
		}
		return out
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var fatal error
	var fatalOnce sync.Once
	system := systemPrompt(s)

	// pass sends queue and the retries it leads to.
	pass := func(queue []*batch, concurrency int) {
		work := make(chan *batch)
		results := make(chan []*batch)
		var wg sync.WaitGroup
		for range concurrency {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for b := range work {
					mu.Lock()
					prog.Requests++
					prog.ActiveBatches++
					mu.Unlock()
					report()
					got, usage, err, usedBudget, usedExtra := t.request(ctx, system, l, b, func(seg []Segment) {
						mu.Lock()
						fresh := seg[:0:0]
						for _, sg := range seg {
							if _, dup := res.Items[sg.ID]; dup {
								continue
							}
							res.Items[sg.ID] = sg.Text
							prog.Done++
							prog.DoneChars += chars(l.Blocks[sg.ID])
							fresh = append(fresh, sg)
						}
						mu.Unlock()
						if t.OnSegments != nil && len(fresh) > 0 {
							t.OnSegments(fresh)
						}
						report()
					})
					mu.Lock()
					prog.ActiveBatches--
					// A request the service refused costs nothing; one cut
					// short after it began answering does.
					if err == nil || usage.InputTokens > 0 || usage.OutputTokens > 0 {
						res.Usage.Add(usage)
						prog.Usage = res.Usage
					}
					mu.Unlock()
					report()
					var retry []*batch
					switch {
					case ctx.Err() != nil:
					case err != nil && t.adapt(err, usedBudget, usedExtra):
						retry = []*batch{b} // the same request, changed; not an attempt
					case err != nil && fatalError(err):
						fatalOnce.Do(func() { fatal = err; cancel() })
					default:
						if usage.Truncated {
							t.grow(len(got), len(b.ids), usage.ReasoningChars)
						}
						retry = t.retries(ctx, l, b, got, err)
					}
					if t.OnBatch != nil {
						mu.Lock() // OnBatch reads res
						t.OnBatch()
						mu.Unlock()
					}
					select {
					case results <- retry:
					case <-ctx.Done():
					}
				}
			}()
		}
		inflight := 0
		for (len(queue) > 0 || inflight > 0) && ctx.Err() == nil {
			var send chan *batch
			var next *batch
			if len(queue) > 0 {
				send, next = work, queue[0]
			}
			select {
			case send <- next:
				queue = queue[1:]
				inflight++
			case retry := <-results:
				inflight--
				queue = append(queue, retry...)
			case <-ctx.Done():
			}
		}
		close(work)
		wg.Wait()
	}

	pass(planFrom(l.Blocks, todo, s.BatchChars, s.StartPage), s.Concurrency)
	// What still failed gets one more, gentler pass: small requests, one at
	// a time, after a pause.
	if left := missing(); len(left) > 0 && fatal == nil && ctx.Err() == nil {
		t.logf("还有 %d 段未翻译，稍后逐批重试", len(left))
		select {
		case <-time.After(rescuePause):
		case <-ctx.Done():
		}
		pass(planFrom(l.Blocks, left, max(s.BatchChars/3, 1500), s.StartPage), 1)
	}
	res.Failed = missing()
	if len(res.Failed) > 0 {
		t.logf("%d 段在多次重试后仍未翻译，保留原文", len(res.Failed))
	}
	if fatal != nil {
		return fatal
	}
	return ctx.Err()
}

func (t *Translator) logf(format string, args ...any) {
	if t.Logf != nil {
		t.Logf(format, args...)
	}
}

// problem notes what went wrong, for Problem, and logs it.
func (t *Translator) problem(key, format string, args ...any) {
	t.mu.Lock()
	t.problems[key]++
	t.mu.Unlock()
	t.logf(format, args...)
}

// Problem summarizes, in a few words, what went wrong most often, or "".
func (t *Translator) Problem() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	best, n := "", 0
	for k, v := range t.problems {
		if v > n {
			best, n = k, v
		}
	}
	return best
}

// grow raises the output budget after an answer stopped at it.
func (t *Translator) grow(got, want, reasoning int) {
	t.mu.Lock()
	before := t.budget
	t.budget = min(t.budget*2, maxBudget)
	after := t.budget
	t.mu.Unlock()
	if reasoning > 0 && got == 0 {
		t.problem("模型的输出额度被思考过程用完", "回答被截断：模型思考了约 %d 字后用完了输出额度（%d tokens），没有写出译文；额度提高到 %d", reasoning, before, after)
	} else {
		t.problem("回答超出输出额度被截断", "回答被截断：%d 段只返回了 %d 段（输出额度 %d tokens）；额度提高到 %d", want, got, before, after)
	}
}

var tokenLimitRE = regexp.MustCompile(`(?i)max_(completion_)?tokens|maximum.*tokens|tokens.*(maximum|exceed|too large|range)`)

// adapt changes the requests after an error the service would answer the
// same way again, and reports whether it did: a budget above the model's
// limit is lowered, request fields the service does not know are dropped.
func (t *Translator) adapt(err error, usedBudget int, usedExtra map[string]any) bool {
	var apiErr *llm.APIError
	if !errors.As(err, &apiErr) || (apiErr.Status != 400 && apiErr.Status != 422) {
		return false
	}
	var log string
	var args []any
	t.mu.Lock()
	body := apiErr.Body
	if tokenLimitRE.MatchString(body) && usedBudget > minBudget {
		if usedBudget > t.budget {
			t.mu.Unlock()
			return true
		}
		t.budget = max(usedBudget/2, minBudget)
		log, args = "服务不接受这么大的输出额度，降到 %d tokens 后重试", []any{t.budget}
		t.mu.Unlock()
		t.logf(log, args...)
		return true
	}
	if len(usedExtra) > 0 && llm.RejectsExtra(err, usedExtra) {
		if len(t.extra) > 0 {
			t.extra = nil
		}
		t.mu.Unlock()
		t.logf("服务不支持关闭思考的参数，改为不带该参数重试")
		return true
	}
	t.mu.Unlock()
	return false
}

// retries returns the batches to send again for the blocks of b the model
// left out: the same request after a failed one, else halves of what is
// missing, then single blocks, up to maxAttempts each.
func (t *Translator) retries(ctx context.Context, l *Layout, b *batch, got map[int]bool, err error) []*batch {
	var missing []int
	for _, id := range b.ids {
		if !got[id] {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	if err != nil {
		t.problem("请求失败："+shortError(err), "请求失败（第 %d 次，%d 段）：%v", b.attempt+1, len(b.ids), err)
	} else if len(got) == 0 {
		t.problem("模型返回了空的回答", "模型没有返回任何段落（第 %d 次，%d 段）", b.attempt+1, len(b.ids))
	} else {
		t.problem("模型漏掉了部分段落", "模型漏掉了 %d / %d 段，拆小后重试", len(missing), len(b.ids))
	}
	if b.attempt+1 >= maxAttempts {
		return nil
	}
	if err != nil {
		// A whole request failed (network, rate limit, overload): wait,
		// longer each time, then send the same request again.
		wait := time.Duration(1<<b.attempt) * retryWait
		var apiErr *llm.APIError
		if errors.As(err, &apiErr) && apiErr.Status == 429 {
			wait *= 3
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return nil
		}
		if len(missing) == len(b.ids) {
			return []*batch{{ids: missing, chars: b.chars, attempt: b.attempt + 1}}
		}
	}
	n := 0
	for _, id := range missing {
		n += chars(l.Blocks[id])
	}
	size := max(n/2, 1)
	if len(missing) <= 2 {
		size = 1 // one block per request
	}
	var out []*batch
	for _, nb := range plan(l.Blocks, missing, size) {
		nb.attempt = b.attempt + 1
		out = append(out, nb)
	}
	return out
}

func shortError(err error) string {
	var apiErr *llm.APIError
	if errors.As(err, &apiErr) {
		return fmt.Sprintf("HTTP %d", apiErr.Status)
	}
	if errors.Is(err, errStalled) {
		return "长时间没有响应"
	}
	return "无法连接模型服务"
}

// fatalError reports errors no retry fixes, such as a wrong key or model.
func fatalError(err error) bool {
	var apiErr *llm.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Status {
		case 400, 401, 403, 404:
			return true
		}
	}
	return false
}

var segRE = regexp.MustCompile(`(?is)<seg\b[^>]*>(.*?)</seg\s*>`)
var segIDRE = regexp.MustCompile(`(?i)\bid\s*=\s*["']?(\d+)["']?`)

// stallTimeout ends a request whose answer stops coming.
const stallTimeout = 2 * time.Minute

var errStalled = errors.New("模型服务长时间没有响应")

// request sends one batch and calls onSegments with each segment as its
// closing tag arrives, the parts of a broken paragraph together. It
// returns the block IDs it got.
func (t *Translator) request(ctx context.Context, system string, l *Layout, b *batch, onSegments func([]Segment)) (map[int]bool, llm.Usage, error, int, map[string]any) {
	want := map[int][]int{} // segment ID: its blocks
	for _, u := range units(l.Blocks, b.ids) {
		want[u[0]] = u
	}
	got := map[int]bool{}
	var buf strings.Builder
	parsed := 0
	var flush func()
	flush = func() {
		text := buf.String()[parsed:]
		ms := segRE.FindAllStringSubmatchIndex(text, -1)
		var segs []Segment
		malformedAdvance := -1
		for _, m := range ms {
			attrs := text[m[0]:m[1]]
			openEnd := strings.IndexByte(attrs, '>')
			if openEnd < 0 {
				continue
			}
			idMatch := segIDRE.FindStringSubmatch(attrs[:openEnd])
			if len(idMatch) < 2 {
				continue
			}
			id := atoi(idMatch[1])
			u := want[id]
			if u == nil || got[id] {
				continue
			}
			var keep style
			var colors []string
			keepLines := false
			for _, bid := range u {
				keep |= stylesOf(l.Blocks[bid].Text)
				colors = append(colors, colorsOf(l.Blocks[bid].Text)...)
				if strings.Contains(l.Blocks[bid].Text, "\n") {
					keepLines = true
				}
			}
			bodyStart := m[2]
			bodyEnd := m[3]
			body := text[bodyStart:bodyEnd]
			if nested := strings.Index(strings.ToLower(body), "<seg"); nested >= 0 {
				// A missing closing tag must not consume the next segment.
				malformedAdvance = m[2] + nested
				break
			}
			body = cleanSegment(body, keep, keepLines, colors...)
			if body == "" {
				continue
			}
			parts := []string{body}
			if len(u) > 1 {
				weights := make([]int, len(u))
				for i, bid := range u {
					weights[i] = chars(l.Blocks[bid])
				}
				parts = splitTranslation(body, weights)
			}
			for i, bid := range u {
				got[bid] = true
				segs = append(segs, Segment{ID: bid, Text: parts[i]})
			}
		}
		if malformedAdvance >= 0 {
			parsed += malformedAdvance
		} else if len(ms) > 0 {
			parsed += ms[len(ms)-1][1]
		}
		if len(segs) > 0 {
			onSegments(segs)
		}
		if malformedAdvance >= 0 {
			flush()
		}
	}
	t.mu.Lock()
	budget, extra := t.budget, t.extra
	t.mu.Unlock()

	// A watchdog ends the request when nothing arrives for stallTimeout
	// (the reasoning before the first word included).
	rctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	alive := make(chan struct{}, 1)
	ping := func() {
		select {
		case alive <- struct{}{}:
		default:
		}
	}
	go func() {
		timer := time.NewTimer(stallTimeout)
		defer timer.Stop()
		for {
			select {
			case <-rctx.Done():
				return
			case <-alive:
				timer.Reset(stallTimeout)
			case <-timer.C:
				cancel(errStalled)
				return
			}
		}
	}()
	_, usage, err := t.Endpoint.Stream(rctx, llm.Request{
		Model:      t.Settings.Model,
		System:     system,
		Messages:   []llm.Message{{Role: "user", Content: userPrompt(l, b.ids)}},
		MaxTokens:  budget,
		Extra:      extra,
		OnActivity: ping,
	}, func(delta string) error {
		buf.WriteString(delta)
		if strings.Contains(delta, ">") {
			flush()
		}
		return nil
	})
	flush()
	if context.Cause(rctx) == errStalled && ctx.Err() == nil {
		err = errStalled
	}
	return got, usage, err, budget, extra
}

func atoi(s string) int {
	n := 0
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return n
}

var brRE = regexp.MustCompile(`(?i)<\s*br\s*/?>`)
var escapedInlineTagRE = regexp.MustCompile(`&lt;/?(em|ins|u|i|b|strong|code|tt|c\s*=)[^&]*?&gt;`)

// cleanSegment trims a translation and undoes escapes models sometimes add.
// It keeps the translation's well-formed spans of the styles the source has
// (keep), its colours only in the source's (colors), and drops any other
// tags. When keepLines is true (a line-list
// block whose source has explicit line breaks), line breaks in the answer
// are kept and normalized; otherwise accidental line breaks in ordinary
// prose are joined back into a single line.
func cleanSegment(s string, keep style, keepLines bool, colors ...string) string {
	s = strings.TrimSpace(s)
	s = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(s)
	// Preserve escaped literal tags such as &lt;B&gt;, while retaining the
	// historical treatment of lower-case style tags emitted by the model.
	s = escapedInlineTagRE.ReplaceAllStringFunc(s, func(tag string) string {
		return strings.NewReplacer("&lt;", "<", "&gt;", ">").Replace(tag)
	})
	if keepLines {
		s = brRE.ReplaceAllString(s, "\n")
	}
	s = strings.TrimSpace(cleanInline(s, keep, colors...))
	s = strings.NewReplacer("&lt;", "<", "&gt;", ">", "&amp;", "&").Replace(s)
	if !strings.Contains(s, "\n") {
		return s
	}
	var lines []string
	for _, line := range strings.Split(s, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	if keepLines {
		return strings.Join(lines, "\n")
	}
	return joinParts(lines)
}

var languageNames = map[string]string{
	"zh-Hans": "Simplified Chinese", "zh-Hant": "Traditional Chinese", "en": "English", "ja": "Japanese",
	"ko": "Korean", "fr": "French", "de": "German", "es": "Spanish", "it": "Italian",
	"pt-BR": "Brazilian Portuguese", "pt-PT": "European Portuguese", "ru": "Russian", "tr": "Turkish",
	"vi": "Vietnamese", "id": "Indonesian", "ms": "Malay", "fil": "Filipino", "pl": "Polish", "ar": "Arabic",
}

// LanguageName returns the English name of a language tag.
func LanguageName(tag string) string {
	if n, ok := languageNames[tag]; ok {
		return n
	}
	return tag
}

func systemPrompt(s Settings) string {
	var b strings.Builder
	target := LanguageName(s.TargetLanguage)
	source := "the source language"
	if s.SourceLanguage != "" && s.SourceLanguage != "auto" {
		source = LanguageName(s.SourceLanguage)
	}
	fmt.Fprintf(&b, "You are an expert translator of academic papers. Translate segments of a paper from %s into %s.\n\n", source, target)
	if s.Title != "" {
		fmt.Fprintf(&b, "Paper title: %s\n", s.Title)
	}
	if abs := strings.TrimSpace(s.Abstract); abs != "" {
		if r := []rune(abs); len(r) > 1500 {
			abs = string(r[:1500]) + "…"
		}
		fmt.Fprintf(&b, "Abstract (context only, do not output it): %s\n", abs)
	}
	b.WriteString(`
The input is a run of consecutive segments in reading order, each written as <seg id="N">…</seg>. The text was extracted from a PDF, so it may contain line-break hyphens, stray spaces and garbled math symbols. A paragraph that a column or page break, or a table or figure beside it, broke apart has been joined back into one segment: translate it as one paragraph.

Rules:
- Answer with every segment, in the same order, as <seg id="N">translation</seg>, and nothing else: no notes, no code fences.
- A segment with lines="preserve" spans multiple lines (such as affiliations, metadata or a list): keep the exact same line breaks in your translation, one translated line per source line. Keep single-line segments on one line.
- Translate faithfully and fluently, in the style of academic writing in ` + target + `. Use the same translation for a term throughout. On a key technical term's first use, you may add the original term in parentheses.
- Keep citations ([12], (Vaswani et al., 2017)), numbers, URLs, code, and the names of people, models, datasets and methods unchanged.
- Write mathematics as inline LaTeX between $ signs, e.g. $O(n^2 \cdot d)$ or $d_{\text{model}}$, repairing symbols the extraction garbled. Never use $$ or \[ \].
- A segment with kind="heading" is a heading: keep its numbering and translate it concisely. kind="caption" is a figure or table caption: keep its label, e.g. "Figure 1:", translated.
- A segment with kind="cell" is one cell of a table (a row or column name, a heading, the name of a group of rows). Consecutive cells are separate cells, not a sentence: translate each on its own as a short phrase, as concise as the source; never merge it with its neighbours, never complete it into a sentence, and add no punctuation.
- Keep short labels that open a paragraph, such as "Q1:", "A1:", "C1." or "RQ2:", exactly as written, the same in every segment of the paper; translate only the text after them.
- Text set in bold is marked <b>…</b>, text set in italics <i>…</i>, underlined text <u>…</u>, code (text set in a monospaced font) <code>…</code>, and text drawn in a colour <c=#rrggbb>…</c>, with its colour. Put the same tags around the words of your translation that render that text, as many spans of each as the segment has, nested as in the source, each <c=…> with the same colour: never add <b>, <i>, <u>, <code> or <c=…> where the source has none, never drop one, and never put one inside $…$. Every other < and > is written &lt; and &gt;.
- Copy the text inside <code>…</code> exactly as it is, character for character: never translate it, never reword it, and never write it as $…$ math, even when it looks like a formula, e.g. <code>[x,y,z,rx,ry,rz,w]</code> stays <code>[x,y,z,rx,ry,rz,w]</code>.
- Sub- and superscripts of the text are written as inline math, e.g. H$_{2}$ or a footnote mark problem$^{1}$: keep each one, on the word it goes with in your translation.
- Never merge, split, skip or reorder segments.
`)
	if c := strings.TrimSpace(s.CustomPrompt); c != "" {
		fmt.Fprintf(&b, "\nAdditional instructions from the reader:\n%s\n", c)
	}
	return b.String()
}

// userPrompt writes the blocks of ids as segments, a broken paragraph as
// one, under the ID of its first block.
func userPrompt(l *Layout, ids []int) string {
	var b strings.Builder
	for _, u := range units(l.Blocks, ids) {
		blk := l.Blocks[u[0]]
		kind := ""
		if blk.Kind == "heading" || blk.Kind == "caption" || blk.Kind == "cell" {
			kind = ` kind="` + blk.Kind + `"`
		}
		parts := make([]string, len(u))
		for i, id := range u {
			parts[i] = l.Blocks[id].Text
		}
		text := promptText(joinParts(parts))
		if strings.Contains(text, "\n") {
			fmt.Fprintf(&b, "<seg id=\"%d\"%s lines=\"preserve\">\n%s\n</seg>\n", u[0], kind, text)
		} else {
			fmt.Fprintf(&b, "<seg id=\"%d\"%s>%s</seg>\n", u[0], kind, text)
		}
	}
	return b.String()
}

// PageTexts returns the text of each page as the translation reads, the
// original where a block has no translation, for the assistant.
func PageTexts(l *Layout, res *Result) []string {
	pages := make([]strings.Builder, len(l.Pages))
	for _, b := range l.Blocks {
		if b.Page < 1 || b.Page > len(pages) {
			continue
		}
		text := b.Text
		if res != nil {
			if tr, ok := res.Items[b.ID]; ok {
				text = tr
			}
		}
		pages[b.Page-1].WriteString(Plain(text))
		pages[b.Page-1].WriteString("\n")
	}
	out := make([]string, len(pages))
	for i := range pages {
		out[i] = pages[i].String()
	}
	return out
}

func writeJSON(path string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return fsutil.ReplaceFile(tmp, path)
}

func readJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

// SaveResult writes res into dir.
func SaveResult(dir string, res *Result) error {
	res.UpdatedAt = time.Now()
	return writeJSON(filepath.Join(dir, ResultFile(res.Language)), res)
}
