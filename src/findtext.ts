// Find in page, the part without the page: the text the find bar matches,
// folded so that case, full- and half-width forms and spacing do not
// matter, the matches in a translation, and stepping between them. find.ts
// puts them on the pages.

import { inlineRuns } from "./inline";

/** A text folded for matching, and for each of its code units the source
 * character it came from: where that starts and ends in the source. */
export interface Folded {
  text: string;
  from: number[];
  to: number[];
}

/** A stretch of a source text. */
export interface Span {
  start: number;
  end: number;
}

const SPACE = /\s/;
/** What folds to nothing: soft hyphens, zero-width spaces and joiners. */
const DROP = /[\u00AD\u200B-\u200D\u2060\uFEFF]/;
/** Typographic quotes and dashes, which the query is typed without. */
const PLAIN = new Map([
  ["\u2018", "'"], ["\u2019", "'"], ["\u201A", "'"], ["\u201B", "'"],
  ["\u201C", '"'], ["\u201D", '"'], ["\u201E", '"'], ["\u201F", '"'],
  ["\u2010", "-"], ["\u2011", "-"], ["\u2012", "-"], ["\u2013", "-"], ["\u2212", "-"],
]);
/** Chinese, Japanese and Korean text and its punctuation: spaces next to it are the typesetter's, put in or left
 * out at will ("使用 Transformer 模型"), and do not count. */
const CJK = /[\u2E80-\u2FFF\u3000-\u30FF\u3100-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]|[\u{20000}-\u{3FFFF}]/u;

/**
 * fold folds a text for matching: lower case, the compatibility forms of
 * characters (NFKC: full-width Ａ and （ as A and (, ligatures as their
 * letters), typographic quotes and dashes as typed ones, each run of space
 * as one space, or none at either end or next to CJK text, and soft hyphens
 * and zero-width characters gone. A query is folded the same way.
 */
export function fold(src: string): Folded {
  let text = "";
  const from: number[] = [];
  const to: number[] = [];
  /** A run of space waiting to be kept, unless CJK text follows it. */
  let space: Span | null = null;
  let prevCJK = false;
  for (let i = 0; i < src.length; ) {
    const ch = String.fromCodePoint(src.codePointAt(i)!);
    const end = i + ch.length;
    if (SPACE.test(ch)) {
      if (space) space.end = end;
      else space = { start: i, end };
    } else if (!DROP.test(ch)) {
      const f = (PLAIN.get(ch) ?? ch.normalize("NFKC")).toLowerCase();
      // Full-width letters and punctuation are spaced as what they fold to.
      const cjk = CJK.test(f);
      if (space && text && !prevCJK && !cjk) {
        text += " ";
        from.push(space.start);
        to.push(space.end);
      }
      space = null;
      for (let k = 0; k < f.length; k++) {
        from.push(i);
        to.push(end);
      }
      text += f;
      prevCJK = cjk;
    }
    i = end;
  }
  return { text, from, to };
}

/** findIn finds a folded query in a folded text, each match after the end
 * of the one before, as stretches of the text's source. */
export function findIn(hay: Folded, query: string): Span[] {
  const out: Span[] = [];
  if (!query) return out;
  for (let i = hay.text.indexOf(query); i >= 0; i = hay.text.indexOf(query, i + query.length)) {
    out.push({ start: hay.from[i]!, end: hay.to[i + query.length - 1]! });
  }
  return out;
}

/** The character a formula is searched as: one, matching nothing typed. */
export const FORMULA = "\uFFFC";
const MATH = /\$[^$\n]{1,400}?\$/g;
/** The marks of links in a translation (markLinks in links.ts). */
const MARKS = /[\uE000-\uEFFF]/g;

/**
 * shownText is the text of a translation as the find bar searches it, as
 * renderInline (overlay.ts) shows it: the bold, italic and underline tags
 * taken out, as the marks of links, and each $…$ formula one FORMULA:
 * searching the TeX would find what the page does not show.
 */
