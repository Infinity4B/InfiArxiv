package assistant

import (
	"fmt"
	"os"
	"path/filepath"

	"infiarxiv/internal/library"
	"strings"
	"testing"
)

// Ordinary PDF text wraps lines at roughly the column width. Pick a passage
// after the first page and leave the preceding chapter heading off screen.
func contextFixture(n int) (Material, Selection) {
	m := Material{Original: make([]string, n)}
	for i := range m.Original {
		var p strings.Builder
		if i%4 == 0 {
			fmt.Fprintf(&p, "%d Experiments\n", 1+i/4)
		}
		for j := 0; j < 40; j++ {
			fmt.Fprintf(&p, "we compare the results for the held-out sample %d in setting %d\n", j, i)
		}
		m.Original[i] = p.String()
	}
	page := n - 1
	return m, Selection{Page: page, Text: fmt.Sprintf("held-out sample 24 in setting %d", page-1), View: "original", Before: "we compare the results for", After: "in setting"}
}

func TestSectionBoundaryAndFallback(t *testing.T) {
	pages := []string{"Introduction\ntext", "1 Methods\n\t\n2 3\nother", "\n  正文  \n2 Results\nnext\n3 Discussion"}
	for _, c := range []struct {
		page         int
		before, want string
	}{
		{1, "", ""}, {2, "", "Introduction"}, {3, "", "1 Methods"},
		{3, "正文", "1 Methods"}, {3, "正文  2 Results", "2 Results"},
		{3, "正文  2 Results  next", "2 Results"},
		{4, "whatever", ""}, {0, "whatever", ""},
	} {
		if got := section(pages, c.page, c.before); got != c.want {
			t.Fatalf("page=%d before=%q: got %q, want %q", c.page, c.before, got, c.want)
		}
	}
}

// PDF whitespace and reference headings must survive the fast paths
// exactly as before, including non-ASCII whitespace around a reference.
func TestPromptTextBoundaries(t *testing.T) {
	for input, want := range map[string]string{
		"  alpha\t \r beta \n \n\t\n\n正文  ": "alpha beta \n\n正文",
		"a\n \nb":                           "a\n \nb",
		"a\u00a0b":                          "a\u00a0b",
		" a b\nc d ":                        "a b\nc d",
	} {
		if got := tidy(input); got != want {
			t.Errorf("tidy(%q)=%q; want %q", input, got, want)
		}
	}
	for _, c := range []struct {
		page  string
		isRef bool
	}{
		{"title\n\f参考文献\r\nbody", true}, {" \tREFERENCES ", true},
		{"\u00a0References", false}, {"Bibliography and notes", false}, {"\vReferences", false},
	} {
		if got := refsStart([]string{c.page}) == 1; got != c.isRef {
			t.Errorf("refsStart(%q) found=%t", c.page, got)
		}
	}
}

var contextBenchResult string

func BenchmarkSelectionContext(b *testing.B) {
	for _, n := range []int{15, 60} {
		m, sel := contextFixture(n)
		b.Run(fmt.Sprintf("section/%dp", n), func(b *testing.B) {
			for b.Loop() {
				contextBenchResult = section(m.Original, sel.Page, sel.Before)
			}
		})
		b.Run(fmt.Sprintf("FirstPrompt/%dp", n), func(b *testing.B) {
			for b.Loop() {
				contextBenchResult = FirstPrompt(m, sel, "What does this result mean?", Options{})
			}
		})
		b.Run(fmt.Sprintf("Preview/%dp", n), func(b *testing.B) {
			root := b.TempDir()
			lib, err := library.Open(filepath.Join(root, "library"))
			if err != nil {
				b.Fatal(err)
			}
			path := filepath.Join(root, "paper.pdf")
			if err := os.WriteFile(path, []byte("%PDF-1.4\n"), 0600); err != nil {
				b.Fatal(err)
			}
			p, err := lib.Import(path)
			if err != nil {
				b.Fatal(err)
			}
			if err := lib.SaveText(p.ID, "original", m.Original); err != nil {
				b.Fatal(err)
			}
			a := New(lib, filepath.Join(root, "threads"))
			req := Request{PaperID: p.ID, Sel: sel, Question: "What does this result mean?"}
			b.ResetTimer()
			for b.Loop() {
				_, prompt, err := a.Preview(req, Options{})
				if err != nil {
					b.Fatal(err)
				}
				contextBenchResult = prompt
			}
		})
	}
}
