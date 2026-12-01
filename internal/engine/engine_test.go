package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"infiarxiv/internal/llm"
)

func TestSegmentParsingDoesNotSwallowNextSegment(t *testing.T) {
	text := `<SEG foo="x" id='1'>a<seg id="2">b</seg>`
	m := segRE.FindStringSubmatchIndex(text)
	if len(m) == 0 {
		t.Fatal("segment not found")
	}
	body := text[m[2]:m[3]]
	nested := strings.Index(strings.ToLower(body), "<seg")
	if nested < 0 {
		t.Fatal("nested segment not detected")
	}
	advance := m[2] + nested
	next := text[advance:]
	m = segRE.FindStringSubmatchIndex(next)
	if len(m) == 0 || segIDRE.FindStringSubmatch(next[m[0]:m[1]])[1] != "2" {
		t.Fatalf("next segment was not recovered from %q", next)
	}
}

func TestAdaptUsesRequestSnapshot(t *testing.T) {
	tr := &Translator{budget: 16384, extra: map[string]any{"thinking": map[string]any{"type": "disabled"}}}
	err := &llm.APIError{Status: 422, Body: `{"error":"unsupported thinking"}`}
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if !tr.adapt(err, 16384, map[string]any{"thinking": true}) {
				t.Error("adapt rejected snapshot")
			}
		}()
	}
	wg.Wait()
	if tr.extra != nil {
		t.Fatal("extra fields were not removed")
	}
}

func testLayout(n int) *Layout {
	l := &Layout{Version: LayoutVersion, Pages: []Page{{W: 612, H: 792}}}
	for i := range n {
		kind := "text"
		if i%10 == 0 {
			kind = "heading"
		}
		l.Blocks = append(l.Blocks, Block{ID: i, Page: 1, Kind: kind,
			Text: fmt.Sprintf("Paragraph %d says something about attention and transformers.", i)})
	}
	return l
}

var segIn = regexp.MustCompile(`(?s)<seg id="(\d+)"[^>]*>(.*?)</seg>`)

