// What the discover view decides, apart from the page: what a card's
// button says, what follows a download, and what the status line shows.

/** libraryId is the ID an arXiv paper has in the library. */
export function libraryId(arxivId: string): string {
  return arxivId.replace(/[^A-Za-z0-9._-]/g, "_");
}

export interface ArxivQueryMatch {
  readonly id: string;
  readonly version: string;
  readonly full: string;
}

const ARXIV_ID_PART = "(\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[A-Z]{2})?\\/\\d{7})(v\\d+)?";
const BARE_ARXIV_RE = new RegExp(`^${ARXIV_ID_PART}$`, "i");
const PREFIX_ARXIV_RE = new RegExp(`^arXiv\\s*:\\s*${ARXIV_ID_PART}$`, "i");
const URL_ARXIV_RE = new RegExp(`^(?:https?:\\/\\/)?(?:www\\.)?arxiv\\.org\\/(?:abs|pdf|html)\\/${ARXIV_ID_PART}(?:\\.pdf)?(?:[?#].*)?$`, "i");

/** parseArxivQuery recognizes an arXiv identifier, arXiv: stamp, or arxiv.org
 * URL typed or pasted into a search box. */
export function parseArxivQuery(raw: string): ArxivQueryMatch | null {
  const s = raw.trim();
  if (!s) return null;
  const m = URL_ARXIV_RE.exec(s) ?? PREFIX_ARXIV_RE.exec(s) ?? BARE_ARXIV_RE.exec(s);
  if (!m) return null;
  const id = m[1]!;
  const version = (m[2] ?? "").toLowerCase();
  return { id, version, full: `${id}${version}` };
}

/** isSameArxivPaper reports whether a library paper matches an arXiv ID (ignoring version). */
export function isSameArxivPaper(paper: { id: string; arxivId?: string }, arxivId: string): boolean {
  const lower = arxivId.toLowerCase();
  const libId = libraryId(arxivId).toLowerCase();
  return (paper.arxivId ?? "").toLowerCase() === lower || paper.id.toLowerCase() === libId;
}

/** hasArxivPaper reports whether any paper in the library matches the given arXiv ID. */
export function hasArxivPaper(papers: readonly { id: string; arxivId?: string }[], arxivId: string): boolean {
  return papers.some((p) => isSameArxivPaper(p, arxivId));
}

/** readLabel is what a card's button says, for a paper in the library or not. */
export function readLabel(inLibrary: boolean): string {
  return inLibrary ? "继续阅读" : "阅读";
}

/** toggleLabel is what the abstract's button says, with the abstract
 * expanded or not. */
export function toggleLabel(expanded: boolean): string {
  return expanded ? "收起" : "展开摘要";
}

/**
 * afterAdd is what follows a paper reaching the library: it opens only
 * while the discover view is still shown (no paper is open); otherwise the
 * paper being read stays, and a toast offers to open the new one.
 */
export function afterAdd(openPaper: string | null): "open" | "toast" {
  return openPaper === null ? "open" : "toast";
}

/** addedText is the toast after a download finished elsewhere. */
export function addedText(title: string, isNew: boolean): string {
  const t = title.length > 40 ? `${title.slice(0, 40)}…` : title;
  return isNew ? `已加入文献库：${t}` : `已在文献库中：${t}`;
}

type Status =
  | { kind: "empty" }
  | { kind: "more"; shown: number; total: number }
  | { kind: "all"; total: number }
  | { kind: "error"; message: string };

/**
 * fetchStatus is the status line after a page of results: the results
 * shown so far (with this page's), the total arXiv reports, how many this
 * page brought, and its error, if any. A later page that brings nothing
 * though more are reported counts as failed: asked for again on its own,
 * it would be asked for on every scroll.
 */
