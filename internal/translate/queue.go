// Package translate queues translations of papers and runs them one at a
// time.
package translate

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"infiarxiv/internal/engine"
	"infiarxiv/internal/fsutil"
	"infiarxiv/internal/library"
	"infiarxiv/internal/llm"
	"infiarxiv/internal/store"
)

// Status is where a task is.
type Status string

const (
	StatusQueued      Status = "queued"
	StatusPreparing   Status = "preparing"
	StatusRunning     Status = "running"
	StatusCompleted   Status = "completed"
	StatusReview      Status = "review"
	StatusFailed      Status = "failed"
	StatusCancelled   Status = "cancelled"
	StatusInterrupted Status = "interrupted"
)

func (s Status) active() bool {
	return s == StatusQueued || s == StatusPreparing || s == StatusRunning
}

// retryable reports whether a task in s can be queued again (Retry).
func (s Status) retryable() bool {
	return s == StatusFailed || s == StatusCancelled || s == StatusInterrupted || s == StatusReview
}

// Task is one translation of one paper.
type Task struct {
	ID      string `json:"id"`
	PaperID string `json:"paperId"`
	Title   string `json:"title"`
	Source  string `json:"source"`
	Target  string `json:"target"`
	Status  Status `json:"status"`
	Message string `json:"message"`
	// Percent is -1 when progress is unknown.
	Percent   int       `json:"percent"`
	Model     string    `json:"model"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	// Usage is the tokens the translation has taken so far, and its cost.
	Usage *llm.Totals `json:"usage,omitempty"`
	// StartPage is the page the translation starts at, the one the reader
	// showed when it was asked for, going round to the first page after the
	// last; 0, as in tasks saved before it was kept, starts at the
	// beginning. A retried task starts at it again.
	StartPage int `json:"startPage,omitempty"`
	// Estimate is the tokens and cost predicted for the task's run before
	// it sent anything, the run under way or the last: on a resumed task,
	// of what was left. Usage after the run is to be read against it.
	Estimate *engine.Estimate `json:"estimate,omitempty"`
	// Appendix forces translating the paper's appendix even when the global
	// default setting is off; persisted so Retry keeps it.
	Appendix bool `json:"appendix,omitempty"`

	// resume keeps what an earlier run of the task translated.
	resume bool
}

// Queue runs translation tasks.
type Queue struct {
	path string
	// logs is the folder of translation logs, one per paper, kept apart
	// from the library.
	logs     string
	settings *store.Store
	lib      *library.Library
	// OnChange is called with a copy of a task whenever it changes.
	OnChange func(Task)
	// OnPaper is called when a paper gets a new translation.
	OnPaper func(library.Paper)
	// OnSegments is called with translated paragraphs as they arrive.
	OnSegments func(paperID, language string, segs []engine.Segment)

	mu      sync.Mutex
	tasks   []*Task
	cancel  map[string]context.CancelFunc
	wake    chan struct{}
	started bool
}

// NewQueue loads the tasks saved at path, logging translations into the
// folder logs. Tasks that were running when the app quit become
// interrupted.
func NewQueue(path, logs string, st *store.Store, lib *library.Library) (*Queue, error) {
	q := &Queue{path: path, logs: logs, settings: st, lib: lib,
		cancel: map[string]context.CancelFunc{}, wake: make(chan struct{}, 1)}
	data, err := os.ReadFile(path)
	if err == nil {
		_ = json.Unmarshal(data, &q.tasks)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, t := range q.tasks {
		if t.Status.active() {
			t.Status, t.Message, t.Percent = StatusInterrupted, "应用已退出，点击重试继续", -1
		}
	}
	return q, nil
}

// Start runs the worker.
func (q *Queue) Start() {
	q.mu.Lock()
	if q.started {
		q.mu.Unlock()
		return
	}
	q.started = true
	q.mu.Unlock()
	go q.worker()
}

func (q *Queue) persistLocked() {
	data, err := json.MarshalIndent(q.tasks, "", "  ")
	if err != nil {
		return
	}
	tmp := q.path + ".tmp"
	if os.WriteFile(tmp, data, 0o600) == nil {
		_ = fsutil.ReplaceFile(tmp, q.path)
	}
}

func (q *Queue) changed(t *Task, persist bool) {
	q.mu.Lock()
	t.UpdatedAt = time.Now()
	cp := *t
	if persist {
		q.persistLocked()
	}
	q.mu.Unlock()
	if q.OnChange != nil {
		q.OnChange(cp)
	}
}

// LogFile is the translation log of a paper in the folder logs.
func LogFile(logs, paperID string) string { return filepath.Join(logs, paperID+".log") }

// Active reports whether a task is queued or running.
func (q *Queue) Active() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return slices.ContainsFunc(q.tasks, func(t *Task) bool { return t.Status.active() })
}

// ActiveCount is how many tasks are queued or running.
func (q *Queue) ActiveCount() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	n := 0
	for _, t := range q.tasks {
		if t.Status.active() {
			n++
		}
	}
	return n
}

// ActiveFor reports whether a task of a paper is queued or running.
func (q *Queue) ActiveFor(paperID string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return slices.ContainsFunc(q.tasks, func(t *Task) bool { return t.PaperID == paperID && t.Status.active() })
}

// List returns the tasks, newest first.
func (q *Queue) List() []Task {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := make([]Task, 0, len(q.tasks))
	for i := len(q.tasks) - 1; i >= 0; i-- {
		out = append(out, *q.tasks[i])
	}
	return out
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Add queues a translation of a paper with the current settings, starting
// at page startPage (see Task.StartPage).
func (q *Queue) Add(paperID string, startPage int) (Task, error) {
	return q.add(paperID, false, startPage, false)
}

// Resume translates only what the paper's translation into the current
// target language lacks: the paragraphs a finished translation left
// untranslated, or the rest of an interrupted one. The paper's last task
// of that language is retried if it can be; with no record of it left,
// a new task keeps what was translated. What is left is translated from
// page startPage on, or, given 0, from where the task started before.
func (q *Queue) Resume(paperID string, startPage int) (Task, error) {
	return q.resume(paperID, startPage, false)
}

// TranslateAppendix translates the paper's appendix into the current target
// language, keeping any paragraphs already translated, and marks the task
// and result as including the appendix regardless of the global default
// setting. With no existing translation, it translates the whole paper
// including the appendix.
func (q *Queue) TranslateAppendix(paperID string, startPage int) (Task, error) {
	return q.resume(paperID, startPage, true)
}

func (q *Queue) resume(paperID string, startPage int, appendix bool) (Task, error) {
	target := q.settings.Get().Translation.TargetLanguage
	q.mu.Lock()
	var last *Task
	for _, t := range q.tasks {
		if t.PaperID == paperID && t.Target == target {
			last = t
		}
	}
	if last != nil && last.Status.active() {
		q.mu.Unlock()
		return Task{}, errors.New("这篇论文的同语言翻译已在队列中")
	}
	if last != nil && last.Status.retryable() {
		if appendix {
			last.Appendix = true
		}
		q.requeueLocked(last, startPage)
		cp := *last
		q.mu.Unlock()
		q.changed(last, true)
		q.poke()
		return cp, nil
	}
	q.mu.Unlock()
	return q.add(paperID, true, startPage, appendix)
}

func (q *Queue) add(paperID string, resume bool, startPage int, appendix bool) (Task, error) {
	p, err := q.lib.Get(paperID)
	if err != nil {
		return Task{}, err
	}
	s := q.settings.Get().Translation
	if s.ProviderID == "" || s.Model == "" {
		return Task{}, errors.New("尚未设置翻译模型，请先在设置中选择服务和模型")
	}
	if !engine.LoadLayout(q.lib.Dir(paperID)).Current() {
		return Task{}, errors.New("还没有这篇论文的段落数据，请在阅读器中打开后再翻译")
	}
	// What it is expected to take, told as it is queued; the run predicts
	// it again with the settings it starts with. Read before the queue is
	// locked, so that the check for the same translation and the adding
	// stay one step.
	est, estErr := q.Estimate(paperID, resume, appendix)
	q.mu.Lock()
	for _, t := range q.tasks {
		if t.PaperID == paperID && t.Target == s.TargetLanguage && t.Status.active() {
			q.mu.Unlock()
			return Task{}, errors.New("这篇论文的同语言翻译已在队列中")
		}
	}
	t := &Task{
		ID: newID(), PaperID: paperID, Title: p.Title,
		Source: s.SourceLanguage, Target: s.TargetLanguage,
		Status: StatusQueued, Message: "等待翻译", Percent: -1,
		CreatedAt: time.Now(), StartPage: max(startPage, 0),
		Appendix: appendix, resume: resume,
	}
	if estErr == nil && est.Batches > 0 {
		t.Estimate = &est
	}
	q.tasks = append(q.tasks, t)
	cp := *t
	q.mu.Unlock()
	q.changed(t, true)
	q.poke()
	return cp, nil
}

func (q *Queue) poke() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *Queue) find(id string) *Task {
	for _, t := range q.tasks {
		if t.ID == id {
			return t
		}
	}
	return nil
}

// Cancel stops a running task or unqueues a waiting one.
func (q *Queue) Cancel(id string) {
	q.mu.Lock()
	t := q.find(id)
	if t == nil {
		q.mu.Unlock()
		return
	}
	if cancel, ok := q.cancel[id]; ok {
		q.mu.Unlock()
		cancel()
		return
	}
	if t.Status == StatusQueued {
		t.Status, t.Message = StatusCancelled, "已取消"
	}
	q.mu.Unlock()
	q.changed(t, true)
}

// Retry queues a failed, cancelled or interrupted task again, or one that
// left paragraphs untranslated: what it translated is kept.
func (q *Queue) Retry(id string) error {
	q.mu.Lock()
	t := q.find(id)
	if t == nil || !t.Status.retryable() {
		q.mu.Unlock()
		return nil
	}
	for _, other := range q.tasks {
		if other != t && other.PaperID == t.PaperID && other.Target == t.Target && other.Status.active() {
			q.mu.Unlock()
			return errors.New("该论文已有翻译任务正在处理")
		}
	}
	q.requeueLocked(t, 0)
	q.mu.Unlock()
	q.changed(t, true)
	q.poke()
	return nil
}

// CancelFor cancels every queued or running translation for a paper. It is
// used before deleting the paper so an in-flight save cannot race deletion.
func (q *Queue) CancelFor(paperID string) {
	q.mu.Lock()
	var changed []*Task
	for _, t := range q.tasks {
		if t.PaperID != paperID {
			continue
		}
		if cancel, ok := q.cancel[t.ID]; ok {
			cancel()
		} else if t.Status == StatusQueued {
			t.Status, t.Message = StatusCancelled, "已取消"
			changed = append(changed, t)
		}
	}
	q.mu.Unlock()
	for _, t := range changed {
		q.changed(t, true)
	}
	// Deletion follows this call, so wait until a running worker has removed
	// its cancel handle and finished its final save.
	for {
		q.mu.Lock()
		pending := false
		for _, t := range q.tasks {
			if t.PaperID == paperID {
				if _, ok := q.cancel[t.ID]; ok {
					pending = true
					break
				}
			}
		}
		q.mu.Unlock()
		if !pending {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// requeueLocked queues a task again, keeping what it translated, from page
// startPage on, or from its own start page given 0.
func (q *Queue) requeueLocked(t *Task, startPage int) {
	t.Status, t.Message, t.Percent = StatusQueued, "等待翻译", -1
	t.resume = true
	t.Estimate = nil
	if startPage > 0 {
		t.StartPage = startPage
	}
}

// Remove deletes a finished task's record.
func (q *Queue) Remove(id string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, t := range q.tasks {
		if t.ID == id {
			if t.Status.active() {
				return errors.New("请先取消正在处理的任务")
			}
			q.tasks = append(q.tasks[:i], q.tasks[i+1:]...)
			q.persistLocked()
			return nil
		}
	}
	return nil
}

// ClearFinished deletes the records of every finished task.
func (q *Queue) ClearFinished() {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := q.tasks[:0]
	for _, t := range q.tasks {
		if t.Status.active() {
			out = append(out, t)
		}
	}
	q.tasks = out
	q.persistLocked()
}

func (q *Queue) claim() (*Task, context.Context, context.CancelFunc) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, t := range q.tasks {
		if t.Status == StatusQueued {
			ctx, cancel := context.WithCancel(context.Background())
			q.cancel[t.ID] = cancel
			t.Status, t.Message, t.Percent = StatusPreparing, "准备翻译", -1
			return t, ctx, cancel
		}
	}
	return nil, nil, nil
}

func (q *Queue) worker() {
	for {
		t, ctx, cancel := q.claim()
		if t == nil {
			<-q.wake
			continue
		}
		q.changed(t, true)

		err := q.execute(ctx, t)

		q.mu.Lock()
		delete(q.cancel, t.ID)
		switch {
		case err == nil:
		case ctx.Err() != nil || errors.Is(err, context.Canceled):
			t.Status, t.Message = StatusCancelled, "已取消"
		default:
			t.Status, t.Message = StatusFailed, err.Error()
		}
		if t.Status != StatusCompleted && t.Status != StatusReview {
			t.Percent = -1
		}
		q.mu.Unlock()
		cancel()
		q.changed(t, true)
	}
}

// Estimate predicts the tokens and cost of translating a paper with the
// current settings and the price of the model: all of it, or with resume
// only what its saved translation into the target language lacks, as Run
// would; appendix forces including the appendix (also inherited from any
// existing translation of the target language). Without paragraphs of the
// current version it is zero.
func (q *Queue) Estimate(paperID string, resume, appendix bool) (engine.Estimate, error) {
	p, err := q.lib.Get(paperID)
	if err != nil {
		return engine.Estimate{}, err
	}
	dir := q.lib.Dir(paperID)
	layout := engine.LoadLayout(dir)
	if !layout.Current() {
		return engine.Estimate{}, nil
	}
	s := q.settings.Get().Translation
	prev := engine.LoadResult(dir, s.TargetLanguage)
	var res *engine.Result
	if resume {
		hash := layout.Hash()
		if incompatibleResult(prev, hash) {
			return engine.Estimate{}, nil
		}
		res = resumable(prev, hash)
	}
	effectiveAppendix := s.Appendix || appendix || (prev != nil && prev.Appendix)
	es := engineSettings(s, p, s.SourceLanguage, s.TargetLanguage, 0, effectiveAppendix, nil)
	return engine.EstimateLayout(layout, es, q.settings.Price(s.ProviderID, s.Model), res), nil
}

// resumable is res if a run goes on from it, a translation of the layout
// of hash, else nil.
func resumable(res *engine.Result, hash string) *engine.Result {
	if res == nil || res.LayoutHash != hash {
		return nil
	}
	return res
}

// incompatibleResult reports whether prev holds translated paragraphs made
// from a different layout than hash, so resuming must not silently discard it.
func incompatibleResult(prev *engine.Result, hash string) bool {
	return prev != nil && len(prev.Items) > 0 && prev.LayoutHash != hash
}

// engineSettings are the engine's settings for translating paper p from
// source into target with s, from page start on.
func engineSettings(s store.TranslationSettings, p library.Paper, source, target string, start int, appendix bool, extra map[string]any) engine.Settings {
	return engine.Settings{
		Model: s.Model, SourceLanguage: source, TargetLanguage: target,
		BatchChars: s.BatchChars, Concurrency: s.Concurrency, References: s.References, Appendix: appendix,
		Extra: extra, CustomPrompt: s.CustomPrompt, Title: p.Title, Abstract: p.Abstract,
		StartPage: start,
	}
}

func (q *Queue) execute(ctx context.Context, t *Task) error {
	p, err := q.lib.Get(t.PaperID)
	if err != nil {
		return err
	}
	return q.translate(ctx, t, p)
}

// keyHintAfter is how long reading the API key may take before the task
// says it waits on the system.
var keyHintAfter = time.Second

// endpoint reads a provider's endpoint for a task, giving up when ctx is
// done. Reading the API key from the Keychain waits while macOS asks the
// user to allow it, which it does after every rebuild of the app; the task
// must still be cancellable then.
func (q *Queue) endpoint(ctx context.Context, t *Task, providerID string) (llm.Endpoint, store.Provider, error) {
	type result struct {
		ep   llm.Endpoint
		prov store.Provider
		err  error
	}
	done := make(chan result, 1)
	go func() {
		ep, prov, err := q.settings.Endpoint(providerID)
		done <- result{ep, prov, err}
	}()
	hint := time.NewTimer(keyHintAfter)
	defer hint.Stop()
	for {
		select {
		case r := <-done:
			return r.ep, r.prov, r.err
		case <-ctx.Done():
			return llm.Endpoint{}, store.Provider{}, ctx.Err()
		case <-hint.C:
			q.mu.Lock()
			t.Message = "正在读取 API Key，如系统弹窗询问钥匙串权限，请点“允许”"
			q.mu.Unlock()
			q.changed(t, false)
		}
	}
}

// translate translates a paper's paragraphs.
// The paper shows the translation from the start, filling in as segments
// arrive; what was translated stays when the task fails or is cancelled.
func (q *Queue) translate(ctx context.Context, t *Task, p library.Paper) error {
	layout := engine.LoadLayout(q.lib.Dir(t.PaperID))
	if layout == nil {
		return errors.New("没有段落数据，请在阅读器中重新打开这篇论文后再翻译")
	}
	q.mu.Lock()
	resume := t.resume
	t.resume = false
	start := t.StartPage
	taskAppendix := t.Appendix
	q.mu.Unlock()

	hash := layout.Hash()
	prev := engine.LoadResult(q.lib.Dir(t.PaperID), t.Target)
	if resume && incompatibleResult(prev, hash) {
		return errors.New("译文基于旧版段落识别，请使用“重新翻译”")
	}

	s := q.settings.Get().Translation
	ep, prov, err := q.endpoint(ctx, t, s.ProviderID)
	if err != nil {
		return err
	}
	if s.Model == "" {
		return errors.New("尚未设置翻译模型")
	}
	model := prov.Name + " · " + s.Model
	q.mu.Lock()
	t.Model = model
	q.mu.Unlock()

	var res *engine.Result
	var keptModel string
	var keptCount int
	if resume {
		res = resumable(prev, hash)
		if res != nil {
			keptModel = res.Model
			keptCount = len(res.Items)
			res.Model = model
		}
	}
	if res == nil {
		res = &engine.Result{Language: t.Target, Model: model, LayoutHash: hash, Items: map[int]string{}}
	}
	appendix := s.Appendix || taskAppendix || (prev != nil && prev.Appendix)
	res.Appendix = appendix
	res.Complete = false
	// The price when the translation starts prices all of it.
	price := q.settings.Price(s.ProviderID, s.Model)
	usage := func(u llm.Totals) *llm.Totals {
		if u.Requests == 0 {
			return nil
		}
		u = u.Priced(price)
		return &u
	}
	var extra map[string]any
	if ep.Format == llm.FormatOpenAI {
		extra = llm.ThinkingExtra(llm.ResolveThinking(s.ThinkingMode, ep.BaseURL, s.Model))
	}
	settings := engineSettings(s, p, t.Source, t.Target, start, appendix, extra)
	// What this run is expected to take, before it sends anything: what is
	// left of res, priced as its usage is.
	est := engine.EstimateLayout(layout, settings, price, res)
	before := res.Usage
	q.mu.Lock()
	if appendix {
		t.Appendix = true
	}
	t.Usage = usage(res.Usage)
	t.Estimate = nil
	if est.Batches > 0 {
		t.Estimate = &est
	}
	q.mu.Unlock()
	save := func() {
		_ = q.lib.Files(t.PaperID, func(dir string) error { return engine.SaveResult(dir, res) })
		_ = q.lib.SaveText(t.PaperID, "translated-"+t.Target, engine.PageTexts(layout, res))
	}
	save()
	// PDFs made of an earlier translation no longer match; the page makes
	// new ones once this one is done.
	if old, err := q.lib.Get(t.PaperID); err == nil {
		if prev := old.TranslationFor(t.Target); prev != nil {
			_ = q.lib.Files(t.PaperID, func(dir string) error {
				for _, f := range []string{prev.File, prev.Bilingual} {
					if f != "" && f != old.File {
						_ = os.Remove(filepath.Join(dir, filepath.Base(f)))
					}
				}
				return nil
			})
		}
	}
	tr := library.Translation{Language: t.Target, Partial: true,
		Message: "翻译中", Model: model, CreatedAt: time.Now(), Usage: usage(res.Usage)}
	paper, err := q.lib.SetTranslation(t.PaperID, tr)
	if err != nil {
		return err
	}
	if q.OnPaper != nil {
		q.OnPaper(paper)
	}

	// What went wrong with requests goes to the paper's translation log,
	// in the app's data folder rather than the library.
	logPath := LogFile(q.logs, t.PaperID)
	_ = os.MkdirAll(q.logs, 0o700)
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if !resume {
		flags |= os.O_TRUNC
	}
	logFile, _ := os.OpenFile(logPath, flags, 0o600)
	var logMu sync.Mutex
	logf := func(format string, args ...any) {
		if logFile == nil {
			return
		}
		logMu.Lock()
		defer logMu.Unlock()
		fmt.Fprintf(logFile, "%s %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
	}
	defer func() {
		if logFile != nil {
			logFile.Close()
		}
	}()
	logf("开始翻译：%s，%s → %s，每批 %d 字符，%d 个请求并行", model, t.Source, t.Target, s.BatchChars, s.Concurrency)
	if keptCount > 0 && keptModel != "" && keptModel != model {
		logf("沿用 %s 的 %d 段译文，用 %s 补译", keptModel, keptCount, model)
	}
	if start > 1 {
		logf("从第 %d 页开始，译到末尾后再回到开头", start)
	}
	if est.Batches > 0 {
		logf("预计：%s", est)
	}

	var last engine.Progress
	// Progress goes out at most every progressEvery; the first, which
	// makes the task running, at once. It stops when the run ends, before
	// the task's last state is set and sent, so no progress comes after.
	progress := newThrottle(progressEvery, func() { q.changed(t, false) })
	tl := &engine.Translator{
		Logf:     logf,
		Endpoint: ep,
		Settings: settings,
		OnSegments: func(segs []engine.Segment) {
			if q.OnSegments != nil {
				q.OnSegments(t.PaperID, t.Target, segs)
			}
		},
		OnProgress: func(pr engine.Progress) {
			q.mu.Lock()
			last = pr
			started := t.Status != StatusRunning
			t.Status = StatusRunning
			t.Message = fmt.Sprintf("正在翻译 %d / %d 段 · 已发出 %d 个请求", pr.Done, pr.Total, pr.Requests)
			t.Percent = 100 * pr.DoneChars / max(pr.TotalChars, 1)
			t.Usage = usage(pr.Usage)
			q.mu.Unlock()
			if started {
				progress.Now()
			} else {
				progress.Do()
			}
		},
		OnBatch: save,
	}
	runErr := tl.Run(ctx, layout, res)
	progress.Stop()
	res.Complete = runErr == nil
	save()

	q.mu.Lock()
	pr := last
	q.mu.Unlock()
	tr.Partial = runErr != nil
	tr.Review = len(res.Failed) > 0
	tr.Usage = usage(res.Usage)
	if tr.Usage != nil {
		logf("用量：%s", tr.Usage)
	}
	// This run against what was predicted for it, to calibrate the
	// estimate (engine.EstimateLayout).
	if run := res.Usage.Since(before); est.Batches > 0 && run.Requests > 0 {
		if run.Unreported >= run.Requests {
			logf("本次用量与预计对比：服务未返回 token 用量，无法对比")
		} else {
			logf("本次用量与预计对比：%s", engine.CompareEstimate(est, run.Priced(price)))
		}
	}
	switch {
	case runErr != nil:
		tr.Message = fmt.Sprintf("已翻译 %d / %d 段", len(res.Items), pr.Total)
	case tr.Review:
		tr.Message = fmt.Sprintf("%d 段未能翻译，已保留原文", len(res.Failed))
		if p := tl.Problem(); p != "" {
			tr.Message += "（主要原因：" + p + "）"
		}
	default:
		tr.Message = fmt.Sprintf("已完成 %d 段，共 %d 个请求", pr.Total, pr.Requests)
	}
	if paper, err := q.lib.SetTranslation(t.PaperID, tr); err != nil {
		return err
	} else if q.OnPaper != nil {
		q.OnPaper(paper)
	}
	if runErr != nil {
		return runErr
	}
	q.mu.Lock()
	t.Status, t.Message, t.Percent = StatusCompleted, tr.Message, 100
	t.Usage = tr.Usage
	if tr.Review {
		t.Status = StatusReview
	}
	q.mu.Unlock()
	return nil
}