// mockModel answers OpenAI-format requests, translating each segment as
// "译" + its text, in small stream chunks that split tags. drop returns
// the IDs to leave out of an answer.
func mockModel(t *testing.T, drop func(req int, ids []string) map[string]bool, requests *atomic.Int32, bodies *[]string, mu *sync.Mutex) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct{ Role, Content string } `json:"messages"`
			Thinking any                              `json:"thinking"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		n := int(requests.Add(1))
		user := req.Messages[len(req.Messages)-1].Content
		if bodies != nil {
			mu.Lock()
			*bodies = append(*bodies, user)
			mu.Unlock()
		}
		var ids []string
		for _, m := range segIn.FindAllStringSubmatch(user, -1) {
			ids = append(ids, m[1])
		}
		skip := map[string]bool{}
		if drop != nil {
			skip = drop(n, ids)
		}
		var out strings.Builder
		for _, m := range segIn.FindAllStringSubmatch(user, -1) {
			if !skip[m[1]] {
				fmt.Fprintf(&out, "<seg id=\"%s\">译%s</seg>\n", m[1], m[2])
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		text := []rune(out.String())
		for i := 0; i < len(text); i += 7 {
			chunk := string(text[i:min(i+7, len(text))])
			d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": chunk}}}})
			fmt.Fprintf(w, "data: %s\n\n", d)
		}
		fmt.Fprintf(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":%d,\"completion_tokens\":%d}}\n\n", 100, len(text))
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
}

func TestPlanKeepsOrderAndSize(t *testing.T) {
	l := testLayout(50)
	var todo []int
	for i := range 50 {
		todo = append(todo, i)
	}
	batches := plan(l.Blocks, todo, 300)
	next := 0
	for _, b := range batches {
		for _, id := range b.ids {
			if id != next {
				t.Fatalf("order: got %d, want %d", id, next)
			}
			next++
		}
		if len(b.ids) > 1 && b.chars > 300 {
			t.Fatalf("batch of %d chars exceeds 300", b.chars)
		}
	}
	if next != 50 {
		t.Fatalf("planned %d blocks, want 50", next)
	}
}

// Labels like "Q4:" are kept as written, so that batches agree on them.
func TestSystemPromptKeepsParagraphLabels(t *testing.T) {
	p := systemPrompt(Settings{TargetLanguage: "zh-CN"})
	if !strings.Contains(p, `"Q1:", "A1:"`) || !strings.Contains(p, "exactly as written") {
		t.Fatalf("system prompt does not ask to keep paragraph labels:\n%s", p)
	}
}

func TestRunBatchesAndStreams(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()
	l := testLayout(60) // about 3,700 characters
	res := &Result{Items: map[int]string{}}
	var streamed atomic.Int32
	tr := &Translator{
		Endpoint:   llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings:   Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 1500, Concurrency: 2},
		OnSegments: func(s []Segment) { streamed.Add(int32(len(s))) },
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 60 || len(res.Failed) != 0 {
		t.Fatalf("translated %d, failed %d", len(res.Items), len(res.Failed))
	}
	if got := requests.Load(); got < 3 || got > 5 {
		t.Fatalf("%d requests for 3.7k characters at 1.5k per request", got)
	}
	if streamed.Load() != 60 {
		t.Fatalf("streamed %d segments", streamed.Load())
	}
	if u := res.Usage; u.Requests != int(requests.Load()) || u.InputTokens != 100*u.Requests || u.OutputTokens == 0 || u.Unreported != 0 {
		t.Fatalf("usage = %+v after %d requests", u, requests.Load())
	}
	if res.Items[7] != "译"+l.Blocks[7].Text {
		t.Fatalf("item 7 = %q", res.Items[7])
	}
	if all := strings.Join(bodies, ""); !strings.Contains(all, `<seg id="0" kind="heading">`) || !strings.Contains(all, `<seg id="1">`) {
		t.Fatal("headings are not marked")
	}
}

func TestRunRetriesMissingSegments(t *testing.T) {
	var requests atomic.Int32
	// The first answer leaves out two segments; later ones are complete.
	srv := mockModel(t, func(n int, ids []string) map[string]bool {
		if n == 1 {
			return map[string]bool{"3": true, "5": true}
		}
		return nil
	}, &requests, nil, nil)
	defer srv.Close()
	l := testLayout(10)
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 10000, Concurrency: 1},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 10 || len(res.Failed) != 0 {
		t.Fatalf("translated %d, failed %v", len(res.Items), res.Failed)
	}
	if requests.Load() != 3 {
		t.Fatalf("%d requests, want 1 + 2 single retries", requests.Load())
	}
}

func TestRunGivesUpOnFailedSegments(t *testing.T) {
	var requests atomic.Int32
	srv := mockModel(t, func(int, []string) map[string]bool { return map[string]bool{"2": true} }, &requests, nil, nil)
	defer srv.Close()
	l := testLayout(4)
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", Concurrency: 2},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 3 || len(res.Failed) != 1 || res.Failed[0] != 2 {
		t.Fatalf("items %d, failed %v", len(res.Items), res.Failed)
	}
}

func TestRunStopsOnAuthError(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(401)
		fmt.Fprint(w, `{"error":{"message":"invalid api key"}}`)
	}))
	defer srv.Close()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 200, Concurrency: 2},
	}
	err := tr.Run(context.Background(), testLayout(40), res)
	if err == nil || !strings.Contains(err.Error(), "invalid api key") {
		t.Fatalf("err = %v", err)
	}
	if requests.Load() > 3 {
		t.Fatalf("%d requests after a 401", requests.Load())
	}
}

func TestRunSkipsReferencesAndResumes(t *testing.T) {
	var requests atomic.Int32
	srv := mockModel(t, nil, &requests, nil, nil)
	defer srv.Close()
	l := testLayout(6)
	l.Blocks[5].Kind = "reference"
	res := &Result{Items: map[int]string{0: "已有"}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if res.Items[0] != "已有" || len(res.Items) != 5 {
		t.Fatalf("items = %v", res.Items)
	}
	if _, ok := res.Items[5]; ok {
		t.Fatal("translated a reference")
	}
}

func TestTranslatableAppendix(t *testing.T) {
	body := Block{ID: 0, Kind: "text", Text: "Main body text."}
	ref := Block{ID: 1, Kind: "reference", Text: "[1] Vaswani et al."}
	appText := Block{ID: 2, Kind: "text", Text: "Proof of Lemma 1.", Appendix: true}
	appHeading := Block{ID: 3, Kind: "heading", Text: "Appendix A", Appendix: true}
	appCell := Block{ID: 4, Kind: "cell", Text: "Baseline", Appendix: true}
	appNum := Block{ID: 5, Kind: "text", Text: "12345", Appendix: true}

	if !Translatable(body, false, false) {
		t.Error("body block should be translatable")
	}
	if Translatable(ref, false, true) || !Translatable(ref, true, false) {
		t.Error("reference should follow references flag, not appendix flag")
	}
	for _, b := range []Block{appText, appHeading, appCell} {
		if Translatable(b, false, false) || Translatable(b, true, false) {
			t.Errorf("appendix %s should be skipped when appendix=false", b.Kind)
		}
		if !Translatable(b, false, true) {
			t.Errorf("appendix %s should be translatable when appendix=true", b.Kind)
		}
	}
	if Translatable(appNum, true, true) {
		t.Error("numeric-only appendix block should not be translatable")
	}
}

func TestRunSkipsAppendixAndResumesLater(t *testing.T) {
	var requests atomic.Int32
	var bodies []string
	var mu sync.Mutex
	srv := mockModel(t, nil, &requests, &bodies, &mu)
	defer srv.Close()

	l := testLayout(6)
	l.Blocks[3].Kind = "reference"
	l.Blocks[4].Kind = "heading"
	l.Blocks[4].Appendix = true
	l.Blocks[5].Kind = "text"
	l.Blocks[5].Appendix = true

	res := &Result{Items: map[int]string{}}
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", References: false, Appendix: false},
	}
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 3 {
		t.Fatalf("first run items = %v, want 3 body blocks", res.Items)
	}
	for _, id := range []int{3, 4, 5} {
		if _, ok := res.Items[id]; ok {
			t.Fatalf("translated skipped block %d", id)
		}
	}

	// Turn on Appendix later: only the missing appendix blocks (4, 5) are sent,
	// existing body translations are kept untouched.
	res.Items[0] = "保留的已有译文"
	bodies = nil
	tr.Settings.Appendix = true
	if err := tr.Run(context.Background(), l, res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 5 || res.Items[0] != "保留的已有译文" {
		t.Fatalf("second run items = %v", res.Items)
	}
	if _, ok := res.Items[3]; ok {
		t.Fatal("translated reference when references=false")
	}
	if _, ok := res.Items[4]; !ok {
		t.Fatal("missing appendix heading after enabling appendix")
	}
	if _, ok := res.Items[5]; !ok {
		t.Fatal("missing appendix text after enabling appendix")
	}
	sent := strings.Join(bodies, "\n")
	for _, id := range []string{`id="0"`, `id="1"`, `id="2"`, `id="3"`} {
		if strings.Contains(sent, id) {
			t.Errorf("second run re-sent already-translated or skipped block %s", id)
		}
	}
	for _, id := range []string{`id="4"`, `id="5"`} {
		if !strings.Contains(sent, id) {
			t.Errorf("second run did not send appendix block %s", id)
		}
	}
}

func TestResultAppendixBackwardCompatible(t *testing.T) {
	dir := t.TempDir()
	// An older translation file without the "appendix" field must load as false.
	oldJSON := `{"language":"zh-Hans","model":"m","layoutHash":"abc","items":{"0":"译0"},"complete":true}`
	if err := os.WriteFile(filepath.Join(dir, ResultFile("zh-Hans")), []byte(oldJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded := LoadResult(dir, "zh-Hans")
	if loaded == nil {
		t.Fatal("LoadResult returned nil")
	}
	if loaded.Appendix {
		t.Error("old result without appendix field loaded as Appendix=true, want false")
	}

	// Saving with Appendix=true persists and reloads as true.
	loaded.Appendix = true
	if err := SaveResult(dir, loaded); err != nil {
		t.Fatal(err)
	}
	reloaded := LoadResult(dir, "zh-Hans")
	if reloaded == nil || !reloaded.Appendix {
		t.Fatalf("reloaded = %+v, want Appendix=true", reloaded)
	}
}

func TestThinkingExtraReachesBody(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()
	e := llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL}
	_, _ = e.Complete(context.Background(), llm.Request{Model: "m", Messages: []llm.Message{{Role: "user", Content: "x"}},
		Extra: map[string]any{"enable_thinking": false, "model": "override"}})
	if got["enable_thinking"] != false || got["model"] != "m" {
		t.Fatalf("body = %v", got)
	}
}

func init() {
	retryWait = 10 * time.Millisecond
	rescuePause = 10 * time.Millisecond
}

// replyAll answers every segment of an OpenAI-format request as "译" + text.
func replyAll(w http.ResponseWriter, user string) {
	w.Header().Set("Content-Type", "text/event-stream")
	var out strings.Builder
	for _, m := range segIn.FindAllStringSubmatch(user, -1) {
		fmt.Fprintf(&out, "<seg id=\"%s\">译%s</seg>\n", m[1], m[2])
	}
	d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": out.String()}}}})
	fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", d)
}

type mockReq struct {
	MaxTokens int                              `json:"max_tokens"`
	Thinking  any                              `json:"thinking"`
	Messages  []struct{ Role, Content string } `json:"messages"`
}

func decode(r *http.Request) (mockReq, string) {
	var req mockReq
	_ = json.NewDecoder(r.Body).Decode(&req)
	return req, req.Messages[len(req.Messages)-1].Content
}

// A reasoning model that spends a small budget on thinking and answers
// nothing, as deepseek-v4.1-flash did behind a gateway.
func TestRunRaisesBudgetWhenReasoningUsesItUp(t *testing.T) {
	var budgets []int
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, user := decode(r)
		mu.Lock()
		budgets = append(budgets, req.MaxTokens)
		mu.Unlock()
		if req.MaxTokens < 30000 {
			w.Header().Set("Content-Type", "text/event-stream")
			d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"reasoning_content": strings.Repeat("思考", 500)}}}})
			fmt.Fprintf(w, "data: %s\n\n", d)
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"length"}]}`+"\n\ndata: [DONE]\n\n")
			return
		}
		replyAll(w, user)
	}))
	defer srv.Close()
	res := &Result{Items: map[int]string{}}
	var logs []string
	tr := &Translator{
		Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", Concurrency: 1},
		Logf:     func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) },
	}
	if err := tr.Run(context.Background(), testLayout(12), res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 12 || len(res.Failed) != 0 {
		t.Fatalf("translated %d, failed %v; budgets %v", len(res.Items), res.Failed, budgets)
	}
	if budgets[0] != startBudget || budgets[len(budgets)-1] < 30000 {
		t.Fatalf("budgets %v", budgets)
	}
	if !strings.Contains(strings.Join(logs, "\n"), "思考") {
		t.Fatalf("logs do not say why: %v", logs)
	}
}

