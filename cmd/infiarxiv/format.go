package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"infiarxiv/internal/arxiv"
	"infiarxiv/internal/control"
	"infiarxiv/internal/library"
	"infiarxiv/internal/translate"
)

// PaperSummary is the stable JSON representation used by list, search, add,
// import, tag add/rm, and star/unstar.
type PaperSummary struct {
	ID              string   `json:"id"`
	ArxivID         string   `json:"arxivId,omitempty"`
	Version         string   `json:"version,omitempty"`
	Title           string   `json:"title"`
	Authors         []string `json:"authors"`
	Categories      []string `json:"categories"`
	Published       string   `json:"published,omitempty"`
	Starred         bool     `json:"starred"`
	Tags            []string `json:"tags"`
	AddedAt         string   `json:"addedAt"`
	OpenedAt        string   `json:"openedAt,omitempty"`
	LastPage        int      `json:"lastPage,omitempty"`
	Pages           int      `json:"pages,omitempty"`
	Translations    []string `json:"translations"`
	HasNotes        bool     `json:"hasNotes,omitempty"`
	AnnotationCount int      `json:"annotationCount,omitempty"`
}

// TranslationDetail is one translation entry inside PaperDetail.
type TranslationDetail struct {
	Language      string `json:"language"`
	Partial       bool   `json:"partial"`
	Review        bool   `json:"review"`
	Model         string `json:"model,omitempty"`
	CreatedAt     string `json:"createdAt"`
	File          string `json:"file,omitempty"`
	FilePath      string `json:"filePath,omitempty"`
	Bilingual     string `json:"bilingual,omitempty"`
	BilingualPath string `json:"bilingualPath,omitempty"`
}

// PaperDetail is the stable JSON representation returned by `infiarxiv show`.
type PaperDetail struct {
	ID              string              `json:"id"`
	ArxivID         string              `json:"arxivId,omitempty"`
	Version         string              `json:"version,omitempty"`
	Title           string              `json:"title"`
	Authors         []string            `json:"authors"`
	Abstract        string              `json:"abstract"`
	Categories      []string            `json:"categories"`
	Published       string              `json:"published,omitempty"`
	AbsURL          string              `json:"absUrl,omitempty"`
	Starred         bool                `json:"starred"`
	Tags            []string            `json:"tags"`
	AddedAt         string              `json:"addedAt"`
	OpenedAt        string              `json:"openedAt,omitempty"`
	ModifiedAt      string              `json:"modifiedAt,omitempty"`
	LastPage        int                 `json:"lastPage,omitempty"`
	Pages           int                 `json:"pages,omitempty"`
	ReadingProgress *float64            `json:"readingProgress,omitempty"`
	File            string              `json:"file"`
	Dir             string              `json:"dir"`
	PDFPath         string              `json:"pdfPath"`
	HasNotes        bool                `json:"hasNotes,omitempty"`
	AnnotationCount int                 `json:"annotationCount,omitempty"`
	Translations    []TranslationDetail `json:"translations"`
}

type AddOutput struct {
	Added   []PaperSummary     `json:"added"`
	Skipped []PaperSummary     `json:"skipped"`
	Failed  []control.RefError `json:"failed"`
}

type ImportOutput struct {
	Imported []PaperSummary      `json:"imported"`
	Failed   []control.PathError `json:"failed"`
}

type RemoveOutput struct {
	Removed   []control.RemovedPaper `json:"removed"`
	Cancelled bool                   `json:"cancelled,omitempty"`
}

type OpenOutput struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Page     int    `json:"page,omitempty"`
	Launched bool   `json:"launched"`
}

type PathOutput struct {
	ID  string `json:"id"`
	Dir string `json:"dir"`
	PDF string `json:"pdf"`
}

type NotePathOutput struct {
	ID     string `json:"id"`
	Dir    string `json:"dir"`
	Path   string `json:"path"`
	Exists bool   `json:"exists"`
}

type BibEntry struct {
	ID     string `json:"id"`
	Key    string `json:"key"`
	BibTeX string `json:"bibtex"`
}

type VersionOutput struct {
	Version string `json:"version"`
}

type SkillPrintOutput struct {
	Name    string `json:"name"`
	Content string `json:"content"`
}

type SkillInstallOutput struct {
	Path      string `json:"path"`
	Installed bool   `json:"installed"`
}

func formatTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func toSummary(p library.Paper) PaperSummary {
	langs := make([]string, 0, len(p.Translations))
	for _, tr := range p.Translations {
		langs = append(langs, tr.Language)
	}
	return PaperSummary{
		ID:              p.ID,
		ArxivID:         p.ArxivID,
		Version:         p.Version,
		Title:           p.Title,
		Authors:         nonNilStrings(p.Authors),
		Categories:      nonNilStrings(p.Categories),
		Published:       p.Published,
		Starred:         p.Starred,
		Tags:            nonNilStrings(p.Tags),
		AddedAt:         formatTime(p.AddedAt),
		OpenedAt:        formatTime(p.OpenedAt),
		LastPage:        p.LastPage,
		Pages:           p.Pages,
		Translations:    langs,
		HasNotes:        p.HasNotes,
		AnnotationCount: p.AnnotationCount,
	}
}

