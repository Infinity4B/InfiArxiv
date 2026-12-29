// The links of a paper in its translation: where each link annotation of
// the original (a citation, a reference to a figure, table, section or
// appendix, a URL) points to in the translated text, so that the reader
// and the exported PDF can link the same words again. Pure functions, so
// they run in Node for tests.
import { plainInk } from "./backdrop.ts";
import { apply, clamp, type Rect } from "./geom.ts";
import { INLINE_MATH } from "./inline.ts";
import type { TextItem } from "./layout";
import type { Box } from "./room";

/** A link annotation as pdf.js reads it. */
export interface LinkSource {
  /** pdf.js's annotation ID, matching data-annotation-id / data-element-id. */
  id?: string;
  /** In PDF space: [x1, y1, x2, y2]. */
  rect: number[];
  /** Where an internal link goes: a named or an explicit destination. */
  dest?: string | unknown[] | null;
  url?: string | null;
  /** The colour of its border, as pdf.js reads /C (RGB, 0 to 255); for a
   * widget, /MK's border colour. */
  color?: ArrayLike<number> | null;
  borderColor?: ArrayLike<number> | null;
  /** Its border, as pdf.js reads /Border or /BS: width in page units, and
   * style by pdf.js's AnnotationBorderStyleType (1 solid, 2 dashed, 3
   * beveled, 4 inset, 5 underline). */
  borderStyle?: { width?: number; style?: number; dashArray?: ArrayLike<number> } | null;
}

/** The box the original draws around a link: hyperref's green around a
 * citation, red around a reference, cyan around a URL. */
export interface LinkBox {
  /** RGB, 0 to 255. */
  color: [number, number, number];
  /** In page units. */
  width: number;
  style: "solid" | "dashed" | "underline";
  /** A dashed border's dashes and gaps, in page units. */
  dash?: number[];
}

/** linkBox reads the box of a link annotation, or undefined if it draws
 * none: no colour, or no width. */
export function linkBox(src: LinkSource): LinkBox | undefined {
  const c = src.borderColor ?? src.color;
  const width = src.borderStyle?.width ?? 0;
  if (!c || c.length !== 3 || !(width > 0)) return undefined;
  const color = [c[0]!, c[1]!, c[2]!].map((v) => clamp(Math.round(v), 0, 255)) as [number, number, number];
  const style = src.borderStyle?.style === 2 ? "dashed" : src.borderStyle?.style === 5 ? "underline" : "solid";
  const dash = style === "dashed" && src.borderStyle?.dashArray?.length ? Array.from(src.borderStyle.dashArray) : undefined;
  return { color, width, style, ...(dash ? { dash } : {}) };
}

/** A link of a page, with the original words it lies on. */
export interface PageLink {
  /** pdf.js's annotation ID, when read from an annotation layer. */
  id?: string;
  rect: Rect;
  dest?: string | unknown[];
  url?: string;
  /** The words under the link, as far as whole words go: 38, 2, D. */
  text: string;
  /** The label in it: the number or letter a reference is known by. */
  label: string;
  /** The page's text just before the label, and just after it. */
  pre: string;
  post: string;
  /** The box the original draws around it, if any. */
  box?: LinkBox;
  /** The ink colour of the original link's text: "#rrggbb" for coloured links
   * (hyperref colorlinks), "" when the original link text is plain ink (e.g.
   * black / hidelinks), or undefined when glyph colours were not read. */
  color?: string;
  /** The 1-based page this link originated from, when pooled across pages. */
  page?: number;
}

/** Result of filtering cross-page bleed pseudo-annotations on a page. */
export interface BleedFilterResult {
  links: PageLink[];
  dropped: PageLink[];
}

/** The text of a page with what draws it, to read the words under links. */
interface LinkPage {
  /** pdf.js's viewport transform at scale 1. */
  viewportTransform: number[];
  items: TextItem[];
  /** The glyph widths, in thousandths of an em, of each font by character
   * code (pdf.js's font.widths). Without them a guess is made. */
  widths?: Record<string, Record<number, number> | undefined>;
}

