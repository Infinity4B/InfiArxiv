// What the discover view decides, apart from the page: what a card's
// button says, what follows a download, and what the status line shows.

/** libraryId is the ID an arXiv paper has in the library. */
export function libraryId(arxivId: string): string {
  return arxivId.replace(/[^A-Za-z0-9._-]/g, "_");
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

export type Status =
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
