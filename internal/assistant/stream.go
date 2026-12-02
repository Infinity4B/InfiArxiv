package assistant

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"infiarxiv/internal/llm"
)

// maxAnswerTokens caps the output budget a retry may raise an answer to,
// the most the settings allow.
const maxAnswerTokens = 64000

// cutRE matches the error events of gateways that end an answer spent on
// reasoning with an error instead of finish_reason "length", such as
// "an empty reply … cut at its length, the whole output spent on reasoning".
var cutRE = regexp.MustCompile(`(?i)length|max_(completion_)?tokens|reasoning|thinking`)

// stream sends req with the request fields of thinkingMode and returns the
// answer and the usage of every request it took. A service that rejects
// those fields is asked again without them; an answer whose budget went
// entirely to reasoning is asked again, once, with twice the budget. The
// model's reasoning, where it streams it, goes to onReasoning, if set; an
// answer asked again streams its reasoning again after the first's.
func stream(ctx context.Context, ep llm.Endpoint, req llm.Request, thinkingMode string, onDelta func(string) error, onReasoning func(string)) (string, llm.Totals, error) {
	if req.MaxTokens <= 0 {
		req.MaxTokens = 4096
	}
	if ep.Format == llm.FormatOpenAI {
		req.Extra = llm.ThinkingExtra(llm.ResolveThinking(thinkingMode, ep.BaseURL, req.Model))
	}
	req.OnReasoning = onReasoning
	// Reasoning-heavy answers may be silent for a while, but a stream that
	// stops making any progress must eventually release the conversation.
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	alive := make(chan struct{}, 1)
	req.OnActivity = func() {
		select {
		case alive <- struct{}{}:
		default:
		}
	}
	go func() {
		timer := time.NewTimer(2 * time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-streamCtx.Done():
				return
			case <-alive:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(2 * time.Minute)
			case <-timer.C:
				cancel()
				return
			}
		}
	}()
	var tot llm.Totals
	first := req.MaxTokens
	for {
		answer, usage, err := ep.Stream(streamCtx, req, onDelta)
		// A request the service refused costs nothing; one it began
		// answering does.
		if err == nil || usage.InputTokens > 0 || usage.OutputTokens > 0 {
			tot.Add(usage)
		}
		grown := req.MaxTokens > first
		switch {
		case ctx.Err() != nil:
		case llm.RejectsExtra(err, req.Extra):
			req.Extra = nil
			continue
		case spentOnReasoning(answer, usage, err):
			if !grown && req.MaxTokens < maxAnswerTokens {
				req.MaxTokens = min(req.MaxTokens*2, maxAnswerTokens)
				continue
			}
			return answer, tot, reasoningError(req.MaxTokens)
		case grown && status(err) == 400:
			// The doubled budget may be above what the model allows; the
			// first failure is still the one to fix.
			return answer, tot, reasoningError(first)
		}
		return answer, tot, err
	}
}

// spentOnReasoning reports whether an answer stopped at its budget before
// any text: the model spent all of it reasoning.
func spentOnReasoning(answer string, usage llm.Usage, err error) bool {
	if strings.TrimSpace(answer) != "" {
		return false
	}
	if err == nil {
		return usage.Truncated
	}
	var apiErr *llm.APIError
	return errors.As(err, &apiErr) && apiErr.Status == 200 && (usage.Truncated || cutRE.MatchString(apiErr.Body))
}

func status(err error) int {
	var apiErr *llm.APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}

func reasoningError(budget int) error {
	return fmt.Errorf("模型的思考过程用完了回答额度（%d tokens），没有写出回答。请在 设置 → 提问 中调大回答最大 tokens，或把思考模式改为关闭思考", budget)
}
