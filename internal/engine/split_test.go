package engine

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestJoinParts(t *testing.T) {
	for _, c := range []struct {
		parts []string
		want  string
	}{
		{[]string{"We can draw sim-", "ilar conclusions."}, "We can draw similar conclusions."},
		{[]string{"Also, the full", "KV cache with fewer shots"}, "Also, the full KV cache with fewer shots"},
		{[]string{"up to four mil-", "lion tokens"}, "up to four million tokens"},
		{[]string{"a well-known pre-", "Trained model"}, "a well-known pre- Trained model"},
		{[]string{"我们提出了一种", "新方法。"}, "我们提出了一种新方法。"},
		{[]string{"one ", " two", "three"}, "one two three"},
	} {
		if got := joinParts(c.parts); got != c.want {
			t.Errorf("joinParts(%q) = %q, want %q", c.parts, got, c.want)
		}
	}
}

// balanced reports whether s has whole $…$ spans only.
func balanced(s string) bool {
	n := 0
	for i, c := range s {
		if c == '$' && (i == 0 || s[i-1] != '\\') {
			n++
		}
	}
	return n%2 == 0
}

func TestSplitTranslation(t *testing.T) {
	for _, c := range []struct {
		name    string
		text    string
		weights []int
		want    []string // nil: only check the invariants
	}{
		{
			name:    "at a sentence end near the point",
			text:    "此外，我们将完整的KV缓存作为基线。使用较少示例的提示与5-shot任务的序列长度相近。",
			weights: []int{40, 60},
			want:    []string{"此外，我们将完整的KV缓存作为基线。", "使用较少示例的提示与5-shot任务的序列长度相近。"},
		},
		{
			name:    "at a comma when no sentence ends near",
			text:    "我们在不同模型规模、模型类型和下游任务上得出了相似的结论，与稀疏Transformer等其他基线相比，H2O始终更好",
			weights: []int{50, 50},
			want:    []string{"我们在不同模型规模、模型类型和下游任务上得出了相似的结论，", "与稀疏Transformer等其他基线相比，H2O始终更好"},
		},
		{
			name:    "never inside math",
			text:    "复杂度为$O(n^2 \\cdot d) + O(n \\cdot d^2)$的注意力层",
			weights: []int{1, 1},
		},
		{
			name:    "at a space, not inside a word",
			text:    "Nous évaluons les modèles avec un budget de cache allant de quatre à cent pour cent",
			weights: []int{1, 1},
		},
		{
			name:    "not inside brackets",
			text:    "注意力机制已成为序列建模的重要组成部分（Bahdanau 等，2014；Vaswani 等，2017），它允许建模依赖关系",
			weights: []int{1, 1},
		},
		{
			name:    "three parts, none empty",
			text:    "甲乙丙",
			weights: []int{100, 1, 100},
			want:    []string{"甲", "乙", "丙"},
		},
		{
			name:    "proportions",
			text:    strings.Repeat("这是一个句子。", 20),
			weights: []int{1, 3},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			parts := splitTranslation(c.text, c.weights)
			if len(parts) != len(c.weights) {
				t.Fatalf("%d parts, want %d", len(parts), len(c.weights))
			}
			if strings.ReplaceAll(strings.Join(parts, ""), " ", "") != strings.ReplaceAll(c.text, " ", "") {
				t.Fatalf("parts %q do not add up to the text", parts)
			}
			for _, p := range parts {
				if p == "" {
					t.Fatalf("empty part in %q", parts)
				}
				if !balanced(p) {
					t.Fatalf("cut inside math: %q", parts)
				}
			}
			if c.want != nil && strings.Join(parts, "|") != strings.Join(c.want, "|") {
				t.Fatalf("got %q, want %q", parts, c.want)
			}
			switch c.name {
			case "at a space, not inside a word":
				for _, p := range parts[:len(parts)-1] {
					if !strings.Contains(c.text, p+" ") {
						t.Fatalf("cut inside a word: %q", parts)
					}
				}
			case "not inside brackets":
				for _, p := range parts {
					if strings.Count(p, "（") != strings.Count(p, "）") {
						t.Fatalf("cut inside brackets: %q", parts)
					}
				}
			case "proportions":
				n := utf8.RuneCountInString(c.text)
				if got := utf8.RuneCountInString(parts[0]); got < n/4-7 || got > n/4+7 {
					t.Fatalf("first part has %d of %d runes, want about a quarter", got, n)
				}
				if !strings.HasSuffix(parts[0], "。") {
					t.Fatalf("first part does not end a sentence: %q", parts[0])
				}
			}
		})
	}
}

func TestSplitTranslationMathAtThePoint(t *testing.T) {
	// The proportional point falls inside the formula in every placement.
	for pad := range 12 {
		text := strings.Repeat("字", pad) + "其中$\\sum_{i=1}^{n} \\alpha_i x_i \\le \\beta$成立，" + strings.Repeat("文", 12-pad)
		for _, p := range splitTranslation(text, []int{1, 1}) {
			if !balanced(p) {
				t.Fatalf("pad %d: cut inside math: %q", pad, p)
			}
		}
	}
}
