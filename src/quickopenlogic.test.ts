import { describe, expect, it } from "vitest";
import type { LibraryPaper } from "./mygo";
import { compareRecent, fuzzySubsequenceScore, parseArxivQuery, quickOpenItems } from "./quickopenlogic";

function paper(over: Partial<LibraryPaper> & { id: string }): LibraryPaper {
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

describe("parseArxivQuery", () => {
  it("parses bare arXiv IDs, prefixed stamps, and abs/pdf/html URLs", () => {
    expect(parseArxivQuery("2306.14048")).toEqual({ id: "2306.14048", version: "", full: "2306.14048" });
    expect(parseArxivQuery("2306.14048v2")).toEqual({ id: "2306.14048", version: "v2", full: "2306.14048v2" });
    expect(parseArxivQuery("arXiv:2401.01234v1")).toEqual({ id: "2401.01234", version: "v1", full: "2401.01234v1" });
    expect(parseArxivQuery("https://arxiv.org/abs/2306.14048v2")).toEqual({ id: "2306.14048", version: "v2", full: "2306.14048v2" });
    expect(parseArxivQuery("https://arxiv.org/pdf/2306.14048.pdf")).toEqual({ id: "2306.14048", version: "", full: "2306.14048" });
    expect(parseArxivQuery("arxiv.org/html/2401.00001v3")).toEqual({ id: "2401.00001", version: "v3", full: "2401.00001v3" });
    expect(parseArxivQuery("hep-th/9901001")).toEqual({ id: "hep-th/9901001", version: "", full: "hep-th/9901001" });
  });

  it("rejects non-arXiv queries", () => {
    expect(parseArxivQuery("")).toBeNull();
    expect(parseArxivQuery("attention is all you need")).toBeNull();
    expect(parseArxivQuery("2024")).toBeNull();
    expect(parseArxivQuery("https://example.com/2306.14048")).toBeNull();
  });
});

describe("fuzzySubsequenceScore", () => {
  it("scores consecutive and word-boundary subsequences higher than scattered matches", () => {
    const tight = fuzzySubsequenceScore("flash", "flashattention");
    const boundary = fuzzySubsequenceScore("fa", "flash attention");
    const scattered = fuzzySubsequenceScore("fa", "xfoo xbar");
    expect(tight).toBeGreaterThan(0);
    expect(boundary).toBeGreaterThan(scattered);
    expect(fuzzySubsequenceScore("xyz", "flashattention")).toBe(0);
  });
});

describe("quickOpenItems", () => {
  const list: LibraryPaper[] = [
    paper({
      id: "h2o",
      title: "H$_2$O: Heavy-Hitter Oracle for Efficient Generative Inference",
      authors: ["Zhenyu Zhang", "Ying Sheng"],
      arxivId: "2306.14048",
      version: "v2",
      tags: ["KV Cache", "推理加速"],
      addedAt: "2025-01-05T00:00:00Z",
      openedAt: "2025-02-01T10:00:00Z",
    }),
    paper({
      id: "flash",
      title: "FlashAttention: Fast and Memory-Efficient Exact Attention",
      authors: ["Tri Dao", "Daniel Y. Fu"],
      arxivId: "2205.14135",
      tags: ["推理加速", "注意力"],
      addedAt: "2025-01-10T00:00:00Z",
      openedAt: "2025-02-05T10:00:00Z",
    }),
    paper({
      id: "attn",
      title: "Attention Is All You Need",
      authors: ["Ashish Vaswani", "Noam Shazeer"],
      arxivId: "1706.03762",
      tags: ["基础模型"],
      addedAt: "2025-01-01T00:00:00Z",
      openedAt: "2025-02-03T10:00:00Z",
    }),
    paper({
      id: "local-new",
      title: "Local Draft on Speculative Decoding",
      authors: ["Alice"],
      tags: ["草稿"],
      addedAt: "2025-03-01T00:00:00Z",
    }),
  ];

  it("lists open tabs first and then recently opened papers when query is empty", () => {
    const items = quickOpenItems(list, ["attn", "h2o"], "h2o", "");
    expect(items.map((x) => (x.kind === "paper" ? `${x.group}:${x.paper.id}:${x.isActive}` : x.kind))).toEqual([
      "open:attn:false",
      "open:h2o:true",
      "recent:flash:false",
      "recent:local-new:false",
    ]);
  });

  it("matches titles with TeX folding, authors, arXiv IDs, tags, and fuzzy subsequences", () => {
    const paperIds = (q: string) =>
      quickOpenItems(list, [], null, q)
        .filter((x): x is Extract<typeof x, { kind: "paper" }> => x.kind === "paper")
        .map((x) => x.paper.id);

    // TeX-folded title match
    expect(paperIds("H2O")).toEqual(["h2o"]);
    expect(paperIds("H₂O")).toEqual(["h2o"]);
    expect(paperIds("h$_2$o")).toEqual(["h2o"]);

    // Author match
    expect(paperIds("tri dao")).toEqual(["flash"]);

    // arXiv ID match (in library -> no discover-arxiv action)
    expect(paperIds("2205.14135")).toEqual(["flash"]);
    expect(paperIds("https://arxiv.org/abs/2306.14048")).toEqual(["h2o"]);

    // Tag match
    expect(paperIds("基础模型")).toEqual(["attn"]);
    expect(paperIds("推理加速")).toEqual(["flash", "h2o"]);

    // Multi-token across fields (author + title)
    expect(paperIds("vaswani attention")).toEqual(["attn"]);

    // Fuzzy subsequence match
    expect(paperIds("flshatt")).toContain("flash");
  });

  it("ranks title prefix above substring and gives open tabs a tie-break boost", () => {
    // "attention" is prefix of "Attention Is All You Need" and substring in "FlashAttention..."
    const items = quickOpenItems(list, [], null, "attention");
    expect(items.map((x) => (x.kind === "paper" ? x.paper.id : `${x.kind}:${x.kind === "discover-query" ? x.query : x.arxivId}`))).toEqual([
      "attn",
      "flash",
      "discover-query:attention",
    ]);

    // Same tag score -> open tab ranks first, discover-query stays last.
    const tagged = quickOpenItems(list, ["h2o"], null, "推理加速");
    expect(tagged.map((x) => (x.kind === "paper" ? x.paper.id : x.kind))).toEqual(["h2o", "flash", "discover-query"]);
  });

  it("offers discover-query as the sole default-selected item on zero matches and appends it at the end when matches exist", () => {
    // Zero matches -> only discover-query, index 0 (default selected).
    const zero = quickOpenItems(list, [], null, "  quantum error correction  ");
    expect(zero).toEqual([{ kind: "discover-query", query: "quantum error correction" }]);

    // Has matches -> paper matches first, discover-query last (even when limit is tight).
    const capped = quickOpenItems(list, [], null, "attention", 2);
    expect(capped).toHaveLength(2);
    expect(capped[0]).toMatchObject({ kind: "paper", paper: { id: "attn" } });
    expect(capped[1]).toEqual({ kind: "discover-query", query: "attention" });

    // Empty / whitespace query -> no discover-query item.
    expect(quickOpenItems(list, [], null, "   ").some((x) => x.kind === "discover-query")).toBe(false);
  });

  it("offers discover-arxiv when querying an arXiv ID or URL not in the library (prioritized over discover-query)", () => {
    expect(quickOpenItems(list, [], null, "2401.99999")).toEqual([{ kind: "discover-arxiv", arxivId: "2401.99999" }]);
    expect(quickOpenItems(list, [], null, "https://arxiv.org/pdf/2401.99999v1.pdf")).toEqual([
      { kind: "discover-arxiv", arxivId: "2401.99999v1" },
    ]);
    // Already in library -> no discover-arxiv and no discover-query item.
    const existing = quickOpenItems(list, [], null, "2306.14048");
    expect(existing.some((x) => x.kind === "discover-arxiv" || x.kind === "discover-query")).toBe(false);
    expect(existing[0]).toMatchObject({ kind: "paper", paper: { id: "h2o" } });
  });

  it("orders compareRecent with opened papers first, then addedAt descending", () => {
    const sorted = list.slice().sort(compareRecent);
    expect(sorted.map((p) => p.id)).toEqual(["flash", "attn", "h2o", "local-new"]);
  });
});
