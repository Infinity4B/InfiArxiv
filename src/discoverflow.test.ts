import { describe, expect, it } from "vitest";
import {
  addLabel,
  addedText,
  afterAdd,
  authorQuery,
  categoryQuery,
  defaultSort,
  fetchStatus,
  hasArxivPaper,
  isSameArxivPaper,
  latestSort,
  libraryId,
  loadSaved,
  parseArxivQuery,
  parseSaved,
  readLabel,
  saveSearch,
  savedKey,
  sortForSearch,
  syntaxHints,
  toggleLabel,
} from "./discoverflow";

describe("libraryId", () => {
  it("keeps new-style IDs", () => {
    expect(libraryId("2401.01234")).toBe("2401.01234");
  });

  it("replaces the slash of old-style IDs", () => {
    expect(libraryId("hep-th/9901001")).toBe("hep-th_9901001");
  });
});

describe("parseArxivQuery & hasArxivPaper", () => {
  it("recognizes arXiv IDs, stamps, and URLs", () => {
    expect(parseArxivQuery("2401.01234v2")).toEqual({ id: "2401.01234", version: "v2", full: "2401.01234v2" });
    expect(parseArxivQuery("arXiv:hep-th/9901001")).toEqual({ id: "hep-th/9901001", version: "", full: "hep-th/9901001" });
    expect(parseArxivQuery("https://arxiv.org/abs/2306.14048v2")).toEqual({ id: "2306.14048", version: "v2", full: "2306.14048v2" });
    expect(parseArxivQuery("transformer")).toBeNull();
  });

  it("matches library papers by arxivId or sanitized library id", () => {
    const lib = [
      { id: "2306.14048", arxivId: "2306.14048" },
      { id: "hep-th_9901001", arxivId: "" },
    ];
    expect(isSameArxivPaper(lib[0]!, "2306.14048")).toBe(true);
    expect(isSameArxivPaper(lib[1]!, "hep-th/9901001")).toBe(true);
    expect(hasArxivPaper(lib, "2306.14048")).toBe(true);
    expect(hasArxivPaper(lib, "hep-th/9901001")).toBe(true);
    expect(hasArxivPaper(lib, "2401.99999")).toBe(false);
    expect(latestSort).toBe("submittedDate");
  });
});

describe("labels", () => {
  it("says 继续阅读 only for a paper in the library", () => {
    expect(readLabel(true)).toBe("继续阅读");
    expect(readLabel(false)).toBe("阅读");
  });

  it("offers to collapse an expanded abstract", () => {
    expect(toggleLabel(false)).toBe("展开摘要");
    expect(toggleLabel(true)).toBe("收起");
  });
});

describe("afterAdd", () => {
  it("opens the paper while the discover view is shown", () => {
    expect(afterAdd(null)).toBe("open");
  });

  it("leaves the paper being read open", () => {
    expect(afterAdd("2312.00001")).toBe("toast");
  });
});

describe("addedText", () => {
  it("tells a new paper from one already there", () => {
    expect(addedText("Attention", true)).toBe("已加入文献库：Attention");
    expect(addedText("Attention", false)).toBe("已在文献库中：Attention");
  });

  it("shortens a long title", () => {
    const t = addedText("x".repeat(60), true);
    expect(t).toBe(`已加入文献库：${"x".repeat(40)}…`);
  });
});

describe("fetchStatus", () => {
  it("says when a search found nothing", () => {
    expect(fetchStatus(0, 0, 0)).toEqual({ kind: "empty" });
  });

  it("offers more while some are left", () => {
    expect(fetchStatus(25, 100, 25)).toEqual({ kind: "more", shown: 25, total: 100 });
  });

  it("gives the count once all are shown", () => {
    expect(fetchStatus(100, 100, 25)).toEqual({ kind: "all", total: 100 });
    expect(fetchStatus(1, 1, 1)).toEqual({ kind: "all", total: 1 });
  });

  it("reports an error, for the first page or a later one", () => {
    expect(fetchStatus(0, 0, 0, "timeout")).toEqual({ kind: "error", message: "timeout" });
    expect(fetchStatus(25, 100, 0, "timeout")).toEqual({ kind: "error", message: "timeout" });
  });

  it("stops at a later page that brings nothing, rather than asking again on every scroll", () => {
    expect(fetchStatus(25, 100, 0).kind).toBe("error");
  });
});