export function shownText(translation: string): string {
  let s = "";
  for (const r of inlineRuns(translation)) s += r.text;
  return s.replace(MATH, FORMULA).replace(MARKS, "");
}

/** A match in a translation: the k-th in block id. */
export interface Hit {
  id: number;
  k: number;
}

/** A block of a translation, where it is on its page, in the page's units. */
export interface Placed {
  id: number;
  page: number;
  y: number;
  h: number;
}

/**
 * TextIndex keeps the folded text of each block of a translation, to find
 * a query in all of them; a block's text is folded again only once it
 * changes.
 */
export class TextIndex {
  private folded = new Map<number, { src: string; f: Folded }>();

  /** of returns the folded shown text of a block's translation. */
  of(id: number, translation: string): Folded {
    const was = this.folded.get(id);
    if (was?.src === translation) return was.f;
    const f = fold(shownText(translation));
    this.folded.set(id, { src: translation, f });
    return f;
  }

  /** hits finds a folded query in the blocks, in their order, and tells
   * how many each has. */
  hits(blocks: readonly Placed[], text: (id: number) => string | undefined, query: string): { hits: Hit[]; per: Map<number, number> } {
    const hits: Hit[] = [];
    const per = new Map<number, number>();
    if (!query) return { hits, per };
    for (const b of blocks) {
      const t = text(b.id);
      if (!t) continue;
      const n = findIn(this.of(b.id, t), query).length;
      if (!n) continue;
      per.set(b.id, n);
      for (let k = 0; k < n; k++) hits.push({ id: b.id, k });
    }
    return { hits, per };
  }
}

/** readingOrder sorts blocks by page, then as they come (by id): the order
 * the find bar steps through them in. */
export function readingOrder<T extends { id: number; page: number }>(blocks: readonly T[]): T[] {
  return [...blocks].sort((a, b) => a.page - b.page || a.id - b.id);
}

/** A place in a document: a page, and a height on it in its units. */
export interface Place {
  page: number;
  y: number;
}

/**
 * startAt picks the match a new search starts at, from the place the view
 * shows at its top: going on, the first in a block that reaches below it,
 * the one being read; going back, the last in a block that starts above
 * it. Past the end it goes round. -1 if there are none.
 */
export function startAt(hits: readonly Hit[], where: (id: number) => Placed | undefined, at: Place, dir: 1 | -1): number {
  if (!hits.length) return -1;
  const after = (b: Placed) => b.page > at.page || (b.page === at.page && b.y + b.h > at.y);
  const before = (b: Placed) => b.page < at.page || (b.page === at.page && b.y < at.y);
  if (dir > 0) {
    const i = hits.findIndex((h) => {
      const b = where(h.id);
      return !!b && after(b);
    });
    return i < 0 ? 0 : i;
  }
  for (let i = hits.length - 1; i >= 0; i--) {
    const b = where(hits[i]!.id);
    if (b && before(b)) return i;
  }
  return hits.length - 1;
}

/** step moves from match i of n to the next or previous, round the ends;
 * from none, to the first or last. -1 if there are none. */
export function step(i: number, n: number, dir: 1 | -1): number {
  if (n <= 0) return -1;
  if (i < 0 || i >= n) return dir > 0 ? 0 : n - 1;
  return (i + dir + n) % n;
}

/** keep finds a match again in a new list of them, as the translation
 * changes: the same one if it is still there, else the nearest after it in
 * its block or the blocks after, else -1. */
export function keep(hits: readonly Hit[], was: Hit | null, order: (id: number) => number): number {
  if (!was || !hits.length) return -1;
  const at = order(was.id);
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i]!;
    const o = order(h.id);
    if (o > at || (h.id === was.id && h.k >= was.k)) return i;
  }
  return -1;
}

/** countText is what the find bar says of its matches. */
export function countText(current: number, total: number, pending: boolean, query: string): string {
  if (!query) return "";
  if (total > 0) return `${Math.max(current, 0)} / ${total}${pending ? "…" : ""}`;
  return pending ? "查找中…" : "无结果";
}
