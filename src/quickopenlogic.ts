// Pure matching, fuzzy scoring, arXiv ID detection, and ordering logic for
// the Quick Open (⌘P) command palette. Free of DOM dependencies for vitest.

import { libraryId } from "./discoverflow";
import type { LibraryPaper } from "./mygo";
import { texPlain, titleMatches } from "./texmeta";

export interface ArxivQueryMatch {
  readonly id: string;
  readonly version: string;
  readonly full: string;
}

export type QuickOpenItem =
  | {
      readonly kind: "paper";
      readonly paper: LibraryPaper;
      readonly group: "open" | "recent" | "match";
      readonly isOpen: boolean;
      readonly isActive: boolean;
      readonly score: number;
    }
  | {
      readonly kind: "discover-arxiv";
      readonly arxivId: string;
    };

const ARXIV_ID_PART = "(\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[A-Z]{2})?\\/\\d{7})(v\\d+)?";
const BARE_ARXIV_RE = new RegExp(`^${ARXIV_ID_PART}$`, "i");
const PREFIX_ARXIV_RE = new RegExp(`^arXiv\\s*:\\s*${ARXIV_ID_PART}$`, "i");
const URL_ARXIV_RE = new RegExp(`^(?:https?:\\/\\/)?(?:www\\.)?arxiv\\.org\\/(?:abs|pdf|html)\\/${ARXIV_ID_PART}(?:\\.pdf)?(?:[?#].*)?$`, "i");

/** parseArxivQuery recognizes an arXiv identifier, arXiv: stamp, or arxiv.org
 * URL typed or pasted into Quick Open. */
export function parseArxivQuery(raw: string): ArxivQueryMatch | null {
  const s = raw.trim();
  if (!s) return null;
  const m = URL_ARXIV_RE.exec(s) ?? PREFIX_ARXIV_RE.exec(s) ?? BARE_ARXIV_RE.exec(s);
  if (!m) return null;
  const id = m[1]!;
  const version = (m[2] ?? "").toLowerCase();
  return { id, version, full: `${id}${version}` };
}

function fold(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  const prev = text[idx - 1]!;
  return /[\s\-_/:,.;()[\]{}]/.test(prev);
}

/** fuzzySubsequenceScore returns a positive score when every character of needle
 * appears in haystack in order (preferring consecutive runs and word starts),
 * or 0 if it does not match. */
export function fuzzySubsequenceScore(needle: string, haystack: string): number {
  if (!needle || !haystack || needle.length > haystack.length) return 0;
  let ni = 0;
  let first = -1;
  let prev = -2;
  let score = 0;
  let streak = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] !== needle[ni]) continue;
    if (first < 0) first = hi;
    if (hi === prev + 1) {
      streak++;
      score += 6 + Math.min(streak * 2, 10);
    } else {
      streak = 0;
      score += 2;
    }
    if (isWordBoundary(haystack, hi)) score += 5;
    prev = hi;
    ni++;
  }
  if (ni < needle.length) return 0;
  const span = prev - first + 1;
  const density = needle.length / span;
  const normalized = 10 + Math.min(28, Math.round(score * 0.6 + density * 12));
  return normalized;
}

/** matchTokenText scores how well a single query token matches a target string. */
function matchTokenText(token: string, text: string): number {
  if (!token || !text) return 0;
  if (text === token) return 120;
  if (text.startsWith(token)) return 95;
  const idx = text.indexOf(token);
  if (idx >= 0) return isWordBoundary(text, idx) ? 78 : 58;
  // Require at least 2 characters for fuzzy subsequence matching so single
  // characters don't produce noisy matches everywhere.
  if (token.length >= 2) return fuzzySubsequenceScore(token, text);
  return 0;
}

interface IndexedPaper {
  titleRaw: string;
  titleFold: string;
  authors: string[];
  authorsJoined: string;
  arxivId: string;
  tags: string[];
}

const indexCache = new WeakMap<LibraryPaper, IndexedPaper>();

function indexPaper(p: LibraryPaper): IndexedPaper {
  let cached = indexCache.get(p);
  if (cached) return cached;
  const plain = p.title.includes("$") ? texPlain(p.title) : p.title;
  const authors = (p.authors ?? []).map((a) => fold(a));
  cached = {
    titleRaw: p.title.toLowerCase(),
    titleFold: fold(plain),
    authors,
    authorsJoined: authors.join(" "),
    arxivId: `${p.arxivId ?? ""}${p.version ?? ""}`.toLowerCase(),
    tags: (p.tags ?? []).map((t) => fold(t)),
  };
  indexCache.set(p, cached);
  return cached;
}

