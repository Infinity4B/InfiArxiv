import { describe, expect, it } from "vitest";
import type { LibraryPaper } from "./mygo";
import {
  ALL_COLUMNS,
  COLUMN_MAX_WIDTH,
  COLUMN_WIDTHS_STORAGE_KEY,
  DEFAULT_COLUMNS,
  TAGS_PANE_WIDTH,
  autoFitColumnWidth,
  clampColumnWidth,
  clampTagsPaneWidth,
  columnCellStyle,
  columnDef,
  columnWidthVar,
  columnWidthVars,
  commitColumnWidth,
  defaultLibraryFilter,
  effectiveTitleWidth,
  extractArxivId,
  filterLibraryPapers,
  formatBibTeX,
  loadColumnWidths,
  loadTagsPane,
  loadVisibleColumns,
  matchesTags,
  normalizeColumnWidths,
  normalizeColumns,
  paperYear,
  parseTagsPane,
  readingStatus,
  resolvedColumnWidth,
  saveColumnWidths,
  saveTagsPane,
  saveVisibleColumns,
  sortLibraryPapers,
  tableMinWidthExpr,
  titleFills,
  TITLE_GROW_VAR,
  tagColorInfo,
  virtualRange,
} from "./librarytable";

function p(over: Partial<LibraryPaper> & { id: string }): LibraryPaper {
  return {
    title: `Paper ${over.id}`,
    authors: [],
    abstract: "",
    categories: [],
    file: "paper.pdf",
    starred: false,
    addedAt: "2025-01-01T00:00:00Z",
    translations: [],
    ...over,
  };
}

describe("readingStatus", () => {
  it("derives unread, reading, and finished from lastPage and pages", () => {
    expect(readingStatus(p({ id: "a" }))).toBe("unread");
    expect(readingStatus(p({ id: "a", lastPage: 0, pages: 20 }))).toBe("unread");
    expect(readingStatus(p({ id: "a", lastPage: 1, pages: 20 }))).toBe("reading");
    expect(readingStatus(p({ id: "a", lastPage: 5 }))).toBe("reading");
    expect(readingStatus(p({ id: "a", lastPage: 20, pages: 20 }))).toBe("finished");
    expect(readingStatus(p({ id: "a", lastPage: 25, pages: 20 }))).toBe("finished");
    expect(readingStatus(p({ id: "a", lastPage: 1, pages: 1 }))).toBe("finished");
  });
});

describe("matchesTags", () => {
  it("supports all (AND) and any (OR) tag combination filters", () => {
    expect(matchesTags(undefined, [], "all")).toBe(true);
    expect(matchesTags(undefined, ["A"], "all")).toBe(false);
    expect(matchesTags(["A", "B"], ["A", "B"], "all")).toBe(true);
    expect(matchesTags(["A"], ["A", "B"], "all")).toBe(false);
    expect(matchesTags(["A"], ["A", "B"], "any")).toBe(true);
    expect(matchesTags(["C"], ["A", "B"], "any")).toBe(false);
  });
});