func TestRunLowersBudgetTheServiceRefuses(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, user := decode(r)
		if req.MaxTokens > 8192 {
			w.WriteHeader(400)
			fmt.Fprint(w, `{"error":{"message":"Invalid max_tokens value, the valid range of max_tokens is [1, 8192]"}}`)
			return
		}
		replyAll(w, user)
	}))
	defer srv.Close()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL}, Settings: Settings{Model: "m", TargetLanguage: "zh-Hans"}}
	if err := tr.Run(context.Background(), testLayout(8), res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 8 {
		t.Fatalf("translated %d", len(res.Items))
	}
}

func TestRunDropsFieldsTheServiceRejects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, user := decode(r)
		if req.Thinking != nil {
			w.WriteHeader(400)
			fmt.Fprint(w, `{"error":{"message":"Unrecognized request argument supplied: thinking"}}`)
			return
		}
		replyAll(w, user)
	}))
	defer srv.Close()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", Extra: map[string]any{"thinking": map[string]any{"type": "disabled"}}}}
	if err := tr.Run(context.Background(), testLayout(8), res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 8 {
		t.Fatalf("translated %d", len(res.Items))
	}
}

// A service overloaded for a while: the requests fail until the last,
// gentler pass.
func TestRunRescuesAfterAnOutage(t *testing.T) {
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, user := decode(r)
		if n.Add(1) <= 12 {
			w.WriteHeader(503)
			fmt.Fprint(w, `{"error":{"message":"overloaded"}}`)
			return
		}
		replyAll(w, user)
	}))
	defer srv.Close()
	res := &Result{Items: map[int]string{}}
	tr := &Translator{Endpoint: llm.Endpoint{Format: llm.FormatOpenAI, BaseURL: srv.URL},
		Settings: Settings{Model: "m", TargetLanguage: "zh-Hans", BatchChars: 300, Concurrency: 3}}
	if err := tr.Run(context.Background(), testLayout(20), res); err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 20 || len(res.Failed) != 0 {
		t.Fatalf("translated %d, failed %v", len(res.Items), res.Failed)
	}
	if p := tr.Problem(); !strings.Contains(p, "503") {
		t.Fatalf("problem = %q", p)
	}
}
