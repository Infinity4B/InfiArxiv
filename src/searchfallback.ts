// Pure fallback logic for library search: detects zero-result states,
// counts matches hidden only by facet filters, decides whether to show a
// Discover fallback entry, and resolves the Enter key action.

import { hasArxivPaper, parseArxivQuery, type ArxivQueryMatch } from "./discoverflow";
import { defaultLibraryFilter, filterLibraryPapers, type LibraryFilterState } from "./librarytable";
import type { LibraryPaper } from "./mygo";

export type LibrarySearchKind =
  | "idle"
  | "empty-library"
  | "filtered-empty"
  | "has-results"
  | "blocked-by-filters"
  | "no-results";

export type LibraryEnterAction =
  | { readonly kind: "none" }
  | { readonly kind: "clear-filters" }
  | { readonly kind: "discover-arxiv"; readonly query: string }
  | { readonly kind: "discover-query"; readonly query: string };

export interface LibrarySearchFallback {
  readonly kind: LibrarySearchKind;
  readonly query: string;
  readonly isZeroResults: boolean;
  readonly hasFacetFilters: boolean;
  readonly unfilteredMatches: number;
  readonly arxiv: ArxivQueryMatch | null;
  readonly arxivInLibrary: boolean;
  readonly showDiscover: boolean;
  readonly discoverKind: "arxiv" | "keyword" | null;
  readonly discoverQuery: string;
  readonly enterAction: LibraryEnterAction;
}

/** hasFacetFilters reports whether any non-keyword filter (tags, starred,
 * reading status, or translation status) is active. */
export function hasFacetFilters(
  f: Pick<LibraryFilterState, "tags" | "starred" | "reading" | "translation">,
): boolean {
  return f.tags.length > 0 || f.starred || f.reading !== "all" || f.translation !== "all";
}

/** countUnfilteredQueryMatches counts how many papers in the full library
 * match query once tag, star, reading-status, and translation filters are removed. */
export function countUnfilteredQueryMatches(
  allPapers: readonly LibraryPaper[],
  query: string,
  noteTexts?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): number {
  const q = query.trim();
  if (!q) return allPapers.length;
  return filterLibraryPapers(allPapers, { ...defaultLibraryFilter, query: q }, noteTexts).length;
}

/** evaluateLibrarySearch resolves the library search's fallback UI state and
 * Enter key behavior without DOM dependencies. */
export function evaluateLibrarySearch(
  allPapers: readonly LibraryPaper[],
  filteredCount: number,
  filter: LibraryFilterState,
  noteTexts?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): LibrarySearchFallback {
  const q = filter.query.trim();
  const facets = hasFacetFilters(filter);

  if (!q) {
    return {
      kind: filteredCount > 0 ? "idle" : allPapers.length === 0 ? "empty-library" : "filtered-empty",
      query: "",
      isZeroResults: false,
      hasFacetFilters: facets,
      unfilteredMatches: allPapers.length,
      arxiv: null,
      arxivInLibrary: false,
      showDiscover: false,
      discoverKind: null,
      discoverQuery: "",
      enterAction: { kind: "none" },
    };
  }

  const arxiv = parseArxivQuery(q);
  const arxivInLibrary = arxiv !== null && hasArxivPaper(allPapers, arxiv.id);
  const showDiscover = !arxivInLibrary;
  const discoverKind = showDiscover ? (arxiv ? "arxiv" : "keyword") : null;
  const discoverQuery = showDiscover ? (arxiv ? arxiv.full : q) : "";

  if (filteredCount > 0) {
    return {
      kind: "has-results",
      query: q,
      isZeroResults: false,
      hasFacetFilters: facets,
      unfilteredMatches: filteredCount,
      arxiv,
      arxivInLibrary,
      showDiscover,
      discoverKind,
      discoverQuery,
      enterAction: { kind: "none" },
    };
  }

  const unfilteredMatches = facets ? countUnfilteredQueryMatches(allPapers, q, noteTexts) : 0;
  if (unfilteredMatches > 0) {
    return {
      kind: "blocked-by-filters",
      query: q,
      isZeroResults: true,
      hasFacetFilters: facets,
      unfilteredMatches,
      arxiv,
      arxivInLibrary,
      showDiscover,
      discoverKind,
      discoverQuery,
      enterAction: { kind: "clear-filters" },
    };
  }

  const enterAction: LibraryEnterAction =
    showDiscover && discoverKind === "arxiv"
      ? { kind: "discover-arxiv", query: discoverQuery }
      : showDiscover
        ? { kind: "discover-query", query: discoverQuery }
        : { kind: "none" };

  return {
    kind: "no-results",
    query: q,
    isZeroResults: true,
    hasFacetFilters: facets,
    unfilteredMatches: 0,
    arxiv,
    arxivInLibrary,
    showDiscover,
    discoverKind,
    discoverQuery,
    enterAction,
  };
}