func toSummaries(papers []library.Paper) []PaperSummary {
	out := make([]PaperSummary, len(papers))
	for i, p := range papers {
		out[i] = toSummary(p)
	}
	return out
}

func toDetail(p library.Paper, libraryDir string) PaperDetail {
	dir := filepath.Join(libraryDir, p.ID)
	pdfFile := p.File
	if pdfFile == "" {
		pdfFile = "paper.pdf"
	}
	var progress *float64
	if p.LastPage > 0 && p.Pages > 0 {
		v := math.Min(1, float64(p.LastPage)/float64(p.Pages))
		v = math.Round(v*10000) / 10000
		progress = &v
	}
	trs := make([]TranslationDetail, 0, len(p.Translations))
	for _, tr := range p.Translations {
		td := TranslationDetail{
			Language:  tr.Language,
			Partial:   tr.Partial,
			Review:    tr.Review,
			Model:     tr.Model,
			CreatedAt: formatTime(tr.CreatedAt),
			File:      tr.File,
			Bilingual: tr.Bilingual,
		}
		if tr.File != "" {
			td.FilePath = filepath.Join(dir, filepath.Base(tr.File))
		}
		if tr.Bilingual != "" {
			td.BilingualPath = filepath.Join(dir, filepath.Base(tr.Bilingual))
		}
		trs = append(trs, td)
	}
	return PaperDetail{
		ID:              p.ID,
		ArxivID:         p.ArxivID,
		Version:         p.Version,
		Title:           p.Title,
		Authors:         nonNilStrings(p.Authors),
		Abstract:        p.Abstract,
		Categories:      nonNilStrings(p.Categories),
		Published:       p.Published,
		AbsURL:          p.AbsURL,
		Starred:         p.Starred,
		Tags:            nonNilStrings(p.Tags),
		AddedAt:         formatTime(p.AddedAt),
		OpenedAt:        formatTime(p.OpenedAt),
		ModifiedAt:      formatTime(p.ModifiedAt),
		LastPage:        p.LastPage,
		Pages:           p.Pages,
		ReadingProgress: progress,
		File:            pdfFile,
		Dir:             dir,
		PDFPath:         filepath.Join(dir, filepath.Base(pdfFile)),
		HasNotes:        p.HasNotes,
		AnnotationCount: p.AnnotationCount,
		Translations:    trs,
	}
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func printPaperList(w io.Writer, papers []PaperSummary) {
	if len(papers) == 0 {
		fmt.Fprintln(w, "文献库中没有符合条件的论文。")
		return
	}
	for _, p := range papers {
		star := " "
		if p.Starred {
			star = "★"
		}
		var meta []string
		if len(p.Tags) > 0 {
			meta = append(meta, "["+strings.Join(p.Tags, ", ")+"]")
		}
		if p.Pages > 0 && p.LastPage > 0 {
			meta = append(meta, fmt.Sprintf("p.%d/%d", p.LastPage, p.Pages))
		} else if p.Pages > 0 {
			meta = append(meta, fmt.Sprintf("%d页", p.Pages))
		}
		if len(p.Translations) > 0 {
			meta = append(meta, "译:"+strings.Join(p.Translations, ","))
		}
		suffix := ""
		if len(meta) > 0 {
			suffix = "  " + strings.Join(meta, " ")
		}
		fmt.Fprintf(w, "%s %-14s %s%s\n", star, p.ID, p.Title, suffix)
	}
}

func printPaperDetail(w io.Writer, d PaperDetail) {
	fmt.Fprintf(w, "ID:       %s\n", d.ID)
	if d.ArxivID != "" {
		fmt.Fprintf(w, "arXiv:    %s%s\n", d.ArxivID, d.Version)
	}
	fmt.Fprintf(w, "标题:     %s\n", d.Title)
	if len(d.Authors) > 0 {
		fmt.Fprintf(w, "作者:     %s\n", strings.Join(d.Authors, ", "))
	}
	if len(d.Categories) > 0 {
		fmt.Fprintf(w, "学科:     %s\n", strings.Join(d.Categories, ", "))
	}
	if d.Published != "" {
		fmt.Fprintf(w, "发表日期: %s\n", d.Published)
	}
	if d.AbsURL != "" {
		fmt.Fprintf(w, "链接:     %s\n", d.AbsURL)
	}
	star := "否"
	if d.Starred {
		star = "是"
	}
	fmt.Fprintf(w, "星标:     %s\n", star)
	if len(d.Tags) > 0 {
		fmt.Fprintf(w, "标签:     %s\n", strings.Join(d.Tags, ", "))
	}
	if d.Pages > 0 {
		if d.LastPage > 0 {
			pct := int(math.Round(math.Min(1, float64(d.LastPage)/float64(d.Pages)) * 100))
			fmt.Fprintf(w, "阅读进度: 第 %d / %d 页 (%d%%)\n", d.LastPage, d.Pages, pct)
		} else {
			fmt.Fprintf(w, "页数:     %d\n", d.Pages)
		}
	}
	if d.AddedAt != "" {
		fmt.Fprintf(w, "添加时间: %s\n", d.AddedAt)
	}
	if d.OpenedAt != "" {
		fmt.Fprintf(w, "上次打开: %s\n", d.OpenedAt)
	}
	fmt.Fprintf(w, "目录:     %s\n", d.Dir)
	fmt.Fprintf(w, "PDF:      %s\n", d.PDFPath)
	if d.AnnotationCount > 0 {
		fmt.Fprintf(w, "批注:     %d 条\n", d.AnnotationCount)
	}
	if len(d.Translations) > 0 {
		var parts []string
		for _, tr := range d.Translations {
			st := "完成"
			if tr.Partial {
				st = "未完成"
			} else if tr.Review {
				st = "需检查"
			}
			parts = append(parts, fmt.Sprintf("%s(%s)", tr.Language, st))
		}
		fmt.Fprintf(w, "译文:     %s\n", strings.Join(parts, ", "))
	}
	if d.Abstract != "" {
		fmt.Fprintf(w, "\n摘要:\n%s\n", d.Abstract)
	}
}

func printArxivResults(w io.Writer, res arxiv.SearchResult) {
	if len(res.Papers) == 0 {
		fmt.Fprintln(w, "未在 arXiv 上找到匹配的论文。")
		return
	}
	fmt.Fprintf(w, "共找到 %d 篇，显示 %d 篇：\n", res.Total, len(res.Papers))
	for _, p := range res.Papers {
		date := p.Published
		if len(date) >= 10 {
			date = date[:10]
		}
		authors := strings.Join(p.Authors, ", ")
		if len(p.Authors) > 3 {
			authors = strings.Join(p.Authors[:3], ", ") + " 等"
		}
		fmt.Fprintf(w, "%-14s [%s] %s\n", p.ID+p.Version, date, p.Title)
		if authors != "" {
			fmt.Fprintf(w, "               %s\n", authors)
		}
	}
}

func printAnnotationsList(w io.Writer, resp control.AnnotationsListResponse) {
	if len(resp.Annotations) == 0 {
		fmt.Fprintln(w, "该论文还没有批注。")
		return
	}
	fmt.Fprintf(w, "%s（%d 条批注）：\n", resp.Title, resp.Count)
	for _, a := range resp.Annotations {
		side := "原文"
		if a.Side == "translation" {
			side = "译文"
		}
		fmt.Fprintf(w, "\n- [%s] 第 %d 页 · %s · %s · %s\n", a.ID, a.Page, side, a.Kind, a.Color)
		if a.Text != "" {
			for _, line := range strings.Split(strings.TrimSpace(a.Text), "\n") {
				fmt.Fprintf(w, "  > %s\n", line)
			}
		}
		if strings.TrimSpace(a.Comment) != "" {
			fmt.Fprintf(w, "  批注：%s\n", strings.TrimSpace(a.Comment))
		}
	}
}

func formatAnnotationsMarkdown(resp control.AnnotationsListResponse) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s — 批注\n", resp.Title)
	if len(resp.Annotations) == 0 {
		b.WriteString("\n暂无批注。\n")
		return b.String()
	}
	for _, a := range resp.Annotations {
		b.WriteString("\n")
		text := strings.TrimSpace(a.Text)
		if text != "" {
			for _, line := range strings.Split(text, "\n") {
				if strings.TrimSpace(line) == "" {
					b.WriteString(">\n")
				} else {
					fmt.Fprintf(&b, "> %s\n", line)
				}
			}
		}
		link := fmt.Sprintf("infiarxiv://paper/%s?page=%d&annotation=%s",
			url.PathEscape(resp.ID), a.Page, url.QueryEscape(a.ID))
		fmt.Fprintf(&b, "> — [第 %d 页](%s)\n", a.Page, link)
		if c := strings.TrimSpace(a.Comment); c != "" {
			fmt.Fprintf(&b, "\n%s\n", c)
		}
	}
	return b.String()
}

func printTask(w io.Writer, t translate.Task) {
	extra := ""
	if t.Appendix {
		extra = "（含附录）"
	}
	fmt.Fprintf(w, "已提交翻译任务 %s：%s → %s%s（%s）\n", t.ID, t.PaperID, t.Target, extra, t.Status)
}
