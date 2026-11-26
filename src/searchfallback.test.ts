import { describe, expect, it } from "vitest";
import { defaultLibraryFilter, filterLibraryPapers } from "./librarytable";
import type { LibraryPaper } from "./mygo";
import { countUnfilteredQueryMatches, evaluateLibrarySearch, hasFacetFilters } from "./searchfallback";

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

const samplePapers: LibraryPaper[] = [
  p({
    id: "2306.14048",
    arxivId: "2306.14048",
    version: "v2",
    title: "H$_2$O: Heavy-Hitter Oracle for KV Cache",
    authors: ["Zhenyu Zhang"],
    tags: ["KV Cache", "推理加速"],
    starred: true,
    lastPage: 10,
    pages: 10,
    translations: [{ language: "zh-Hans", review: false, message: "", model: "m", createdAt: "2025-01-02T00:00:00Z" }],
  }),
  p({
    id: "2205.14135",
    arxivId: "2205.14135",
    title: "FlashAttention: Fast and Memory-Efficient Exact Attention",
    authors: ["Tri Dao"],
    tags: ["推理加速"],
    starred: false,
    lastPage: 4,
    pages: 20,
  }),
  p({
    id: "hep-th_9901001",
    arxivId: "hep-th/9901001",
    title: "Old Style Physics Paper",
    authors: ["Jane Doe"],
    tags: ["物理"],
    starred: false,
  }),
];

describe("hasFacetFilters", () => {
  it("detects tag, star, reading, and translation filters", () => {
    expect(hasFacetFilters(defaultLibraryFilter)).toBe(false);
    expect(hasFacetFilters({ ...defaultLibraryFilter, tags: ["推理加速"] })).toBe(true);
    expect(hasFacetFilters({ ...defaultLibraryFilter, starred: true })).toBe(true);
    expect(hasFacetFilters({ ...defaultLibraryFilter, reading: "unread" })).toBe(true);
    expect(hasFacetFilters({ ...defaultLibraryFilter, translation: "yes" })).toBe(true);
  });
});

describe("countUnfilteredQueryMatches", () => {
  it("counts matches across the whole library including notes and arXiv URLs", () => {
    expect(countUnfilteredQueryMatches(samplePapers, "attention")).toBe(1);
    expect(countUnfilteredQueryMatches(samplePapers, "https://arxiv.org/abs/2306.14048")).toBe(1);
    expect(countUnfilteredQueryMatches(samplePapers, "nonexistent")).toBe(0);
    const notes = new Map([["2205.14135", "SRAM tiling note"]]);
    expect(countUnfilteredQueryMatches(samplePapers, "sram tiling", notes)).toBe(1);
  });
});