describe("syntaxHints", () => {
  it("covers the fields the search passes to arXiv as they are", () => {
    const all = syntaxHints.map(([q]) => q).join(" ");
    for (const f of ["ti:", "au:", "abs:", "cat:", "AND"]) expect(all).toContain(f);
  });
});

describe("search shortcuts", () => {
  it("quotes an author's name as a phrase", () => {
    expect(authorQuery("Geoffrey E. Hinton")).toBe('au:"Geoffrey E. Hinton"');
  });

  it("drops quotes and stray spaces from a name", () => {
    expect(authorQuery('  Jane  "JJ" “Doe” ')).toBe('au:"Jane JJ Doe"');
  });

  it("gives no query for an empty name", () => {
    expect(authorQuery(' " ')).toBe("");
    expect(authorQuery("")).toBe("");
  });

  it("builds a category query", () => {
    expect(categoryQuery("cs.CL")).toBe("cat:cs.CL");
    expect(categoryQuery("hep-th")).toBe("cat:hep-th");
    expect(categoryQuery(" ")).toBe("");
  });

  it("labels the add button", () => {
    expect(addLabel(false)).toBe("加入文献库");
    expect(addLabel(true)).toBe("在库中");
  });
});

describe("remembered search", () => {
  const fake = (init?: string) => {
    const data = new Map<string, string>(init === undefined ? [] : [[savedKey, init]]);
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };

  it("falls back to defaults for missing or broken data", () => {
    const none = { query: "", sort: "relevance" };
    expect(parseSaved(null)).toEqual(none);
    expect(parseSaved("")).toEqual(none);
    expect(parseSaved("{oops")).toEqual(none);
    expect(parseSaved("null")).toEqual(none);
    expect(parseSaved("42")).toEqual(none);
  });

  it("reads a stored search", () => {
    expect(parseSaved('{"query":" cat:cs.CL ","sort":"submittedDate"}')).toEqual({ query: "cat:cs.CL", sort: "submittedDate" });
  });

  it("resets sort to relevance when no query is saved", () => {
    expect(parseSaved('{"query":"","sort":"submittedDate"}')).toEqual({ query: "", sort: defaultSort });
  });

  it("ignores fields of the wrong type or an unknown sort", () => {
    expect(parseSaved('{"query":5,"sort":"hot"}')).toEqual({ query: "", sort: "relevance" });
  });

  it("round-trips through a storage", () => {
    const s = fake();
    saveSearch(s, { query: 'au:"Hinton"', sort: "lastUpdatedDate" });
    expect(loadSaved(s)).toEqual({ query: 'au:"Hinton"', sort: "lastUpdatedDate" });
  });

  it("survives a storage that throws or is missing", () => {
    const bad = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(() => saveSearch(bad, { query: "x", sort: "relevance" })).not.toThrow();
    expect(loadSaved(bad)).toEqual({ query: "", sort: "relevance" });
    expect(loadSaved(null)).toEqual({ query: "", sort: "relevance" });
    expect(() => saveSearch(undefined, { query: "x", sort: "relevance" })).not.toThrow();
  });
});

describe("sortForSearch", () => {
  it("defaults new queries to relevance even after browsing by submittedDate", () => {
    expect(sortForSearch("attention is all you need", "cat:cs.CL", "submittedDate", false)).toBe("relevance");
    expect(sortForSearch("lora", "attention", "lastUpdatedDate", false)).toBe("relevance");
  });

  it("keeps the current sort when re-running the same query or using a pre-selected sort", () => {
    expect(sortForSearch("attention", "attention", "submittedDate", false)).toBe("submittedDate");
    expect(sortForSearch("diffusion", "", "submittedDate", true)).toBe("submittedDate");
  });
});