describe("filterLibraryPapers", () => {
  const papers = [
    p({
      id: "1",
      title: "H$_2$O: Heavy-Hitter Oracle for KV Cache",
      authors: ["Zhenyu Zhang", "Ying Sheng"],
      abstract: "We study $O(n^2)$ attention eviction in LLMs.",
      arxivId: "2306.14048",
      version: "v2",
      tags: ["KV Cache", "推理加速"],
      starred: true,
      lastPage: 10,
      pages: 10,
      translations: [{ language: "zh-Hans", review: false, message: "", model: "m", createdAt: "2025-01-02T00:00:00Z" }],
    }),
    p({
      id: "2",
      title: "FlashAttention: Fast and Memory-Efficient Exact Attention",
      authors: ["Tri Dao"],
      abstract: "IO-aware exact attention algorithm.",
      arxivId: "2205.14135",
      tags: ["推理加速"],
      starred: false,
      lastPage: 4,
      pages: 20,
      translations: [],
    }),
    p({
      id: "local-1",
      title: "My Local Draft",
      authors: ["Alice"],
      abstract: "Notes on speculative decoding.",
      tags: ["对齐"],
      starred: false,
      translations: [],
    }),
  ];

  it("filters by keyword across title (including TeX), authors, abstract, arxivId, and note text", () => {
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "H2O" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "tri dao" }).map((x) => x.id)).toEqual(["2"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "speculative" }).map((x) => x.id)).toEqual(["local-1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "2205.14135" }).map((x) => x.id)).toEqual(["2"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "https://arxiv.org/abs/2306.14048" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "arXiv:2306.14048v1" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "o(n2)" }).map((x) => x.id)).toEqual(["1"]);
    const notes = new Map([["2", "## 我的读书笔记\n这里讨论了 SRAM 分块策略。"]]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, query: "sram 分块" }, notes).map((x) => x.id)).toEqual(["2"]);
  });

  it("filters by multiple tags (all vs any), star, reading status, and translation", () => {
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, tags: ["KV Cache", "推理加速"], tagMode: "all" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, tags: ["KV Cache", "对齐"], tagMode: "any" }).map((x) => x.id)).toEqual(["1", "local-1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, starred: true }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, reading: "unread" }).map((x) => x.id)).toEqual(["local-1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, reading: "reading" }).map((x) => x.id)).toEqual(["2"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, reading: "finished" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, translation: "yes" }).map((x) => x.id)).toEqual(["1"]);
    expect(filterLibraryPapers(papers, { ...defaultLibraryFilter, translation: "no" }).map((x) => x.id)).toEqual(["2", "local-1"]);
  });
});