function scoreToken(p: LibraryPaper, idx: IndexedPaper, rawToken: string, foldedToken: string): number {
  let best = 0;
  // Title (raw + TeX-folded)
  const titleScore = Math.max(matchTokenText(rawToken, idx.titleRaw), matchTokenText(foldedToken, idx.titleFold));
  if (titleScore > 0) best = Math.max(best, titleScore * 3.0);
  else if (titleMatches(p.title, rawToken)) best = Math.max(best, 58 * 3.0);

  // arXiv ID
  if (idx.arxivId) {
    const idScore = matchTokenText(rawToken, idx.arxivId);
    if (idScore > 0) best = Math.max(best, idScore * 2.8);
  }

  // Tags
  for (const t of idx.tags) {
    const tagScore = matchTokenText(foldedToken, t);
    if (tagScore > 0) best = Math.max(best, tagScore * 2.2);
  }

  // Authors (individual authors + joined string for multi-part matching)
  for (const a of idx.authors) {
    const authorScore = matchTokenText(foldedToken, a);
    if (authorScore > 0) best = Math.max(best, authorScore * 1.8);
  }
  if (best === 0 && idx.authorsJoined) {
    const joinedScore = matchTokenText(foldedToken, idx.authorsJoined);
    if (joinedScore > 0) best = Math.max(best, joinedScore * 1.5);
  }

  return best;
}

function parseTime(iso: string | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

/** compareRecent orders papers by openedAt descending first, then unopened
 * papers by addedAt descending, breaking ties deterministically by ID. */
export function compareRecent(a: LibraryPaper, b: LibraryPaper): number {
  const oa = parseTime(a.openedAt);
  const ob = parseTime(b.openedAt);
  if ((oa > 0) !== (ob > 0)) return ob > 0 ? 1 : -1;
  if (oa !== ob) return ob - oa;
  const aa = parseTime(a.addedAt);
  const ab = parseTime(b.addedAt);
  if (aa !== ab) return ab - aa;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function hasArxivPaper(papers: readonly LibraryPaper[], id: string): boolean {
  const lower = id.toLowerCase();
  const libId = libraryId(id).toLowerCase();
  return papers.some((p) => (p.arxivId ?? "").toLowerCase() === lower || p.id.toLowerCase() === libId);
}

/** quickOpenItems builds the ordered list of items for the Quick Open palette.
 * - When query is empty: open tabs first (in tab order), then recently opened papers.
 * - When query is non-empty: fuzzy/substring match across title (TeX-folded),
 *   authors, arXiv ID, and tags, ranked by match quality.
 * - When query is an arXiv ID/URL not yet in the library: offers an action to
 *   search and download it on the Discover page. */
export function quickOpenItems(
  papers: readonly LibraryPaper[],
  openTabIds: readonly string[],
  activeTabId: string | null,
  rawQuery: string,
  limit = 50,
): QuickOpenItem[] {
  const byId = new Map<string, LibraryPaper>();
  for (const p of papers) byId.set(p.id, p);
  const openSet = new Set(openTabIds);
  const q = rawQuery.trim();

  if (!q) {
    const out: QuickOpenItem[] = [];
    for (const id of openTabIds) {
      const p = byId.get(id);
      if (!p) continue;
      out.push({
        kind: "paper",
        paper: p,
        group: "open",
        isOpen: true,
        isActive: id === activeTabId,
        score: 0,
      });
    }
    const recent = papers.filter((p) => !openSet.has(p.id)).sort(compareRecent);
    for (const p of recent) {
      if (out.length >= limit) break;
      out.push({
        kind: "paper",
        paper: p,
        group: "recent",
        isOpen: false,
        isActive: false,
        score: 0,
      });
    }
    return out.slice(0, limit);
  }

  const arxiv = parseArxivQuery(q);
  const rawTokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const foldedTokens = rawTokens.map(fold);
  const qRaw = q.toLowerCase();
  const qFold = fold(q);

  const matched: Extract<QuickOpenItem, { kind: "paper" }>[] = [];
  for (const p of papers) {
    const idx = indexPaper(p);
    let total = 0;
    let ok = true;

    // If user pasted an arXiv URL/stamp (e.g. https://arxiv.org/abs/2306.14048),
    // match directly against the extracted arXiv ID too.
    if (arxiv && idx.arxivId && idx.arxivId.startsWith(arxiv.id.toLowerCase())) {
      total = 1000;
    } else {
      for (let i = 0; i < rawTokens.length; i++) {
        const s = scoreToken(p, idx, rawTokens[i]!, foldedTokens[i]!);
        if (s <= 0) {
          ok = false;
          break;
        }
        total += s;
      }
      if (!ok) {
        // Fallback: full-query TeX title match (e.g. spaced TeX tokens).
        if (titleMatches(p.title, q)) {
          ok = true;
          total = 180;
        }
      } else if (rawTokens.length > 1) {
        // Bonus when the full phrase appears verbatim in the title.
        if (idx.titleRaw.includes(qRaw) || idx.titleFold.includes(qFold)) total += 120;
      }
    }
    if (!ok) continue;

    const isOpen = openSet.has(p.id);
    if (isOpen) total += 25;
    matched.push({
      kind: "paper",
      paper: p,
      group: "match",
      isOpen,
      isActive: p.id === activeTabId,
      score: total,
    });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    return compareRecent(a.paper, b.paper);
  });

  const out: QuickOpenItem[] = [];
  if (arxiv && !hasArxivPaper(papers, arxiv.id)) {
    out.push({ kind: "discover-arxiv", arxivId: arxiv.full });
  }
  for (const item of matched) {
    if (out.length >= limit) break;
    out.push(item);
  }
  return out;
}