export function fetchStatus(shown: number, total: number, page: number, error?: string): Status {
  if (error !== undefined) return { kind: "error", message: error };
  if (shown === 0) return { kind: "empty" };
  if (shown >= total) return { kind: "all", total: shown };
  if (page === 0) return { kind: "error", message: "arXiv 暂时没有返回更多结果。" };
  return { kind: "more", shown, total };
}

/** The search syntax, as the hint lists it: what to type, and what it does. */
export const syntaxHints: [string, string][] = [
  ["ti:transformer", "标题含 transformer"],
  ["au:Hinton", "作者"],
  ["abs:diffusion", "摘要"],
  ["cat:cs.CL", "分类（按最新提交排序可看新论文）"],
  ['ti:"large language model"', "引号内为短语"],
  ["ti:bert AND cat:cs.CL", "AND、OR、ANDNOT 组合条件"],
  ["2401.01234", "arXiv ID 或链接，直接找到这篇"],
];

/** addLabel is what a card's add button says, for a paper in the library or
 * not. */
export function addLabel(inLibrary: boolean): string {
  return inLibrary ? "在库中" : "加入文献库";
}

/** authorQuery is the search for an author's papers: au:"Name". The quotes
 * make the name a phrase; arXiv has no escape for a quote inside one, so
 * quotes in the name are dropped. Empty when no name is left. */
export function authorQuery(name: string): string {
  const n = name.replace(/["“”]/g, " ").replace(/\s+/g, " ").trim();
  return n ? `au:"${n}"` : "";
}

/** categoryQuery is the search for a category's papers; sort them by
 * newest submission (latestSort) to see the new ones. */
export function categoryQuery(id: string): string {
  const c = id.replace(/\s+/g, "");
  return c ? `cat:${c}` : "";
}

/** The default sort order for a new search. */
export const defaultSort: SortOrder = "relevance";

/** The sort order that shows a category's newest papers. */
export const latestSort: SortOrder = "submittedDate";

export type SortOrder = "relevance" | "submittedDate" | "lastUpdatedDate";
const sortOrders: readonly SortOrder[] = ["relevance", "submittedDate", "lastUpdatedDate"];

/**
 * sortForSearch chooses the sort order when submitting from the search box:
 * a new query defaults to relevance, while re-running the current query or
 * applying a sort picked before searching keeps the selected order.
 */
export function sortForSearch(
  nextQuery: string,
  currentQuery: string,
  currentSort: SortOrder,
  pendingSort: boolean,
): SortOrder {
  if (pendingSort || nextQuery === currentQuery) return currentSort;
  return defaultSort;
}

/** What the discover page remembers: the last search and its order. */
interface SavedSearch {
  query: string;
  sort: SortOrder;
}

export const savedKey = "discoverSearch";

/** parseSaved reads what was stored; anything unusable gives the defaults. */
export function parseSaved(raw: string | null): SavedSearch {
  const none: SavedSearch = { query: "", sort: defaultSort };
  if (!raw) return none;
  try {
    const v = JSON.parse(raw) as Partial<SavedSearch> | null;
    if (!v || typeof v !== "object") return none;
    const query = typeof v.query === "string" ? v.query.trim().slice(0, 500) : "";
    return {
      query,
      sort: query && sortOrders.includes(v.sort as SortOrder) ? (v.sort as SortOrder) : defaultSort,
    };
  } catch {
    return none;
  }
}

/** The part of Storage used to remember the search. */
interface SearchStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** loadSaved reads the remembered search; a storage that fails remembers
 * nothing. */
export function loadSaved(storage: SearchStorage | null | undefined): SavedSearch {
  try {
    return parseSaved(storage?.getItem(savedKey) ?? null);
  } catch {
    return parseSaved(null);
  }
}

/** saveSearch remembers the search, unless the storage refuses. */
export function saveSearch(storage: SearchStorage | null | undefined, s: SavedSearch) {
  try {
    storage?.setItem(savedKey, JSON.stringify(s));
  } catch {
    // Full or blocked storage: the search is just not remembered.
  }
}