describe("sortLibraryPapers", () => {
  const papers = [
    p({ id: "a", title: "Beta", authors: ["Zoe"], published: "2022-05-01T00:00:00Z", arxivId: "2205.00001", addedAt: "2025-01-01T00:00:00Z", openedAt: "2025-02-01T00:00:00Z", lastPage: 2, pages: 10, categories: ["cs.LG"], tags: ["B"] }),
    p({ id: "b", title: "Alpha", authors: ["Amy"], published: "2024", arxivId: "2401.00001", addedAt: "2025-03-01T00:00:00Z", lastPage: 8, pages: 10, categories: ["cs.CL"], tags: ["A"], translations: [{ language: "zh-Hans", review: false, message: "", model: "m", createdAt: "2025-03-02T00:00:00Z" }] }),
    p({ id: "c", title: "Gamma", authors: [], published: "", addedAt: "2025-02-01T00:00:00Z" }),
  ];

  it("sorts by every column and keeps empty values last", () => {
    expect(sortLibraryPapers(papers, "title", "asc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "title", "desc").map((x) => x.id)).toEqual(["c", "a", "b"]);
    expect(sortLibraryPapers(papers, "authors", "asc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "year", "desc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "year", "asc").map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(sortLibraryPapers(papers, "arxivId", "desc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "addedAt", "desc").map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(sortLibraryPapers(papers, "openedAt", "desc").map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(sortLibraryPapers(papers, "progress", "desc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "translations", "desc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "categories", "asc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(sortLibraryPapers(papers, "tags", "asc").map((x) => x.id)).toEqual(["b", "a", "c"]);
    const annotated = [p({ id: "x", annotationCount: 2 }), p({ id: "y", annotationCount: 5 }), p({ id: "z" })];
    expect(sortLibraryPapers(annotated, "annotations", "desc").map((x) => x.id)).toEqual(["y", "x", "z"]);
  });
});

describe("column persistence", () => {
  it("persists chosen columns and always keeps title in canonical order", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(loadVisibleColumns(storage)).toEqual(DEFAULT_COLUMNS);
    saveVisibleColumns(storage, ["translations", "year"]);
    expect(loadVisibleColumns(storage)).toEqual(["title", "year", "translations"]);
    expect(normalizeColumns(["bogus"])).toEqual(["title"]);
    expect(ALL_COLUMNS.length).toBe(12);
  });

  it("clamps column widths and computes auto-fit widths", () => {
    const authors = columnDef("authors");
    const title = columnDef("title");
    expect(clampColumnWidth("authors", 10)).toBe(authors.minWidth);
    expect(clampColumnWidth("authors", 2000)).toBe(COLUMN_MAX_WIDTH);
    expect(clampColumnWidth("authors", 180.6)).toBe(181);
    expect(clampColumnWidth("authors", Number.NaN)).toBe(authors.width);
    expect(clampColumnWidth(title, 100)).toBe(title.minWidth);
    expect(clampColumnWidth(title, 950)).toBe(COLUMN_MAX_WIDTH);

    expect(autoFitColumnWidth("authors", [])).toBe(authors.minWidth);
    expect(autoFitColumnWidth("authors", [40, 60])).toBe(authors.minWidth);
    expect(autoFitColumnWidth("authors", [72, 240.2, 180])).toBe(245);
    expect(autoFitColumnWidth("authors", [72, 240.2], 0)).toBe(241);
    expect(autoFitColumnWidth("title", [120, 1200])).toBe(COLUMN_MAX_WIDTH);
    expect(autoFitColumnWidth("year", [Number.NaN, -10, Number.POSITIVE_INFINITY])).toBe(columnDef("year").minWidth);
  });

  it("persists column widths and ignores corrupted or legacy values", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(loadColumnWidths(storage)).toEqual({});
    saveColumnWidths(storage, { authors: 260.4, title: 340, year: 10 });
    expect(loadColumnWidths(storage)).toEqual({
      authors: 260,
      title: 340,
      year: columnDef("year").minWidth,
    });

    // Reset clears saved widths.
    saveColumnWidths(storage, {});
    expect(loadColumnWidths(storage)).toEqual({});

    // Corrupted JSON, arrays, non-objects, unknown keys, bad values do not throw.
    store.set(COLUMN_WIDTHS_STORAGE_KEY, "{not valid json");
    expect(loadColumnWidths(storage)).toEqual({});
    store.set(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify([100, 200]));
    expect(loadColumnWidths(storage)).toEqual({});
    store.set(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify("old-string-format"));
    expect(loadColumnWidths(storage)).toEqual({});
    expect(
      normalizeColumnWidths({
        authors: 220,
        year: "60",
        tags: null,
        notes: -5,
        arxivId: 0,
        progress: Number.NaN,
        title: 9999,
        unknownCol: 300,
      }),
    ).toEqual({
      authors: 220,
      title: COLUMN_MAX_WIDTH,
    });

    // Failing storage never throws.
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadColumnWidths(broken)).toEqual({});
    expect(() => saveColumnWidths(broken, { authors: 200 })).not.toThrow();
  });

  it("generates CSS variables, cell styles, and min-width expressions", () => {
    const vars = columnWidthVars({ authors: 250, title: 320 });
    expect(vars[columnWidthVar("authors")]).toBe("250px");
    expect(vars[columnWidthVar("title")]).toBe("320px");
    expect(vars[columnWidthVar("year")]).toBe(`${columnDef("year").width}px`);
    // A title with a width of its own no longer takes the spare width, so
    // every column is fixed and a dragged edge follows the pointer.
    expect(vars[TITLE_GROW_VAR]).toBe("0");
    expect(titleFills({ authors: 250, title: 320 })).toBe(false);
    expect(columnWidthVars({ authors: 250 })[TITLE_GROW_VAR]).toBe("1");
    expect(titleFills({})).toBe(true);
    expect(resolvedColumnWidth("authors", { authors: 250 })).toBe(250);
    expect(resolvedColumnWidth("year", { authors: 250 })).toBe(columnDef("year").width);

    const titleStyle = columnCellStyle(columnDef("title"));
    expect(titleStyle).toEqual({
      flex: `var(--lp-title-grow, 1) 0 var(--lp-w-title, ${columnDef("title").width}px)`,
      minWidth: `${columnDef("title").minWidth}px`,
    });
    const authorsStyle = columnCellStyle(columnDef("authors"));
    expect(authorsStyle).toEqual({
      flex: `0 0 var(--lp-w-authors, ${columnDef("authors").width}px)`,
      width: `var(--lp-w-authors, ${columnDef("authors").width}px)`,
      minWidth: `${columnDef("authors").minWidth}px`,
    });

    expect(tableMinWidthExpr([])).toBe("0px");
    expect(tableMinWidthExpr([columnDef("title"), columnDef("authors")])).toBe(
      `calc(var(--lp-w-title, ${columnDef("title").width}px) + var(--lp-w-authors, ${columnDef("authors").width}px))`,
    );
  });

  it("expands the title column to absorb spare viewport width and scrolls when wider", () => {
    const cols = DEFAULT_COLUMNS.map(columnDef);
    const defaultTotal = cols.reduce((sum, c) => sum + c.width, 0);
    const titleBase = columnDef("title").width;

    // Narrower than viewport: title absorbs extra space without mutating widths.
    const saved: Record<string, number> = { title: 220, authors: 130 };
    const savedTotal = cols.reduce((sum, c) => sum + resolvedColumnWidth(c, saved), 0);
    expect(effectiveTitleWidth(cols, {}, defaultTotal + 230)).toBe(titleBase + 230);
    expect(effectiveTitleWidth(cols, saved, savedTotal + 180.9)).toBe(220 + 180);
    expect(saved).toEqual({ title: 220, authors: 130 });

    // Equal or wider than viewport: keeps saved/default width for horizontal scroll.
    expect(effectiveTitleWidth(cols, {}, defaultTotal)).toBe(titleBase);
    expect(effectiveTitleWidth(cols, {}, defaultTotal - 150)).toBe(titleBase);
    expect(effectiveTitleWidth(cols, saved, savedTotal - 200)).toBe(220);

    // Non-positive or non-finite viewport width falls back to base width.
    expect(effectiveTitleWidth(cols, saved, 0)).toBe(220);
    expect(effectiveTitleWidth(cols, saved, -100)).toBe(220);
    expect(effectiveTitleWidth(cols, saved, Number.NaN)).toBe(220);

    // Hidden columns do not contribute to the total.
    const slim = [columnDef("title"), columnDef("year")];
    const slimTotal = columnDef("title").width + columnDef("year").width;
    expect(effectiveTitleWidth(slim, {}, slimTotal + 300)).toBe(titleBase + 300);

    // columnWidthVars applies effectiveTitleWidth when cols and availableWidth are given.
    const vars = columnWidthVars(saved, cols, savedTotal + 150);
    expect(vars[columnWidthVar("title")]).toBe(`${220 + 150}px`);
    expect(vars[TITLE_GROW_VAR]).toBe("0");
    expect(vars[columnWidthVar("authors")]).toBe("130px");
  });

  it("persists only the resized column and discards temporary title freeze for non-title columns", () => {
    // Clean state (no saved title): dragging authors after temporary title freeze drops title.
    const frozen = { title: 432, authors: 158 };
    const afterAuthors = commitColumnWidth(frozen, "authors", 158, undefined);
    expect(afterAuthors).toEqual({ authors: 158 });
    expect("title" in afterAuthors).toBe(false);
    // Input object is not mutated.
    expect(frozen).toEqual({ title: 432, authors: 158 });

    // Previously saved title width: dragging another column restores the prior saved title width.
    const afterYear = commitColumnWidth({ title: 432, authors: 158 }, "year", 64, 260);
    expect(afterYear).toEqual({ title: 260, authors: 158, year: 64 });

    // Dragging/auto-fitting title itself persists the new clamped title width.
    expect(commitColumnWidth({ authors: 158 }, "title", 300, undefined)).toEqual({ authors: 158, title: 300 });
    expect(commitColumnWidth({ title: 260 }, "title", 50, 260)).toEqual({ title: columnDef("title").minWidth });
    expect(commitColumnWidth({}, "authors", 10, undefined)).toEqual({ authors: columnDef("authors").minWidth });
  });
});

describe("BibTeX, arXiv ID detection, tooltip, virtualRange, tagColorInfo", () => {
  it("formats BibTeX for arXiv and local papers", () => {
    const bib = formatBibTeX(
      p({
        id: "1706.03762",
        arxivId: "1706.03762",
        version: "v7",
        title: "Attention Is All You Need",
        authors: ["Ashish Vaswani", "Noam Shazeer"],
        published: "2017-06-12T00:00:00Z",
        categories: ["cs.CL", "cs.LG"],
      }),
    );
    expect(bib).toContain("@misc{vaswani2017attention,");
    expect(bib).toContain("eprint={1706.03762}");
    expect(bib).toContain("archivePrefix={arXiv}");
    expect(bib).toContain("primaryClass={cs.CL}");

    const localBib = formatBibTeX(p({ id: "local-abc", title: "Local Paper", authors: ["Jane Doe"], published: "2024" }));
    expect(localBib).toContain("@misc{doe2024local,");
    expect(localBib).not.toContain("archivePrefix");
  });

  it("extracts arXiv ID from metadata, links, page text, or bare filename", () => {
    expect(extractArxivId({ pageText: "arXiv:2306.14048v2 [cs.CL] 25 Jun 2023" })).toEqual({
      id: "2306.14048",
      version: "v2",
      full: "2306.14048v2",
    });
    expect(extractArxivId({ metadata: ["Title", "arXiv:hep-th/9901001v1"] })).toEqual({
      id: "hep-th/9901001",
      version: "v1",
      full: "hep-th/9901001v1",
    });
    expect(extractArxivId({ links: ["https://arxiv.org/abs/2401.01234"] })).toEqual({
      id: "2401.01234",
      version: "",
      full: "2401.01234",
    });
    expect(extractArxivId({ title: "2306.14048.pdf" })).toEqual({
      id: "2306.14048",
      version: "",
      full: "2306.14048",
    });
    expect(extractArxivId({ pageText: "Section 1.2345 on page 2024.12345" })).toBeNull();
  });

  it("extracts paper year and persists tags pane state and clamped widths", () => {
    expect(paperYear(p({ id: "x", published: "2024" }))).toBe("2024");
    expect(parseTagsPane(null)).toEqual({ open: true, width: TAGS_PANE_WIDTH.initial });
    expect(parseTagsPane("bad")).toEqual({ open: true, width: TAGS_PANE_WIDTH.initial });
    expect(parseTagsPane(JSON.stringify({ open: false, width: 240 }))).toEqual({ open: false, width: 240 });
    expect(parseTagsPane(JSON.stringify({ open: true, width: 999 }))).toEqual({ open: true, width: TAGS_PANE_WIDTH.initial });

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    saveTagsPane(storage, { open: false, width: 220 });
    expect(loadTagsPane(storage)).toEqual({ open: false, width: 220 });
    expect(clampTagsPaneWidth(100, 1200)).toBe(TAGS_PANE_WIDTH.min);
    expect(clampTagsPaneWidth(500, 1200)).toBe(TAGS_PANE_WIDTH.max);
    expect(clampTagsPaneWidth(300, 900, 348)).toBe(192);
  });

  it("computes virtual scroll range cleanly", () => {
    expect(virtualRange(0, 440, 1000, 44, 5)).toEqual({ start: 0, end: 15, totalHeight: 44000, offsetY: 0 });
    expect(virtualRange(4400, 440, 1000, 44, 5)).toEqual({ start: 95, end: 115, totalHeight: 44000, offsetY: 4180 });
    expect(virtualRange(0, 440, 0, 44, 5)).toEqual({ start: 0, end: 0, totalHeight: 0, offsetY: 0 });
  });

  it("validates tag colors", () => {
    expect(tagColorInfo("blue")).toEqual({ palette: "blue" });
    expect(tagColorInfo("#3b82f6")).toEqual({ hex: "#3b82f6" });
    expect(tagColorInfo("invalid")).toBeNull();
    expect(tagColorInfo("")).toBeNull();
  });
});