/** A label: a number, a letter, or both, with dots in it (2, 38, D, C.9, 2.1). */
const LABEL = /[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*/g;

/** toRect turns a rect in PDF space into top-left page units. */
export function toRect(t: number[], r: number[]): Rect {
  const [x1, y1] = apply(t, r[0]!, r[1]!);
  const [x2, y2] = apply(t, r[2]!, r[3]!);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

/** The characters GUESSED has widths for, and the widths, in hundredths
 * of an em: the mean of Times' and Computer Modern's, the faces papers
 * are mostly set in. */
const GUESSED = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.,;:()[]-/!?'%&+=*@";
const GUESSES = [
  47, 53, 44, 53, 44, 32, 50, 53, 28, 29, 51, 28, 81, 53, 50, 53, 51, 36, 39, 33, 53, 51, 72, 51, 51, 44,
  74, 69, 69, 74, 65, 60, 75, 74, 35, 45, 75, 62, 90, 74, 75, 62, 75, 70, 56, 67, 74, 74, 99, 74, 74, 61,
  26, 26, 28, 28, 36, 36, 31, 31, 33, 39, 31, 46, 31, 83, 78, 67, 67, 50, 85,
];

/** Widths, in ems, of what fonts without widths are guessed to have: a
 * composite font's, whose widths go by CID, or a Type 3 font's. A guess
 * off by a little at each glyph is off by a word far into a line, so
 * each character has its own. */
export const guess = (ch: string) => {
  const k = GUESSED.indexOf(ch);
  return k >= 0 ? GUESSES[k]! / 100 : /[0-9]/.test(ch) ? 0.5 : ch.codePointAt(0)! > 0x2e80 ? 1 : 0.5;
};

interface Glyphs {
  /** The page's text, the items one after the other. */
  text: string;
  /** For each character: its left and right edges, its baseline and its
   * size, in top-left page units. NaN where nothing is drawn. */
  x0: number[];
  x1: number[];
  base: number[];
  size: number[];
  /** For each character: its original ink colour ("#rrggbb", or "" if unknown). */
  color: string[];
  /** True when at least one text item carried ink colour metadata. */
  hasColor: boolean;
}

/** glyphs places each character of a page's text, from its item's
 * position and width and the widths of the font's glyphs. pdf.js puts the
 * spaces between words where it finds gaps, so a justified line's extra
 * space goes to its spaces. */
function glyphs(page: LinkPage): Glyphs {
  const g: Glyphs = { text: "", x0: [], x1: [], base: [], size: [], color: [], hasColor: false };
  const t = page.viewportTransform;
  const push = (s: string, x0: number, x1: number, base: number, size: number, color = "") => {
    g.text += s;
    for (let k = 0; k < s.length; k++) g.x0.push(x0), g.x1.push(x1), g.base.push(base), g.size.push(size), g.color.push(color);
  };
  for (const it of page.items) {
    if (it.color !== undefined) g.hasColor = true;
    const s = it.str;
    const m = it.transform;
    const [ox, oy] = apply(t, m[4]!, m[5]!);
    // The text runs left to right on the page as shown: its direction in
    // page units, and its size.
    const [ex, ey] = apply(t, m[4]! + m[0]!, m[5]! + m[1]!);
    const [ux, uy] = apply(t, m[4]! + m[2]!, m[5]! + m[3]!);
    const hscale = Math.hypot(ex - ox, ey - oy);
    const size = Math.hypot(ux - ox, uy - oy);
    if (!s || !(hscale > 0) || Math.abs(ey - oy) > 0.01 * hscale || ex < ox) {
      push(s, NaN, NaN, NaN, NaN);
      if (it.hasEOL) push(" ", NaN, NaN, NaN, NaN);
      continue;
    }
    const widths = page.widths?.[it.fontName];
    const chars = [...s];
    const em = chars.map((ch) => {
      const w = ch.length === 1 && ch.charCodeAt(0) < 0x7f ? widths?.[ch.charCodeAt(0)] : undefined;
      return w ? w / 1000 : guess(ch);
    });
    // What each character takes at the item's size, spaces a guess.
    const natural = chars.map((ch, k) => (ch === " " ? 0.25 : em[k]!) * hscale);
    const spaces = chars.filter((ch) => ch === " ").length;
    const ink = natural.reduce((sum, w, k) => sum + (chars[k] === " " ? 0 : w), 0);
    const width = it.width * (hscale / Math.hypot(m[0]!, m[1]!));
    // Spaces take what the glyphs leave, unless that is implausible: then
    // every character stretches alike.
    const gap = spaces ? (width - ink) / spaces : -1;
    const fit = gap >= 0 && gap < 1.5 * hscale;
    const k = width / Math.max(1e-6, ink + spaces * 0.25 * hscale);
    let x = ox;
    let cu = 0;
    chars.forEach((ch, i) => {
      const w = fit ? (ch === " " ? gap : natural[i]!) : natural[i]! * k;
      const col = Array.isArray(it.color) ? (it.color[cu] ?? "") : typeof it.color === "string" ? it.color : "";
      push(ch, x, x + w, oy, size, col);
      x += w;
      cu += ch.length;
    });
    if (it.hasEOL) push(" ", NaN, NaN, NaN, NaN);
  }
  return g;
}

/** anchorLinks finds the words under a page's links, internal ones and
 * URLs; other links, such as named actions, are left out. */
export function anchorLinks(page: LinkPage, sources: LinkSource[]): PageLink[] {
  const g = glyphs(page);
  const tokens = [...g.text.matchAll(LABEL)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const out: PageLink[] = [];
  for (const src of sources) {
    const dest = src.dest ?? undefined;
    const url = src.url ?? undefined;
    if (!dest && !url) continue;
    const rect = toRect(page.viewportTransform, src.rect);
    // The characters in the rect: on its line, and centred inside it.
    const inside = (k: number) => {
      const size = g.size[k]!;
      if (!(size > 0)) return false;
      const top = g.base[k]! - 0.75 * size;
      const bottom = g.base[k]! + 0.2 * size;
      const v = Math.min(bottom, rect.y + rect.h) - Math.max(top, rect.y);
      const c = (g.x0[k]! + g.x1[k]!) / 2;
      return v > 0.4 * Math.min(bottom - top, rect.h) && c >= rect.x - 0.5 && c <= rect.x + rect.w + 0.5;
    };
    let start = -1;
    let end = -1;
    for (let k = 0; k < g.text.length; k++) {
      if (!inside(k)) continue;
      if (start < 0) start = k;
      end = k + 1;
    }
    const box = linkBox(src);
    const link: PageLink = {
      rect,
      text: "",
      label: "",
      pre: "",
      post: "",
      ...(src.id ? { id: src.id } : {}),
      ...(dest ? { dest } : {}),
      ...(url ? { url } : {}),
      ...(box ? { box } : {}),
    };
    out.push(link);
    if (start < 0) continue;
    // The label: the first word the rect covers most of, or else the one
    // it covers most of all; and the words cut at the rect's edges whole.
    // A word that fits in the rect comes first: a link lies on whole words,
    // so where glyphs placed by a guess at their widths put some of Figure
    // in the rect of the 2 after it, the 2 is the label.
    type Token = (typeof tokens)[number];
    const covered = (tk: Token) => Math.max(0, Math.min(g.x1[tk.end - 1]!, rect.x + rect.w) - Math.max(g.x0[tk.start]!, rect.x));
    const width = (tk: Token) => g.x1[tk.end - 1]! - g.x0[tk.start]!;
    const part = (tk: Token) => covered(tk) / Math.max(1e-6, width(tk));
    const size = g.size[start]!;
    const fits = (tk: Token) => width(tk) <= rect.w + 0.25 * size;
    const near = tokens.filter((tk) => tk.end > start && tk.start < end);
    // Such glyphs may put no word's middle in the rect at all, only the dot
    // of (Fig. 8): then the word that fits on its line nearest to it, if
    // less than an em away.
    if (!near.length) {
      const mid = rect.x + rect.w / 2;
      const off = (tk: Token) =>
        !fits(tk) || Math.abs(g.base[tk.start]! - g.base[start]!) > 0.3 * size ? Infinity : Math.max(0, g.x0[tk.start]! - mid, mid - g.x1[tk.end - 1]!);
      const best = tokens.reduce<Token | undefined>((a, tk) => (off(tk) < (a ? off(a) : size) ? tk : a), undefined);
      if (best) near.push(best);
    }
    const most = (list: Token[]) => list.find((tk) => part(tk) >= 0.5) ?? list.reduce<Token | undefined>((a, tk) => (!a || covered(tk) > covered(a) ? tk : a), undefined);
    const label = most(near.filter(fits)) ?? most(near);
    const first = near[0];
    const last = near[near.length - 1];
    if (first && first.start < start) start = first.start;
    if (last && last.end > end) end = last.end;
    link.text = g.text.slice(start, end).trim();
    const from = label?.start ?? start;
    const to = label?.end ?? end;
    link.label = label ? g.text.slice(label.start, label.end) : "";
    // Enough to see the brackets around a long list of citations.
    link.pre = g.text.slice(Math.max(0, from - 200), from);
    link.post = g.text.slice(to, to + 200);
    if (g.hasColor) {
      const pickInk = (lo: number, hi: number, onlyInside: boolean, alnum: boolean): string | undefined => {
        const counts = new Map<string, number>();
        for (let k = lo; k < hi; k++) {
          if (onlyInside && !inside(k)) continue;
          const ch = g.text[k]!;
          if (alnum ? !/[A-Za-z0-9]/.test(ch) : /\s/.test(ch)) continue;
          const c = g.color[k];
          if (!c) continue;
          counts.set(c, (counts.get(c) ?? 0) + 1);
        }
        let best: string | undefined;
        let bestN = 0;
        for (const [c, n] of counts) {
          if (n > bestN || (n === bestN && best !== undefined && plainInk(best) && !plainInk(c))) {
            best = c;
            bestN = n;
          }
        }
        return best;
      };
      const ink =
        (label ? pickInk(from, to, true, false) ?? pickInk(from, to, false, false) : undefined) ??
        pickInk(start, end, true, true) ??
        pickInk(start, end, true, false);
      if (ink) link.color = plainInk(ink) ? "" : ink.toLowerCase();
    }
  }
  return out;
}

/** linksIn returns the links of a page whose middle lies in a block.
 * Wide cite.* links that significantly exceed the block's own width are
 * excluded so cross-page bleed annotations never bind to narrow blocks. */
export function linksIn(b: Box, links: readonly PageLink[]): PageLink[] {
  return links.filter((l) => {
    if (isCite(l) && b.w > 0 && l.rect.w > Math.max(b.w * 1.4, b.w + 8)) return false;
    const cx = l.rect.x + l.rect.w / 2;
    const cy = l.rect.y + l.rect.h / 2;
    return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
  });
}

function isDegenerateInternalLink(l: PageLink, pageW: number, pageH: number): boolean {
  if (l.url) return false;
  const { x, y, w, h } = l.rect;
  if (w <= 2 || h <= 2.5) return true;
  if (x + w <= 2 || y + h <= 2) return true;
  if (pageW > 0 && x >= pageW - 2) return true;
  if (pageH > 0 && y >= pageH - 2) return true;
  return false;
}

function estimateTextSpan(links: readonly PageLink[], pageW: number, pageH: number): number {
  if (!(pageW > 0)) return 0;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const l of links) {
    if (isDegenerateInternalLink(l, pageW, pageH)) continue;
    // Ignore vertical margin stamps (e.g. arXiv sidebar) when estimating body text width.
    if (l.rect.x < 0.05 * pageW || l.rect.x + l.rect.w > 0.95 * pageW) continue;
    if (l.rect.x < minX) minX = l.rect.x;
    if (l.rect.x + l.rect.w > maxX) maxX = l.rect.x + l.rect.w;
  }
  const span = maxX > minX ? maxX - minX : 0;
  return span >= 0.45 * pageW ? span : 0.72 * pageW;
}

/** filterBleedLinks identifies and drops pdfTeX / hyperref cross-page link
 * bleed pseudo-annotations (off-page or degenerate tiny internal rects, and
 * wide non-citation cite.* rects bleeding over footnotes, page numbers or
 * running headers), while preserving legitimate full-width TOC, heading and
 * URL links as well as normal multi-word citations. */
export function filterBleedLinks(links: readonly PageLink[], pageW: number, pageH: number): BleedFilterResult {
  if (!links.length) return { links: [], dropped: [] };
  const degenerate = new Set<PageLink>();
  for (const l of links) {
    if (isDegenerateInternalLink(l, pageW, pageH)) degenerate.add(l);
  }
  const textSpan = estimateTextSpan(links, pageW, pageH);
  const compactByDest = new Map<string, PageLink[]>();
  if (textSpan > 0) {
    for (const l of links) {
      if (degenerate.has(l) || !isCite(l) || typeof l.dest !== "string") continue;
      if (l.rect.w < 0.35 * textSpan) {
        const list = compactByDest.get(l.dest) ?? [];
        list.push(l);
        compactByDest.set(l.dest, list);
      }
    }
  }
  const kept: PageLink[] = [];
  const dropped: PageLink[] = [];
  for (const l of links) {
    if (degenerate.has(l)) {
      dropped.push(l);
      continue;
    }
    if (isCite(l) && textSpan > 0) {
      const anchor = anchorOf(l);
      if (anchor?.kind !== "cite") {
        const inMarginBand = pageH > 0 && (l.rect.y >= 0.72 * pageH || l.rect.y + l.rect.h <= 0.15 * pageH);
        const siblings = typeof l.dest === "string" ? compactByDest.get(l.dest) : undefined;
        const hasCompactSibling = !!siblings?.some((o) => o !== l);
        const wideSpan = l.rect.w >= 0.55 * textSpan;
        const wideColumn = pageW > 0 && l.rect.w >= 0.35 * pageW;
        if (
          (wideSpan && (inMarginBand || hasCompactSibling || l.rect.w >= 0.75 * textSpan)) ||
          (wideColumn && inMarginBand && hasCompactSibling)
        ) {
          dropped.push(l);
          continue;
        }
      }
    }
    kept.push(l);
  }
  return { links: kept, dropped };
}

// ---------------------------------------------------------- what they are

/** What the words before a label call what it refers to, and what the
 * translation calls it. */
const KINDS: { kind: string; en: RegExp; zh: string[] }[] = [
  { kind: "figure", en: /figures?|figs?\./, zh: ["图"] },
  { kind: "table", en: /tables?|tabs?\./, zh: ["表"] },
  { kind: "section", en: /sections?|secs?\.|§/, zh: [] },
  { kind: "appendix", en: /appendix|appendices|apps?\./, zh: ["附录"] },
  { kind: "definition", en: /definitions?|defs?\./, zh: ["定义"] },
  { kind: "theorem", en: /theorems?|thms?\./, zh: ["定理"] },
  { kind: "lemma", en: /lemmas?|lemmata/, zh: ["引理"] },
  { kind: "corollary", en: /corollary|corollaries|cors?\./, zh: ["推论"] },
  { kind: "proposition", en: /propositions?|props?\./, zh: ["命题"] },
  { kind: "remark", en: /remarks?/, zh: ["注记", "备注", "注"] },
  { kind: "assumption", en: /assumptions?/, zh: ["假设"] },
  { kind: "example", en: /examples?/, zh: ["示例", "例"] },
  { kind: "algorithm", en: /algorithms?|algs?\./, zh: ["算法"] },
  { kind: "equation", en: /equations?|eqns?\.|eqs?\./, zh: ["公式", "方程", "等式", "式"] },
  { kind: "line", en: /lines?/, zh: [] },
];

/** Between the labels of a list: Figures 2, 3 and 4. */
const EN_SEP = String.raw`\s*(?:,|and|&|or|to|–|-)\s*`;
const EN_LIST = String.raw`(?:\(?[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\)?(?:\([a-z]\))?${EN_SEP})*`;

/** Destinations LaTeX names for what is not a citation. */
const NOT_CITE = /^(?:figure|table|section|subsection|subsubsection|paragraph|appendix|chapter|equation|theorem|algorithm|lstlisting|Item|page|Hfootnote)\./i;

interface Anchor {
  kind: string;
  label: string;
  /** The label follows others of a list: the 3 of Figures 2 and 3. */
  listed?: boolean;
  /** A citation by its authors and year, Carion et al. (2025): who, as
   * names() puts them ("Carion et al"), and the year with its letter
   * ("2025", "2024b"; "" for none). */
  author?: string;
  year?: string;
}

// ------------------------------------------------ author–year citations

/** Latin letters, which the names of a citation are written in, in the
 * original and in a translation alike. */
const LAT = String.raw`A-Za-zÀ-ɏ`;
/** A name: a capitalised word (Carion, O'Neil, CaP-X), after any of the
 * lowercase particles some names start with (van der Waals). */
const CAP = String.raw`[A-ZÀ-Þ][${LAT}'’]*(?:-[${LAT}]+)*(?![${LAT}\d])`;
const NAME = String.raw`(?:(?:van|von|der|den|de|di|da|du|del|la|le|dos|das)\s+)*${CAP}`;
const ETAL = String.raw`\s*(?:et\s*al\.?|等人?)`;
const LIST_AND = String.raw`\s*[,，、]?\s*(?:\band\b|&|和|与|及)\s*`;
/** Who a citation names: one author and others, Carion et al., Carion
 * 等人; two or more authors, Smith and Jones, Kim, Finn, and Liang,
 * Kim、Finn 和 Liang; or a name of up to four words, Liang, Qwen Team,
 * Franka Robotics GmbH, Qwen 团队. */
const WHO = String.raw`${NAME}${ETAL}|${NAME}(?:\s*[,，、]\s*${NAME}){0,6}${LIST_AND}${NAME}(?:${ETAL})?|${NAME}(?:\s+${CAP}){0,3}(?:\s*团队)?`;
/** A year, with its letter if the authors have two that year (2025a), and
 * 年 if a translation adds it. */
const YEAR = String.raw`(?:1[89]|20)\d{2}[a-z]?(?![${LAT}\d])(?:\s*年)?`;
/** The years of one author: 2023, 2024; 2024b,a; 2026c;b. */
const YEARS = String.raw`${YEAR}(?:\s*[,，、;；]\s*(?:${YEAR}|[a-z](?![${LAT}\d])))*`;
/** A citation by its authors and years, Carion et al. (2025), (Carion et
 * al., 2025; Yao et al., 2023) or AAAI/Chicago-style without a comma
 * (Ma et al. 2025; Kim, Finn, and Liang 2025), the years ending with the
 * brackets, or where the next citation starts; or by its authors alone,
 * Hua et al., where the reference has no year. */
const AUTHOR_YEAR = new RegExp(
  String.raw`(?<![${LAT}\d'’\-])(?:(${WHO})(\s*[(（]\s*|\s*[,，]\s*|\s+|(?<=[等人队])\s*)(${YEARS})(?=\s*(?:[)）;；\]］]|[,，、]\s*[A-Z]))|(${NAME}${ETAL}))`,
  "g",
);

/** Who a citation names, the same in the original and a translation:
 * 等人 and et al. alike, 和 and and, 团队 and Team, with or without an
 * Oxford comma. */
const names = (s: string) =>
  s
    .replace(/\s*(?:et\s*al\.?|等人?)/g, " et al")
    .replace(/\s*[,，、]?\s*(?:\band\b|&|和|与|及)\s*/g, " & ")
    .replace(/\s*[,，、]\s*/g, ", ")
    .replace(/\s*团队/g, " Team")
    .replace(/\s+/g, " ")
    .trim();

/** A citation by authors and years in a text. */
interface Cited {
  /** Where its names are, and who they are (names()). */
  start: number;
  whoEnd: number;
  who: string;
  /** Each year, with its letter (a bare letter, the a of 2024b,a, takes
   * the year before it), and where it is. */
  years: { year: string; start: number; end: number }[];
  /** Where it ends: past the bracket that closes its years, if a bracket
   * opened them. */
  end: number;
}

/** citations finds the citations by authors and years in a text. */
function citations(s: string): Cited[] {
  const out: Cited[] = [];
  for (const m of s.matchAll(AUTHOR_YEAR)) {
    const who = m[1] ?? m[4]!;
    const c: Cited = { start: m.index, whoEnd: m.index + who.length, who: names(who), years: [], end: m.index + m[0].length };
    if (m[3] !== undefined) {
      const at = m.index + m[1]!.length + m[2]!.length;
      let last = "";
      for (const y of m[3].matchAll(/((?:1[89]|20)\d{2})?([a-z]?)(?:\s*年)?/g)) {
        if (!y[0]) continue;
        if (y[1]) last = y[1];
        c.years.push({ year: (y[1] ?? last) + y[2], start: at + y.index, end: at + y.index + y[0].length });
      }
      const close = /^\s*[)）]/.exec(s.slice(c.end));
      if (/[(（]/.test(m[2]!) && close) c.end += close[0].length;
    }
    out.push(c);
  }
  return out;
}

/** whoAt finds where who starts in the names of c, which may name more
 * (MuJoCo Todorov for Todorov): the start of a word from which the names
 * are who, or -1. */
function whoAt(s: string, c: Cited, who: string): number {
  const raw = s.slice(c.start, c.whoEnd);
  for (const w of raw.matchAll(new RegExp(String.raw`(?<![${LAT}'’\-])[${LAT}]`, "g"))) if (names(raw.slice(w.index)) === who) return c.start + w.index;
  return -1;
}

/** authorYearDetail tells which citation by authors and years a link lies on,
 * and whether it lies on the year part rather than the author names part. */
function authorYearDetail(l: PageLink): { anchor: Anchor; onYear: boolean } | null {
  if (!l.label) return null;
  // Rejoin soft line-break hyphens inside author names: Intelli- gence, Fragki- adaki.
  const joinHyphen = (s: string) => s.replace(/([A-Za-zÀ-ɏ])- ([a-zß-ÿ])/g, "$1$2");
  let pre = joinHyphen(l.pre);
  let post = joinHyphen(l.post);
  if (/[A-Za-zÀ-ɏ]- $/.test(pre) && /^[a-zß-ÿ]/.test(l.label)) pre = pre.slice(0, -2);
  if (/[A-Za-zÀ-ɏ]$/.test(l.label) && /^- [a-zß-ÿ]/.test(post)) post = post.slice(2);
  const ctx = pre + l.label + post;
  const at = pre.length;
  for (const c of citations(ctx)) {
    if (at < c.start || at >= c.end) continue;
    let who = c.who;
    let year: string | undefined;
    let onYear = false;
    if (at < c.whoEnd) {
      year = c.years[0]?.year ?? "";
      // On a name after the first of them: the names start there, Todorov
      // of MuJoCo Todorov (2012), the words before it are not the link's.
      const rest = names(ctx.slice(at, c.whoEnd));
      if (at > c.start && /^[A-ZÀ-Þ]/.test(l.label) && rest) who = rest;
    } else {
      onYear = true;
      year = c.years.find((y) => at >= y.start && at < y.end)?.year;
    }
    if (year === undefined) return null;
    return { anchor: { kind: "cite", label: `${who} (${year})`, author: who, year }, onYear };
  }
  return null;
}

/** authorYear tells which citation by authors and years a link lies on,
 * from the page's text around it: a link on the names goes with the first
 * year, one on a year with that year. Null if it lies on none. */
function authorYear(l: PageLink): Anchor | null {
  return authorYearDetail(l)?.anchor ?? null;
}

/** Citations' and footnotes' names, to tell their links apart. */
const isCite = (l: PageLink) => typeof l.dest === "string" && /^cite\./.test(l.dest);
const isFootnote = (l: PageLink) => typeof l.dest === "string" && /^Hfootnote(?:\.|$)/i.test(l.dest);

/** anchorOf tells what a link's words are, or null if it cannot tell
 * well enough to find them in a translation. */
export function anchorOf(l: PageLink): Anchor | null {
  if (l.url) return { kind: "url", label: l.url };
  // A citation by its authors and years, which hyperref links in two
  // parts or more: the names, Carion et al, and the year, (2025.
  if (isCite(l)) {
    const a = authorYear(l);
    if (a) return a;
  }
  // A footnote's mark, by the number hyperref names its destination for:
  // the mark's own glyphs run on into the word before it (problem1).
  if (typeof l.dest === "string" && /^Hfootnote/.test(l.dest)) {
    const n = /^Hfootnote\.(\d+)$/.exec(l.dest)?.[1];
    return n ? { kind: "footnote", label: n } : null;
  }
  if (l.label) {
    // Words broken across lines: Ta- ble 6.
    const pre = l.pre.replace(/([a-z])- ([a-z])/g, "$1$2");
    for (const k of KINDS) {
      const m = new RegExp(String.raw`(?:^|[^A-Za-z])(?:${k.en.source})\s*(${EN_LIST})\(?$`, "i").exec(pre);
      if (m) return { kind: k.kind, label: l.label, ...(m[1] ? { listed: true } : {}) };
    }
    // In brackets: a citation, [38] or one of [1, 2, 3, 4], unless its
    // destination is named for something else.
    const named = typeof l.dest === "string" && NOT_CITE.test(l.dest);
    if (!named && /\[[^[\]]*$/.test(l.pre) && /^[^[\]]*\]/.test(l.post)) return { kind: "cite", label: l.label };
    // An equation by its number alone: (1).
    if (typeof l.dest === "string" && /^equation\./.test(l.dest) && /\($/.test(pre) && /^\)/.test(l.post)) return { kind: "eqref", label: l.label };
  }
  // Words a translation keeps as they are, such as a model's name.
  if ([...l.text].length >= 3 && /[A-Za-z]/.test(l.text) && /^[\w.\-/]+$/.test(l.text)) return { kind: "text", label: l.text };
  return null;
}

// ---------------------------------------------------- in the translation

/** A stretch of a translation that a link of its block goes on: from
 * start to end, in the translation's own text, markup and all. */
interface LinkSpan {
  start: number;
  end: number;
  /** The link's index in the block's links. */
  link: number;
}

const TAG = /<\/?(?:[biu]|code)>|<c=#[0-9a-fA-F]{6}>|<\/c>/g;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Nothing of a label may go on after it: 2 is not 21, nor 2.1. */
const END = String.raw`(?![A-Za-z0-9]|\.[A-Za-z0-9])`;
const ZH_SEP = String.raw`\s*(?:,|，|、|和|与|及|以及|或|至|到|–|-|~|～)\s*`;
const ZH_LIST = String.raw`(?:[(（]?[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*[)）]?(?:[(（][a-z][)）])?${ZH_SEP})+`;

/** Unicode's superscript digits, 0 to 9. */
const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/** footnoteMarks finds a footnote's mark n in a translation: a formula
 * that is nothing but the superscript, $^{1}$ or $^1$, whole; or the
 * number in superscript digits, ¹, outside formulas. No other formula is
 * ever linked. plain is the text with its formulas blanked. */
function footnoteMarks(text: string, plain: string, n: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const only = new RegExp(String.raw`^\s*(?:\{\s*\})?\^\s*(?:\{\s*${n}\s*\}|${n})\s*$`);
  for (const m of text.matchAll(INLINE_MATH)) if (only.test(m[0].slice(1, -1))) out.push({ start: m.index, end: m.index + m[0].length });
  const sup = [...n].map((d) => SUP[Number(d)]).join("");
  for (const m of plain.matchAll(new RegExp(`(?<![${SUP}])${sup}(?![${SUP}])`, "g"))) out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}

/** spans finds where an anchor's words are in a translation, as the
 * translation shows them: [38] as it is, Figure 2 as 图 2, Section 3 as
 * 第 3 节, a URL as it is, a footnote's mark as its superscript. plain is
 * the translation with its formulas and tags blanked, text as it is. */
function find(plain: string, a: Anchor, text: string, urlPlain = plain): { start: number; end: number }[] {
  // All the matches of re; or, with label, the label alone, which re
  // captures last, at the end of what it matches.
  const all = (re: RegExp, label = false) =>
    [...plain.matchAll(re)].map((m) => {
      const end = m.index + m[0].length;
      return { start: label ? end - m[m.length - 1]!.length : m.index, end };
    });
  const L = esc(a.label);
  if (a.kind === "footnote") return footnoteMarks(text, plain, a.label);
  if (a.kind === "cite" && a.author !== undefined) {
    // The whole citation, names and year, Carion 等人（2025）; of one with
    // more years, Huang 等 (2023, 2024), the names with the first year, and
    // a later year alone. The names may follow other capitalised words,
    // which are not the link's: Todorov (2012) of MuJoCo Todorov (2012).
    const out: { start: number; end: number }[] = [];
    for (const c of citations(plain)) {
      const k = a.year ? c.years.findIndex((y) => y.year === a.year) : c.years.length ? -1 : 0;
      const start = whoAt(plain, c, a.author);
      if (k < 0 || start < 0) continue;
      const y = c.years[k];
      const last = !y || k === c.years.length - 1;
      out.push({ start: k === 0 ? start : y!.start, end: last ? c.end : y!.end });
    }
    return out;
  }
  if (a.kind === "cite") {
    const out: { start: number; end: number }[] = [];
    for (const m of plain.matchAll(/[[［]([^[\]［］\n]{1,400})[\]］]/g)) {
      for (const t of m[1]!.matchAll(LABEL)) {
        if (t[0] !== a.label) continue;
        const start = m.index + 1 + t.index;
        out.push({ start, end: start + t[0].length });
      }
    }
    return out;
  }
  if (a.kind === "url") {
    // An address as the page shows it: without its scheme; a mail one
    // whole, not the end of another (a@x.org of ba@x.org). Search urlPlain
    // so URLs inside <code>…</code> match at their exact offsets while tags
    // and non-code formulas remain masked.
    const mail = /^mailto:/i.test(a.label);
    const bare = mail ? a.label.replace(/^mailto:/i, "") : a.label.replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
    if (bare) {
      const re = new RegExp(String.raw`${mail ? String.raw`(?<![\w.%+-])(?:mailto:)?` : "(?:[a-z]+://)?"}${esc(bare)}/?`, "gi");
      const found = [...urlPlain.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
      if (found.length) return found;
    }
    // A part of the URL: what a line break left of it in the paragraph.
    return [...urlPlain.matchAll(/(?:https?:(?:\/\/)?|www\.)[^\s\u0001<>"'，。；、）」】]*/gi)]
      .filter((m) => {
        const t = m[0].replace(/[.,;:)\]]+$/, (p) => (/^https?:$/i.test(m[0]) ? p : ""));
        return t.length >= 6 && a.label.toLowerCase().startsWith(t.toLowerCase());
      })
      .map((m) => ({ start: m.index, end: m.index + m[0].length }));
  }
  if (a.kind === "text") return all(new RegExp(String.raw`(?<![A-Za-z0-9])${L}${END}`, "g"));
  if (a.kind === "eqref") return all(new RegExp(String.raw`[(（]${L}[)）]`, "g"));
  // A label of a list, the 3 of 图 2 和 3, or one named again, 图 2 和图 3.
  const listed = (words: string) => (a.listed ? all(new RegExp(String.raw`(?:${words})\s*${ZH_LIST}(${L})${END}`, "g"), true) : []);
  if (a.kind === "section" || a.kind === "line") {
    // 第 3 节, 3 节, 节 3; 第 10 行, 行 10.
    const unit = a.kind === "section" ? "节|章|部分" : "行";
    const before = a.kind === "section" ? "章节|小节|节|§" : "行";
    return [
      ...all(new RegExp(String.raw`第\s*${L}${END}\s*(?:${unit})`, "g")),
      ...all(new RegExp(String.raw`(?<![A-Za-z0-9.第]\s*)${L}${END}\s*(?:${unit})`, "g")),
      ...all(new RegExp(String.raw`(?:${before})\s*${L}${END}`, "g")),
      ...listed("第"),
      ...listed(before),
    ];
  }
  const k = KINDS.find((k) => k.kind === a.kind);
  if (!k) return [];
  const words = k.zh.map(esc).join("|");
  // A label in brackets keeps them: 式 (3), 式（3）.
  return [...all(new RegExp(String.raw`(?:${words})\s*(?:[(（]${L}[)）]|${L}${END})`, "g")), ...listed(words)];
}

/** targetOf names where a link goes, to tell links apart. */
const targetOf = (l: PageLink) => (l.url ? `url:${l.url}` : `dest:${JSON.stringify(l.dest)}`);

/** How much of a block's words a link must lie on for the whole of its
 * translation to be the link's words: a line of a table of contents, a
 * title. */
const WHOLE = 0.6;

/** The letters and digits of a text, without its markup and formulas. */
const letters = (s: string) => s.replace(INLINE_MATH, "").replace(TAG, "").replace(/[^\p{L}\p{N}]/gu, "");

/** matchLinks finds the words of a translation that a block's links go on.
 * Links are told apart by what their words are: a citation by its number,
 * a figure by its number, and so on. Every place a translation names what
 * one link or several links to one target name gets that target; where
 * links with one label go to different targets, the places get them in
 * order, if there are as many. A link on most of the words of the block,
 * source (its original text), that nothing else finds goes on the whole
 * translation, if no other link is in it. Anything else is left unlinked:
 * no link ever goes on the wrong words. */
const anchorKey = (a: Anchor) => `${a.kind}\n${a.label}\n${a.listed ? 1 : 0}`;

export function matchLinks(text: string, links: readonly PageLink[], source?: string): LinkSpan[] {
  if (!links.length) return [];
  // Formulas and tags are never linked, nor linked across: they become
  // blanks of their length, so that places stay those of the text.
  const blank = (m: string) => "\u0001".repeat(m.length);
  const plain = matchingText(text, blank);
  const urlPlain = matchingText(text, blank, true);
  const details = links.map((l) => (isCite(l) ? authorYearDetail(l) : null));
  const anchors = links.map((l, i) => details[i]?.anchor ?? anchorOf(l));
  // The links of a citation by authors and year are one: its names' and
  // its year's, to one target. For each (target, year), the longest names
  // link defines where the names start: a year link whose names ran back
  // onto prose before the names link (In Smith (2020), However, Smith and
  // Jones (2020)) trims to it, while a continuation names link on a broken
  // line (Finn, and Liang of Kim, Finn, and Liang) expands to it.
  const hasAuthorSuffix = (full: string, part: string) =>
    part.length < full.length &&
    (full.endsWith(" " + part) || full.endsWith(", " + part) || full.endsWith(" & " + part));
  anchors.forEach((a, i) => {
    if (a?.author === undefined) return;
    const tgt = targetOf(links[i]!);
    let longestName: Anchor | undefined;
    for (const [j, b] of anchors.entries()) {
      if (b?.author === undefined || details[j]?.onYear || b.year !== a.year || targetOf(links[j]!) !== tgt) continue;
      if (!longestName || b.author.length > longestName.author!.length) longestName = b;
    }
    if (!longestName || longestName.author === a.author) return;
    if (details[i]?.onYear && hasAuthorSuffix(a.author, longestName.author!)) anchors[i] = longestName;
    else if (!details[i]?.onYear && hasAuthorSuffix(longestName.author!, a.author)) anchors[i] = longestName;
  });
  const groups = new Map<string, { anchor: Anchor; links: number[] }>();
  links.forEach((_l, i) => {
    const a = anchors[i];
    if (!a) return;
    const key = anchorKey(a);
    const g = groups.get(key) ?? { anchor: a, links: [] };
    g.links.push(i);
    groups.set(key, g);
  });
  const spans: LinkSpan[] = [];
  for (const g of groups.values()) {
    const places = find(plain, g.anchor, text, urlPlain).sort((a, b) => a.start - b.start);
    if (!places.length) continue;
    const one = new Set(g.links.map((i) => targetOf(links[i]!))).size === 1;
    const pick = g.links.find((i) => links[i]!.box || links[i]!.color !== undefined) ?? g.links[0]!;
    if (one) for (const p of places) spans.push({ ...p, link: pick });
    else if (places.length === g.links.length) places.forEach((p, n) => spans.push({ ...p, link: g.links[n]! }));
    else {
      const runs = g.links.filter((idx, k) => k === 0 || targetOf(links[idx]!) !== targetOf(links[g.links[k - 1]!]!));
      if (places.length === runs.length) places.forEach((p, n) => spans.push({ ...p, link: runs[n]! }));
    }
  }
  if (!spans.length && source) {
    const all = letters(source).length;
    const whole = links.findIndex((l) => !isCite(l) && !isFootnote(l) && all > 0 && letters(l.text).length >= WHOLE * all);
    const start = text.length - text.trimStart().length;
    const end = text.trimEnd().length;
    if (whole >= 0 && end > start) spans.push({ start, end, link: whole });
  }
  // No two links on the same words: the first, then the longer, wins.
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: LinkSpan[] = [];
  for (const s of spans) if (!out.length || s.start >= out[out.length - 1]!.end) out.push(s);
  return out;
}

/** One block of a multi-block paragraph chain, with its page's links. */
export interface ParagraphBlockInput {
  block: Box & { page?: number; text?: string };
  links: readonly PageLink[];
}

function patchCrossBreakLink(l: PageLink, curText: string, prevText: string, nextText: string): PageLink {
  const existing = isCite(l) && l.label ? authorYear(l) : null;
  if (!isCite(l) || !l.label || existing?.year) return l;
  const better = (cand: PageLink) => {
    const a = authorYear(cand);
    return !!a && (!existing || !!a.year);
  };
  if (nextText) {
    const nextHead = nextText.slice(0, 120);
    const winStart = Math.max(0, curText.length - 80);
    const win = curText.slice(winStart);
    const rel = win.lastIndexOf(l.label);
    if (rel >= 0) {
      const tail = curText.slice(winStart + rel + l.label.length);
      const post = (tail.endsWith("-") ? tail.slice(0, -1) : `${tail} `) + nextHead;
      const cand = { ...l, post };
      if (better(cand)) return cand;
    } else if (!curText) {
      const at = l.text.lastIndexOf(l.label);
      const after = at >= 0 ? l.text.slice(at + l.label.length) : "";
      const cand = { ...l, post: `${after} ${nextHead}` };
      if (better(cand)) return cand;
    }
  }
  if (prevText) {
    const prevTail = prevText.slice(-120);
    const headWin = curText.slice(0, 80);
    const pos = headWin.indexOf(l.label);
    if (pos >= 0) {
      const head = curText.slice(0, pos);
      const pre = (prevTail.endsWith("-") ? prevTail.slice(0, -1) : `${prevTail} `) + head;
      const cand = { ...l, pre };
      if (better(cand)) return cand;
    } else if (!curText) {
      const at = l.text.indexOf(l.label);
      const before = at >= 0 ? l.text.slice(0, at) : "";
      const cand = { ...l, pre: `${prevTail} ${before}` };
      if (better(cand)) return cand;
    }
  }
  return l;
}

/** matchParagraphLinks matches links for one block of a paragraph chain
 * (split across a page or column break via Block.next). It patches broken
 * cross-break cite.* contexts with the adjacent block's text, prefers the
 * block's own links, borrows neighbor blocks' links when the translation
 * pulled citations across the break, and preserves reading order when the
 * same author+year refers to distinct targets in one paragraph. */
export function matchParagraphLinks(
  text: string,
  chain: readonly ParagraphBlockInput[],
  index: number,
  source?: string,
): { links: PageLink[]; spans: LinkSpan[] } {
  const cur = chain[index];
  if (!cur) return { links: [], spans: [] };
  const texts = chain.map((c) => (c.block.text ?? "").replace(TAG, ""));
  const perBlock = chain.map((c, i) => {
    const prevText = i > 0 ? texts[i - 1]! : "";
    const nextText = i + 1 < chain.length ? texts[i + 1]! : "";
    const curText = texts[i]!;
    return linksIn(c.block, c.links).map((raw) => {
      const patched = patchCrossBreakLink(raw, curText, prevText, nextText);
      return c.block.page !== undefined && patched.page === undefined ? { ...patched, page: c.block.page } : patched;
    });
  });
  const own = perBlock[index]!;
  if (chain.length <= 1) return { links: own, spans: matchLinks(text, own, source) };

  const others = perBlock.flatMap((list, i) => (i === index ? [] : list));
  if (!others.length) return { links: own, spans: matchLinks(text, own, source) };

  const links = [...own, ...others];
  const ownSpans = matchLinks(text, own, source);
  const allInOrder = perBlock.flat();
  const indexOfLink = new Map<PageLink, number>();
  links.forEach((l, i) => indexOfLink.set(l, i));
  const chainSpans = matchLinks(text, allInOrder).map((s) => ({
    start: s.start,
    end: s.end,
    link: indexOfLink.get(allInOrder[s.link]!)!,
  }));

  const targetsByKey = new Map<string, Set<string>>();
  for (const l of allInOrder) {
    const a = anchorOf(l);
    if (!a) continue;
    const key = anchorKey(a);
    const set = targetsByKey.get(key) ?? new Set<string>();
    set.add(targetOf(l));
    targetsByKey.set(key, set);
  }

  const merged = ownSpans.map((s) => ({ ...s }));
  for (const cs of chainSpans) {
    const exact = merged.find((ms) => ms.start === cs.start && ms.end === cs.end);
    if (exact) {
      const a = anchorOf(links[cs.link]!);
      const key = a ? anchorKey(a) : "";
      if (key && (targetsByKey.get(key)?.size ?? 0) > 1 && targetOf(links[exact.link]!) !== targetOf(links[cs.link]!)) {
        exact.link = cs.link;
      }
      continue;
    }
    if (!merged.some((ms) => cs.start < ms.end && cs.end > ms.start)) {
      merged.push(cs);
    }
  }
  merged.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: LinkSpan[] = [];
  for (const s of merged) if (!out.length || s.start >= out[out.length - 1]!.end) out.push(s);
  return { links, spans: out };
}

// ---------------------------------------------------- marks in the text

/** Marks put into a translation where its links start and end, for the
 * code that sets it to carry them through its own markup: characters of
 * Unicode's Private Use Area, which no translation has. */
const CLOSE = 0xe000;
const OPEN = 0xe100;
const MARK = /[\uE000-\uEFFF]/;
const MARKS = /[\uE000-\uEFFF]/g;
const PROTECTED = /[\u{F0000}-\u{F0FFF}]/gu;
const protectPUA = (s: string) => s.replace(MARKS, (c) => String.fromCodePoint(0xf0000 + c.charCodeAt(0) - 0xe000));
const restorePUA = (s: string) => s.replace(PROTECTED, (c) => String.fromCharCode(0xe000 + c.codePointAt(0)! - 0xf0000));

/** Masks formulas and tags (and optionally code spans) while preserving source offsets for matching. */
function matchingText(text: string, blank: (s: string) => string, keepCode = false): string {
  const hidden: [number, number][] = [...text.matchAll(/<code>[\s\S]*?<\/code>/g)].map((m) => [m.index, m.index + m[0].length]);
  const covered = (a: number, b: number) => hidden.some(([x, y]) => a < y && b > x);
  let out = text.replace(TAG, blank);
  for (const m of text.matchAll(INLINE_MATH)) {
    if (!covered(m.index, m.index + m[0].length)) out = out.slice(0, m.index) + blank(m[0]) + out.slice(m.index + m[0].length);
  }
  if (!keepCode) {
    for (const [a, b] of hidden) out = out.slice(0, a) + blank(text.slice(a, b)) + out.slice(b);
  }
  return out;
}

/** markLinks puts the marks of spans into a translation. */
export function markLinks(text: string, spans: LinkSpan[]): string {
  const original = text;
  text = protectPUA(text);
  const shift = (i: number) => original.slice(0, i).match(MARKS)?.length ?? 0;
  let out = "";
  let last = 0;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const start = s.start + shift(s.start);
    const end = s.end + shift(s.end);
    if (start < last || s.link > 0xeff) continue;
    out += text.slice(last, start) + String.fromCharCode(OPEN + s.link) + text.slice(start, end) + String.fromCharCode(CLOSE);
    last = end;
  }
  return out + text.slice(last);
}

/** The link open where a stretch of marked text starts. */
export interface LinkState {
  link?: number;
}

/** linkParts splits marked text into parts in a link or not, from the
 * state where the text before it left off, and leaves the state where it
 * ends. */
export function linkParts(text: string, state: LinkState): { text: string; link?: number }[] {
  if (!MARK.test(text)) return [{ text: restorePUA(text), ...(state.link !== undefined ? { link: state.link } : {}) }];
  const out: { text: string; link?: number }[] = [];
  let last = 0;
  const flush = (end: number) => {
    if (end > last) out.push({ text: restorePUA(text.slice(last, end)), ...(state.link !== undefined ? { link: state.link } : {}) });
  };
  for (const m of text.matchAll(MARKS)) {
    flush(m.index);
    const c = m[0].charCodeAt(0);
    if (c === CLOSE) delete state.link;
    else state.link = c - OPEN;
    last = m.index + 1;
  }
  flush(text.length);
  return out;
}

/** stripLinks takes the marks out of marked text. */
export const stripLinks = (text: string) => restorePUA(text.replace(MARKS, ""));