describe("evaluateLibrarySearch", () => {
  it("handles empty and whitespace-only queries without Discover fallback", () => {
    const idle = evaluateLibrarySearch(samplePapers, 3, defaultLibraryFilter);
    expect(idle.kind).toBe("idle");
    expect(idle.isZeroResults).toBe(false);
    expect(idle.showDiscover).toBe(false);
    expect(idle.enterAction).toEqual({ kind: "none" });

    const spaces = evaluateLibrarySearch(samplePapers, 3, { ...defaultLibraryFilter, query: "   " });
    expect(spaces.kind).toBe("idle");
    expect(spaces.showDiscover).toBe(false);
    expect(spaces.enterAction).toEqual({ kind: "none" });

    const emptyLib = evaluateLibrarySearch([], 0, defaultLibraryFilter);
    expect(emptyLib.kind).toBe("empty-library");
    expect(emptyLib.showDiscover).toBe(false);

    const filteredEmpty = evaluateLibrarySearch(samplePapers, 0, { ...defaultLibraryFilter, tags: ["不存在"] });
    expect(filteredEmpty.kind).toBe("filtered-empty");
    expect(filteredEmpty.showDiscover).toBe(false);
  });

  it("shows subtle Discover fallback without Enter jump when keyword has results", () => {
    const filter = { ...defaultLibraryFilter, query: "  FlashAttention  " };
    const matched = filterLibraryPapers(samplePapers, filter);
    const res = evaluateLibrarySearch(samplePapers, matched.length, filter);

    expect(res.kind).toBe("has-results");
    expect(res.isZeroResults).toBe(false);
    expect(res.showDiscover).toBe(true);
    expect(res.discoverKind).toBe("keyword");
    expect(res.discoverQuery).toBe("FlashAttention");
    expect(res.enterAction).toEqual({ kind: "none" });
  });

  it("triggers Discover keyword search on Enter when query has zero matches", () => {
    const raw = 'ti:"speculative decoding" AND cat:cs.CL';
    const filter = { ...defaultLibraryFilter, query: raw };
    const res = evaluateLibrarySearch(samplePapers, 0, filter);

    expect(res.kind).toBe("no-results");
    expect(res.isZeroResults).toBe(true);
    expect(res.unfilteredMatches).toBe(0);
    expect(res.showDiscover).toBe(true);
    expect(res.discoverKind).toBe("keyword");
    // Query is preserved verbatim without rewriting.
    expect(res.discoverQuery).toBe(raw);
    expect(res.enterAction).toEqual({ kind: "discover-query", query: raw });

    // Also works when the entire library is empty.
    const emptyRes = evaluateLibrarySearch([], 0, { ...defaultLibraryFilter, query: "diffusion" });
    expect(emptyRes.kind).toBe("no-results");
    expect(emptyRes.enterAction).toEqual({ kind: "discover-query", query: "diffusion" });
  });

  it("prioritizes clearing facet filters on Enter when matches exist in the full library", () => {
    const starredFilter = { ...defaultLibraryFilter, query: "FlashAttention", starred: true };
    const matched = filterLibraryPapers(samplePapers, starredFilter);
    expect(matched).toHaveLength(0);

    const res = evaluateLibrarySearch(samplePapers, matched.length, starredFilter);
    expect(res.kind).toBe("blocked-by-filters");
    expect(res.isZeroResults).toBe(true);
    expect(res.unfilteredMatches).toBe(1);
    expect(res.showDiscover).toBe(true);
    expect(res.discoverQuery).toBe("FlashAttention");
    expect(res.enterAction).toEqual({ kind: "clear-filters" });

    // Also works for reading status, translation, tag filters, and note matches.
    const tagBlocked = evaluateLibrarySearch(samplePapers, 0, { ...defaultLibraryFilter, query: "FlashAttention", tags: ["KV Cache"] });
    expect(tagBlocked.kind).toBe("blocked-by-filters");
    expect(tagBlocked.unfilteredMatches).toBe(1);

    const readingBlocked = evaluateLibrarySearch(samplePapers, 0, { ...defaultLibraryFilter, query: "FlashAttention", reading: "finished" });
    expect(readingBlocked.kind).toBe("blocked-by-filters");
    expect(readingBlocked.unfilteredMatches).toBe(1);

    const notes = new Map([["2205.14135", "custom kernel note"]]);
    const noteBlocked = evaluateLibrarySearch(samplePapers, 0, { ...defaultLibraryFilter, query: "custom kernel", starred: true }, notes);
    expect(noteBlocked.kind).toBe("blocked-by-filters");
    expect(noteBlocked.unfilteredMatches).toBe(1);

    // If facet filters are active but full library STILL has 0 matches, jump to Discover.
    const noneAnywhere = evaluateLibrarySearch(samplePapers, 0, { ...defaultLibraryFilter, query: "nonexistent", starred: true });
    expect(noneAnywhere.kind).toBe("no-results");
    expect(noneAnywhere.unfilteredMatches).toBe(0);
    expect(noneAnywhere.enterAction).toEqual({ kind: "discover-query", query: "nonexistent" });
  });

  it("uses normalized arXiv ID for missing arXiv IDs/URLs and does not jump for papers already in library", () => {
    const missingUrl = evaluateLibrarySearch(samplePapers, 0, {
      ...defaultLibraryFilter,
      query: "https://arxiv.org/pdf/2401.99999v1.pdf",
    });
    expect(missingUrl.kind).toBe("no-results");
    expect(missingUrl.arxivInLibrary).toBe(false);
    expect(missingUrl.showDiscover).toBe(true);
    expect(missingUrl.discoverKind).toBe("arxiv");
    expect(missingUrl.discoverQuery).toBe("2401.99999v1");
    expect(missingUrl.enterAction).toEqual({ kind: "discover-arxiv", query: "2401.99999v1" });

    // Already in library -> shown normally, no Discover fallback, no jump.
    const existingFilter = { ...defaultLibraryFilter, query: "https://arxiv.org/abs/2306.14048" };
    const existingMatched = filterLibraryPapers(samplePapers, existingFilter);
    expect(existingMatched.map((x) => x.id)).toEqual(["2306.14048"]);
    const existing = evaluateLibrarySearch(samplePapers, existingMatched.length, existingFilter);
    expect(existing.kind).toBe("has-results");
    expect(existing.arxivInLibrary).toBe(true);
    expect(existing.showDiscover).toBe(false);
    expect(existing.enterAction).toEqual({ kind: "none" });

    // Already in library (old-style ID) but hidden by facet filter -> Enter clears filters.
    const oldBlocked = evaluateLibrarySearch(samplePapers, 0, {
      ...defaultLibraryFilter,
      query: "hep-th/9901001",
      starred: true,
    });
    expect(oldBlocked.kind).toBe("blocked-by-filters");
    expect(oldBlocked.arxivInLibrary).toBe(true);
    expect(oldBlocked.unfilteredMatches).toBe(1);
    expect(oldBlocked.showDiscover).toBe(false);
    expect(oldBlocked.enterAction).toEqual({ kind: "clear-filters" });
  });
});
