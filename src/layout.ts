// Paragraph detection for translation: from the text
// items pdf.js finds on each page (strings with a position and a font), the
// paragraphs, headings and captions of the paper, with their boxes, in
// reading order. Pure functions, so they run in Node for tests.
import { mul, type Rect } from "./geom.ts";
import { guess } from "./links.ts";

/** The version of this algorithm; the backend keeps it with the layout. */
export const LAYOUT_VERSION = 16;

export interface TextItem {
  str: string;
  /** The item's transform in PDF space: [a, b, c, d, e, f]. */
  transform: number[];
  /** Advance width in PDF points. */
  width: number;
  fontName: string;
  hasEOL?: boolean;
  /** The colour its glyphs are drawn in, "#rrggbb" ("" where it is not
   * known): one for all of str, or one for each UTF-16 code unit of it
   * (inkItems in pagetext.ts). */
  color?: string | string[];
  /** Whether its glyphs are drawn heavy, filled and stroked, as faux bold
   * is: for all of str, or for each code unit. */
  heavy?: boolean | boolean[];
}

export interface PageText {
  /** Page size in points (the viewport at scale 1). */
  width: number;
  height: number;
  /** The viewport's transform at scale 1, from PDF space to top-left page space. */
  viewportTransform: number[];
  items: TextItem[];
  /** Font ascent and descent by fontName, as pdf.js's styles give them. */
  styles?: Record<string, { ascent?: number; descent?: number }>;
  /** The fonts by fontName: their real names ("ABCDEF+NimbusRomNo9L-Medi"),
   * and whether pdf.js knows them to be bold or italic. */
  fonts?: Record<string, FontInfo>;
  /** The thin horizontal rules the page draws (rulesOf in pagetext.ts),
   * which may underline its text. */
  rules?: Rule[];
  /** The boxes, panels, lines and images the page paints, in paint order
   * (paintOf in pagetext.ts): a figure's frames, whose edges part its
   * labels. */
  frames?: Frame[];
  /** The boxes of the page's links, in top-left page units: the colour of
   * the words in them is the link's (hyperref's colorlinks), which the
   * translation's links have of their own, not the text's. */
  links?: Rule[];
}

/** Something a page paints that text may be set in or beside, its bounds
 * in top-left page units: a box, a panel, a shading, an upright line, an
 * image. */
export interface Frame {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** It hides what is painted under it: a fill, an image. */
  fill: boolean;
  /** It shows on the paper: a fill not white, a stroke, an image. */
  shows: boolean;
  /** It is an image: its edges may not show (an icon on a transparent or
   * white ground), nor need it hide what is under it. */
  image?: boolean;
}

/** A rule drawn on a page, its bounds in top-left page units. */
export interface Rule {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface FontInfo {
  name?: string;
  bold?: boolean;
  italic?: boolean;
  /** It is monospaced, as code is set (monoName in pagetext.ts). */
  mono?: boolean;
  /** The widths of a simple font's glyphs, in thousandths of an em, by
   * character code (pdf.js's font.widths). */
  widths?: Record<number, number>;
}

export interface Block {
  id: number;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  lines: number;
  kind: "text" | "heading" | "caption" | "reference" | "cell";
  /** How a table's cell (kind "cell") is set in its box, if not flush left:
   * centred, or flush right. */
  align?: "center" | "right";
  /** The block's text, with the spans set in bold within it, if any, marked
   * <b>…</b>, those in italics <i>…</i>, the underlined ones <u>…</u>, and
   * its sub- and superscripts written as inline math, $_{…}$ and $^{…}$
   * (never in a heading, which is bold as a whole). Nothing else in it is
   * markup: a "<" is a "<". */
  text: string;
  /** The block the paragraph goes on in, when a column or page break, or
   * a table or figure set beside it, broke it off. */
  next?: number;
  /** The original PDF rules attributed as underlines of this block's text,
   * in top-left page units, for the reader and export strippers to erase. */
  underlines?: Rect[];
  /** Whether the block belongs to an appendix (skipped when translating
   * unless appendix translation is enabled). */
  appendix?: true;
}

export interface Layout {
  version: number;
  pages: { w: number; h: number }[];
  blocks: Block[];
}

interface Run {
  str: string;
  x0: number;
  x1: number;
  base: number;
  top: number;
  bottom: number;
  size: number;
  font: string;
  bold: boolean;
  italic: boolean;
  /** Set in a font of mathematics (CMMI, CMSY, …). */
  math: boolean;
  /** Whether each UTF-16 code unit of str is underlined (underline). */
  under?: boolean[];
  /** Set in a monospaced font, as code is. */
  mono: boolean;
  /** The colour of each code unit of str, "#rrggbb" ("" unknown). */
  colors: string[];
  /** Whether each code unit is drawn heavy (faux bold). */
  heavy: boolean[];
}

interface Line {
  runs: Run[];
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  base: number;
  size: number;
  font: string;
  text: string;
  /** The font each UTF-16 code unit of text is set in ("" for the spaces
   * between runs). */
  fonts: string[];
  /** Whether each code unit is a superscript (1) or subscript (-1). */
  scripts: Script[];
  /** Whether each code unit is underlined. */
  under: boolean[];
  /** The colour of each code unit, and whether it is drawn heavy. */
  colors: string[];
  heavy: boolean[];
  /** It is set in a figure: inside a frame the page paints (framed). */
  framed?: boolean;
  /** The original rules that underline() attributed as underlines of this line's text. */
  underlines?: Rule[];
}

interface RawBlock {
  page: number;
  lines: Line[];
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  size: number;
  /** The share of the text in each font. */
  fonts: Map<string, number>;
  text: string;
  /** The text before NFKC, with the font of each code unit. */
  styled: Styled;
  kind: Block["kind"] | "skip";
  heading: boolean;
  align?: Block["align"];
  /** The lines its text starts on a line of its own, past a figure's label
   * ("Prev tool output:", then the output in code): see blocksOf. */
  breaks?: Set<Line>;
  /** Whether the block belongs to an appendix. */
  appendix?: boolean;
}

/** runsOf turns a page's items into upright runs in page space. */
function runsOf(p: PageText): Run[] {
  const out: Run[] = [];
  for (const it of p.items) {
    if (!it.str) continue;
    const m = mul(p.viewportTransform, it.transform);
    const size = Math.hypot(m[2]!, m[3]!);
    if (size < 1) continue;
    // Upright text only: rotated text is margin stamps and figure labels.
    if (Math.abs(m[1]!) > size * 0.05 || Math.abs(m[2]!) > size * 0.05 || m[0]! <= 0 || m[3]! >= 0) continue;
    const st = p.styles?.[it.fontName];
    const ascent = st?.ascent && st.ascent > 0.5 && st.ascent < 1.2 ? st.ascent : 0.8;
    const descent = st?.descent && st.descent < 0 && st.descent > -0.5 ? -st.descent : 0.22;
    const base = m[5]!;
    // Some writers give items far wider than their text: cap at a
    // generous width per character.
    const width = Math.min(Math.max(0, it.width), it.str.length * size * 1.1 + size);
    const n = it.str.length;
    const colors = Array.isArray(it.color) && it.color.length === n ? it.color.slice() : new Array<string>(n).fill(typeof it.color === "string" ? it.color : "");
    const heavy = Array.isArray(it.heavy) && it.heavy.length === n ? it.heavy.slice() : new Array<boolean>(n).fill(it.heavy === true);
    out.push({
      str: it.str,
      x0: m[4]!,
      x1: m[4]! + width,
      base,
      top: base - size * ascent,
      bottom: base + size * descent,
      size,
      font: it.fontName,
      bold: boldFont(p.fonts?.[it.fontName]),
      italic: italicFont(p.fonts?.[it.fontName]),
      math: mathFont(p.fonts?.[it.fontName]),
      mono: !!p.fonts?.[it.fontName]?.mono,
      colors,
      heavy,
    });
  }
  // The words of a link are in its colour, not the text's.
  for (const u of p.links ?? []) {
    for (const r of out) {
      const mid = (r.top + r.bottom) / 2;
      if (mid < u.y0 || mid > u.y1 || r.x1 <= u.x0 || r.x0 >= u.x1) continue;
      const e = charEdges(r, p.fonts?.[r.font]?.widths);
      for (let k = 0; k < r.str.length; k++) if ((e[k]! + e[k + 1]!) / 2 >= u.x0 && (e[k]! + e[k + 1]!) / 2 <= u.x1) r.colors[k] = "";
    }
  }
  return out;
}

const fontName = (f: FontInfo) => (f.name ?? "").replace(/^[A-Z]{6}\+/, "");

/** boldFont reports whether a font is a bold face, from its name. */
export function boldFont(f: FontInfo | undefined): boolean {
  if (!f) return false;
  if (f.bold) return true;
  const name = fontName(f);
  return (
    /bold|black|heavy|demi|extrab|ultrab/i.test(name) ||
    // URW Nimbus (Times), as pdfTeX's psnfss sets it.
    /-Medi(?:Ital)?$/i.test(name) ||
    // Abbreviated weights: "OptimisticDisp-Bd", "Helvetica-Hv", "-SmBd".
    /[-_](?:Bd|Blk|Hv|Hvy|SmBd|SemiBd|DemiBd|XBd|ExtBd)(?:It|Ital|Obl)?$/.test(name) ||
    // TeX's Computer Modern, Latin Modern and cm-super bold faces.
    /^(?:CMBX|CMB\d|CMSSBX|CMBSY|CMMIB|ECBX|ECBI|ECSX|SFBX|SFBI|SFBO|SFSX)/i.test(name) ||
    // TeX's text families from psnfss and their clones, whose bold faces
    // set "b" where the regular faces set "r": ptmb (Times), phvb
    // (Helvetica), pplb (Palatino), bchb (Charter), putb (Utopia),
    // qtmb/qplb/qhvb (Times/Helvetica/Palatino), rtxb/ntxb/t1xb (txfonts
    // and newtx), zplb (Zapf Chancery), and cm-super's and the EC's SFXC
    // and ECXC. The regular faces (ptmr, phvr, pplr, bchr, qtmr) miss it.
    /^(?:ptmb|phvb|pplb|bchb|putb|qtmb|qplb|qhvb|rtxb|ntxb|t1xb|zplb|SFXC|ECXC)/i.test(name) ||
    // Linux Libertine and Biolinum, as ACM's template sets them.
    /^Lin(?:Libertine|Biolinum)[A-Z]*T[BZ]/.test(name)
  );
}

/** mathFont reports whether a font is one TeX and others set mathematics
 * in: its letters are variables, not words in italics. */
export function mathFont(f: FontInfo | undefined): boolean {
  if (!f) return false;
  const name = fontName(f);
  return (
    /math/i.test(name) ||
    // Computer Modern's and the AMS's; txfonts, pxfonts, newtx; MathTime.
    /^(?:CMMI|CMSY|CMEX|CMBSY|MSAM|MSBM|EUFM|EUFB|EUSM|EUSB|EURM|EURB|RSFS|t?x(?:mi|sy|ex|sya|syb)|p(?:x|zc)mi|px(?:sy|ex)|NewTXMI|NewPXMI|ntx(?:mi|sy|ex|sym)|npx(?:mi|sy|ex)|zxmi|MTMI|MTSY|MTEX|MT2)/i.test(name)
  );
}

/** italicFont reports whether a font is an italic or slanted face, from its
 * name, but not one of mathematics (see mathFont). */
export function italicFont(f: FontInfo | undefined): boolean {
  if (!f || mathFont(f)) return false;
  if (f.italic) return true;
  const name = fontName(f);
  return (
    /italic|oblique|slant|kursiv/i.test(name) ||
    // URW Nimbus and Palladio ("NimbusRomNo9L-ReguItal"), Adobe's "-It",
    // "-BoldIt", "-SemiboldIt".
    /Ital$|-\w*It$/.test(name) ||
    // TeX's Computer Modern, Latin Modern and cm-super italic and slanted
    // faces (not CMMI, the math italic).
    /^(?:CMTI|CMSL|CMBXTI|CMBXSL|CMSSI|CMITT|CMSLTT|CMFI|CMU\w*Italic|EC(?:TI|SL|BI|BL|IT|ST|SI|SO|XI|XO)|SF(?:TI|SL|BI|BL|IT|ST|SI|SO|XI|XO|BO))\d/i.test(name) ||
    // Linux Libertine and Biolinum, as ACM's template sets them.
    /^Lin(?:Libertine|Biolinum)[A-Z]*T[BZ]?I/.test(name)
  );
}

function vOverlap(a: { top: number; bottom: number }, b: { top: number; bottom: number }) {
  return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
}

function newLine(r: Run): Line {
  return { runs: [r], x0: r.x0, x1: r.x1, top: r.top, bottom: r.bottom, base: r.base, size: r.size, font: r.font, text: "", fonts: [], scripts: [], under: [], colors: [], heavy: [] };
}

function addRun(l: Line, r: Run) {
  l.runs.push(r);
  l.x0 = Math.min(l.x0, r.x0);
  l.x1 = Math.max(l.x1, r.x1);
  l.top = Math.min(l.top, r.top);
  l.bottom = Math.max(l.bottom, r.bottom);
}

/** joins reports whether run r continues line l on the right, with no
 * frame's edge between them (walled). */
function joins(l: Line, r: Run, edges: Edges): boolean {
  const s = Math.max(l.size, r.size);
  const gap = r.x0 - l.x1;
  if (gap > 0.1 * s && walled(edges, l.x1, r.x0, (r.top + r.bottom) / 2, s)) return false;
  // A letter under an accent drawn before it (\widetilde{S}: the tilde,
  // then the S) starts within the accent, left of its end.
  const last = l.runs[l.runs.length - 1]!;
  const under = last.str.trim().length === 1 && r.x0 >= last.x0 - 0.3 * s && r.x0 < last.x1;
  if ((gap < -0.5 * s && !under) || gap > 0.8 * s) return false;
  // Sub- and superscripts are smaller and shifted, but overlap the line.
  return vOverlap(l, r) >= 0.45 * Math.min(l.bottom - l.top, r.bottom - r.top);
}

/** finishLine works out a line's text and dominant metrics. */
function finishLine(l: Line) {
  l.runs.sort((a, b) => a.x0 - b.x0);
  const bySize = new Map<number, number>();
  const byFont = new Map<string, number>();
  for (const r of l.runs) {
    const n = r.str.trim().length;
    const k = Math.round(r.size * 2) / 2;
    bySize.set(k, (bySize.get(k) ?? 0) + n);
    byFont.set(r.font, (byFont.get(r.font) ?? 0) + n);
  }
  l.size = maxKey(bySize) ?? l.size;
  l.font = maxKey(byFont) ?? l.font;
  const main = l.runs.filter((r) => Math.abs(r.size - l.size) < 0.6);
  if (main.length) l.base = median(main.map((r) => r.base));
  const scripts = scriptsOf(l);
  const accents = accentsOf(l);
  const text: Styled = { text: "", fonts: [], scripts: [], under: [], colors: [], heavy: [] };
  let prev: Run | null = null;
  l.runs.forEach((r, i) => {
    if (accents.has(r)) return;
    // A space drawn under a letter (an accent's, set apart) is none.
    if (prev && !r.str.trim() && r.x0 < prev.x1 - 0.1 * prev.size) return;
    if (prev) {
      const gap = r.x0 - prev.x1;
      if (gap > 0.15 * Math.min(prev.size, r.size) && !/\s$/.test(text.text) && !/^\s/.test(r.str)) append(text, " ", "");
    }
    append(text, r.str, r.font, scripts[i], r.under, r.colors, r.heavy);
    const end = r.str.length - 1;
    for (const [a, on] of accents) if (on === r) append(text, ACCENTS[a.str.trim()] ?? "", r.font, scripts[i], !!r.under?.[end], r.colors[end] ?? "", !!r.heavy[end]);
    prev = r;
  });
  const t = squeeze(text);
  l.text = t.text;
  l.fonts = t.fonts;
  l.scripts = t.scripts;
  l.under = t.under;
  l.colors = t.colors;
  l.heavy = t.heavy;
}

/** The combining marks of the accents accentsOf finds, by the character
 * pdf.js gives their glyphs: TeX's wide hat and tilde (\widehat,
 * \widetilde), from cmex, read as letters, and the spacing accents. */
const ACCENTS: Record<string, string> = {
  b: "\u0302", c: "\u0302", d: "\u0302", e: "\u0303", f: "\u0303", g: "\u0303",
  "^": "\u0302", "ˆ": "\u0302", "~": "\u0303", "˜": "\u0303", "¯": "\u0304", "˙": "\u0307", "¨": "\u0308",
  "´": "\u0301", "`": "\u0300", "ˇ": "\u030C", "˘": "\u0306", "→": "\u20D7", "⃗": "\u20D7",
};

/** accentsOf finds the accents a line's math sets as glyphs of their own
 * (\widetilde{S}, \widehat{f}), by the run each sits on: one character in
 * a font of mathematics drawn over a run as large, and raised above it
 * (over a capital) or a known accent (over a small letter, the glyph itself
 * stands high). An accent is not part of the text: its mark goes after the
 * letter it sits on, and an unknown one is dropped. */
function accentsOf(l: Line): Map<Run, Run> {
  const out = new Map<Run, Run>();
  for (const a of l.runs) {
    const c = a.str.trim();
    const s = a.size;
    if (!a.math || c.length !== 1) continue;
    let on: Run | undefined;
    let best = 0;
    for (const r of l.runs) {
      if (r === a || !r.str.trim() || Math.abs(r.size - s) > 0.1 * s || r.base < a.base - 0.05 * s) continue;
      const raised = a.base < r.base - 0.15 * s;
      if (!raised && !(c in ACCENTS)) continue;
      const ov = Math.min(a.x1, r.x1) - Math.max(a.x0, r.x0);
      if (ov > (raised ? 0.5 : 0.7) * (a.x1 - a.x0) && ov > best) ((on = r), (best = ov));
    }
    if (on) out.set(a, on);
  }
  return out;
}

/** The longest sub- or superscript, in characters, that scriptsOf finds. */
const SCRIPT_CHARS = 8;

/** scriptsOf finds which of a finished line's runs are sub- or
 * superscripts: set smaller than the line's text, off its baseline, and
 * right after a letter or digit (H₂, a footnote mark after a word or its
 * stop: "problem¹", "rate.¹"), or, for a superscript, right before one (the
 * mark opening a footnote: "¹Belady's"). Mathematics, in its own fonts, is
 * left alone: x² stays as it reads. */
function scriptsOf(l: Line): Script[] {
  const out: Script[] = l.runs.map(() => 0);
  const s = l.size;
  const touch = (a: Run, b: Run) => b.x0 - a.x1 < 0.15 * s && b.x0 - a.x1 > -0.3 * s && !/\s$/.test(a.str) && !/^\s/.test(b.str);
  l.runs.forEach((r, i) => {
    const t = r.str.trim();
    if (!t || t.length > SCRIPT_CHARS || r.size > 0.82 * s || r.math) return;
    // y grows down the page.
    const d = r.base - l.base;
    const script: Script = d > 0.08 * s ? -1 : d < -0.15 * s ? 1 : 0;
    if (!script) return;
    const prev = l.runs[i - 1];
    const next = l.runs[i + 1];
    const after =
      prev && !prev.math && touch(prev, r) &&
      (out[i - 1] === script || /[\p{L}\p{N}]$/u.test(prev.str) || (script === 1 && /[\p{L}\p{N}][.,;:!?)\]’”'"]$/u.test(prev.str)));
    const before = script === 1 && (!prev || !touch(prev, r)) && next && !next.math && touch(r, next) && /^[\p{L}\p{N}]/u.test(next.str);
    if (after || before) out[i] = script;
  });
  return out;
}

function maxKey<K>(m: Map<K, number>): K | undefined {
  let best: K | undefined;
  let n = -1;
  for (const [k, v] of m) if (v > n) ((best = k), (n = v));
  return best;
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

/** gutter reports whether the gap between a and b, pieces on one baseline,
 * is a strip of white space running down the page: the edge of a table or
 * figure set beside the text, or of another column. The lines just above
 * and below keep clear of it on both sides, and on the left they are a
 * column of text: wide lines that end where a does. (Table cells are
 * narrow, and their columns stay joined in rows.) */
function gutter(lines: Line[], a: Line, b: Line): boolean {
  const s = Math.max(a.size, b.size);
  const mid = (a.x1 + b.x0) / 2;
  let left = 0;
  let right = 0;
  for (const l of lines) {
    if (l === a || l === b) continue;
    const d = Math.abs(l.base - a.base);
    if (d < 0.5 * s || d > 3 * s) continue;
    if (l.x1 <= mid) {
      if (l.x1 - l.x0 >= 8 * s && Math.abs(l.x1 - a.x1) < s) left++;
    } else if (l.x0 >= mid) right++;
    else return false;
  }
  return left >= 2 && right >= 2;
}

/** linesOf groups a page's runs into lines, never across an edge of a
 * frame the page paints (edgesOf), and tells which are set in a figure
 * (framed). */
export function linesOf(p: PageText, edges: Edges = edgesOf(p)): Line[] {
  const lines: Line[] = [];
  let cur: Line | null = null;
  // Content order first: LaTeX and most writers draw a line left to right.
  for (const r of runsOf(p)) {
    if (cur && joins(cur, r, edges)) addRun(cur, r);
    else if (r.str.trim() === "") continue;
    else {
      if (cur) lines.push(cur);
      cur = newLine(r);
    }
  }
  if (cur) lines.push(cur);
  // A line's baseline is its main text's, not a symbol's that began it.
  for (const l of lines) {
    let best = l.runs[0]!;
    for (const r of l.runs) if (r.str.trim().length > best.str.trim().length) best = r;
    l.base = best.base;
    l.size = best.size;
  }
  // Then join pieces of one line drawn apart.
  lines.sort((a, b) => a.base - b.base || a.x0 - b.x0);
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i]!;
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j]!;
      if (b.base - a.base > 0.5 * a.size) break;
      const s = Math.max(a.size, b.size);
      const gap = b.x0 - a.x1;
      if (
        Math.abs(a.base - b.base) < 0.3 * s && gap > -0.5 * s && gap < 1.2 * s && !(gap > 0.3 * s && gutter(lines, a, b)) &&
        !(gap > 0.1 * s && walled(edges, a.x1, b.x0, (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2, s))
      ) {
        for (const r of b.runs) addRun(a, r);
        lines.splice(j, 1);
        j = i; // a grew: look again
      }
    }
  }
  underline(lines, p.rules ?? [], p.fonts ?? {});
  for (const l of lines) finishLine(l);
  for (const l of lines) if (framed(edges, l)) l.framed = true;
  return lines.filter((l) => l.text !== "");
}

/** The deepest an underline sits: its top edge below the baseline, in ems
 * of the text. ulem's is about 0.18em down, \underline's under the
 * descenders, about 0.3em. */
const UNDER_DEPTH = 0.34;
/** The thickest an underline is, in ems (ulem's and \underline's: 0.04). */
const UNDER_THICK = 0.12;

/** underline marks the characters of a page's lines (Run.under) that rules
 * underline. A rule underlines a line's text when it is thin for the text
 * (UNDER_THICK), just below its baseline (UNDER_DEPTH), and starts and
 * ends where the line's text on that baseline, at the line's size, does,
 * or within it: not a separator or the footnote rule, much wider than any
 * text above them, nor a figure's line, with none. (A line's words are at
 * most 1.2em apart, linesOf has it, so such a rule is under text for most
 * of its width.) Nor is a rule that lies over text right under it that is
 * about as wide (\overline, a fraction's bar over its denominator), or one
 * of a table's: another rule as wide, from as far left, is drawn above or
 * below it (booktabs' \toprule under a caption, and its \midrule and
 * \bottomrule). Of the line's runs, the characters most of whose width is
 * over the rule are underlined, their edges as charEdges places them. */
/** Maximum thickness (pt) of an underline rule that matchesUnderline will erase,
 * matching pagetext.ts's MAX_RULE. */
const MAX_UNDERLINE_RULE = 3;
/** Coordinate tolerance (pt) when matching a drawn path against a recorded underline rule. */
const UNDERLINE_TOL = 0.5;

/** matchesUnderline reports whether a thin upright horizontal rule r (in
 * top-left page units) matches one of the recorded underline rects. */
export function matchesUnderline(r: Rule, underlines: readonly Rect[]): boolean {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  if (!(w > 1 && h >= 0 && h <= MAX_UNDERLINE_RULE && w > 2 * h)) return false;
  for (const u of underlines) {
    if (
      Math.abs(r.x0 - u.x) <= UNDERLINE_TOL &&
      Math.abs(r.x1 - (u.x + u.w)) <= UNDERLINE_TOL &&
      Math.abs(r.y0 - u.y) <= UNDERLINE_TOL &&
      Math.abs(r.y1 - (u.y + u.h)) <= UNDERLINE_TOL
    ) {
      return true;
    }
  }
  return false;
}

function underline(lines: Line[], rules: Rule[], fonts: Record<string, FontInfo>) {
  if (!rules.length) return;
  const all = lines.flatMap((l) => l.runs.filter((r) => r.str.trim()));
  const across = (r: { x0: number; x1: number }, u: Rule) => Math.min(r.x1, u.x1) - Math.max(r.x0, u.x0);
  for (const u of rules) {
    const w = u.x1 - u.x0;
    // The line it is under, the nearest.
    let best: { line: Line; runs: Run[]; on: Run[]; s: number; d: number } | undefined;
    for (const l of lines) {
      const s = l.size;
      const d = u.y0 - l.base;
      if (u.y1 - u.y0 > UNDER_THICK * s || d < -0.02 * s || d > UNDER_DEPTH * s || w < 0.3 * s || (best && d >= best.d)) continue;
      if (l.x1 < u.x0 - s || l.x0 > u.x1 + s) continue;
      const on = l.runs.filter((r) => r.str.trim() && r.size >= 0.8 * s && Math.abs(r.base - l.base) <= 0.12 * s);
      const hit = on.filter((r) => across(r, u) > -0.3 * s);
      // pdf.js may give a word as a little narrower than it is drawn.
      if (!hit.length || u.x0 < Math.min(...hit.map((r) => r.x0)) - 0.5 * s || u.x1 > Math.max(...hit.map((r) => r.x1)) + 0.5 * s) continue;
      best = { line: l, runs: on.filter((r) => across(r, u) > 0), on, s, d };
    }
    if (!best) continue;
    // A table's: another rule just as wide, and from as far left, and this
    // one is long, or does not go from the start of a word to the end of
    // one. (The same word underlined, ulem's way, word by word and a hyphen
    // on its own, may well be on another line of a column at the same
    // place.)
    const twin = w >= 1.5 * best.s && rules.some((v) => v !== u && Math.abs(v.x0 - u.x0) < 1 && Math.abs(v.x1 - u.x1) < 1 && Math.abs(v.y0 - u.y0) > 0.5 * best!.s);
    if (twin && (w > 10 * best.s || !wordEnds(best.on, u, 0.4 * best.s, fonts))) continue;
    // Centred over text right under it, about as wide: an overline, a
    // fraction's bar over its denominator. (Under a line set close, an
    // underline is as near the next line's capitals, but not centred over
    // a word as wide.)
    const { s } = best;
    const over = all.some((r) => {
      const near = r.base > u.y1 && r.base - 0.75 * r.size < u.y1 + 0.25 * s;
      return near && Math.abs(r.x0 + r.x1 - u.x0 - u.x1) / 2 <= 0.25 * s && r.x1 - r.x0 <= w + 0.6 * s && r.x1 - r.x0 >= 0.5 * w;
    });
    if (over) continue;
    (best.line.underlines ??= []).push(u);
    for (const r of best.runs) {
      const edges = charEdges(r, fonts[r.font]?.widths);
      const under = (r.under ??= new Array<boolean>(r.str.length).fill(false));
      for (let k = 0; k < r.str.length; k++) {
        const a = edges[k]!;
        const b = edges[k + 1]!;
        if (b > a && Math.min(b, u.x1) - Math.max(a, u.x0) >= 0.5 * (b - a)) under[k] = true;
      }
    }
  }
}

/** wordEnds reports whether rule u starts where a word of runs does, and
 * ends where one does, within tol: where its letters and digits start and
 * stop (an underline may leave out the comma after a word), as charEdges
 * places them. */
function wordEnds(runs: Run[], u: Rule, tol: number, fonts: Record<string, FontInfo>): boolean {
  let start = false;
  let end = false;
  for (const r of runs) {
    const e = charEdges(r, fonts[r.font]?.widths);
    const n = r.str.length;
    const word = (k: number) => k >= 0 && k < n && /[\p{L}\p{N}]/u.test(r.str[k]!);
    for (let k = 0; k < n; k++) {
      if (!word(k)) continue;
      if (!word(k - 1) && Math.abs(e[k]! - u.x0) <= tol) start = true;
      if (!word(k + 1) && Math.abs(e[k + 1]! - u.x1) <= tol) end = true;
    }
  }
  return start && end;
}

/** charEdges places each UTF-16 code unit of a run, where it starts, and
 * where the last ends, as links.ts places a page's glyphs: by the widths
 * of its font's glyphs, or of Times' where they are not known, its spaces
 * taking what they leave of the run's width (a justified line's stretch),
 * unless that is implausible: then every character stretches alike. */
function charEdges(r: Run, widths?: Record<number, number>): number[] {
  const em = (c: string) => {
    const w = c.length === 1 && c.charCodeAt(0) < 0x7f ? widths?.[c.charCodeAt(0)] : undefined;
    return w ? w / 1000 : guess(c);
  };
  const chars = Array.from(r.str);
  const natural = chars.map((c) => (c === " " ? 0.25 : em(c)) * r.size);
  const spaces = chars.filter((c) => c === " ").length;
  const ink = natural.reduce((sum, w, k) => sum + (chars[k] === " " ? 0 : w), 0);
  const width = r.x1 - r.x0;
  const gap = spaces ? (width - ink) / spaces : -1;
  const fit = gap >= 0 && gap < 1.5 * r.size;
  const k = width / Math.max(1e-6, ink + spaces * 0.25 * r.size);
  const out = [r.x0];
  let x = r.x0;
  chars.forEach((c, i) => {
    out.push((x += fit ? (c === " " ? gap : natural[i]!) : natural[i]! * k));
    // A surrogate pair is one character, two code units: the second is none.
    if (c.length === 2) out.push(x);
  });
  return out;
}

const terminal = /[.!?:;。！？：；]["”’')\]]*$/;
const numbered = /^(?:\d{1,2}(?:\.\d{1,2})*\.?|[A-Z](?:\.\d{1,2})+\.?|[A-Z]\.?|[IVX]+\.)\s+\p{Lu}/u;
const captionRE = /^(?:Figure|Fig\.|Table|Algorithm|Listing)\s*[A-Z]?\d+(?:\.\d+)?\s*[.:|]/i;
// The label of a paragraph set in bold, as in a Q&A or a remark: "Q4:",
// "A1.", "Remark 2.", "Observation:".
const runInLabel =
  /^(?:[QA]\d{1,2}\s*[.:)]|(?:Remark|Observation|Finding|Takeaway|Insight|Question|Answer|Example|Note)\s*(?:\d{1,2}(?:\.\d{1,2})*)?\s*[.:])/;
const referencesRE = /^(?:\d+\.?\s*|[A-Z]\.?\s+)?(?:references|bibliography|literature cited|参考文献)$/i;
const tocRE = /^(?:table of )?contents$|^目录$/i;
const appendixHeadingRE =
  /^(?:(?:\d+(?:\.\d+)*\.?\s+|[A-Z]\.?\s+|[IVX]+\.?\s+)?(?:appendi(?:x|ces)|supplementa(?:ry|l)(?:\s+(?:materials?|information|appendix|appendices))?)(?:$|[\s:：.–—]|-(?:\s|$))|(?:\d+\.?\s*|[A-Z]\.?\s+)?附录)/i;
// Letter-numbered appendix heading with punctuation ("A. Proofs", "A.1 Details"):
// starts with A so Roman-numeral sections ("I. Introduction") never match.
const letterDotAppendixRE = /^A(?:\.|\.\d+\.?)\s+\p{L}/u;
// Space-separated lettered appendix heading ("A Details of Common Crawl Filtering"):
// distinguished from titles starting with the English article "A " by surrounding sections.
const letterSpaceAppendixRE = /^A\s+\p{Lu}/u;
const topArabicSectionRE = /^\d+\.?\s+\p{L}/u;

interface Stats {
  size: number;
  font: string;
}

function headingLike(l: Line, st: Stats): boolean {
  if (l.text.length > 90 || l.text.length < 2) return false;
  if (/[.,;]$/.test(l.text) && !/^\d+(\.\d+)*\.?\s/.test(l.text)) return false;
  const hasHan = /\p{Script=Han}{2,}/u.test(l.text);
  if (!hasHan && !l.text.includes(" ") && l.text.length <= 4) return false;
  // Displayed equations are not headings.
  if (/[=∑∏∫√≤≥≈±×∈→←^_{}]/.test(l.text)) return false;
  const tokens = l.text.split(" ");
  const words = tokens.length;
  if (words > 14) return false;
  const real = tokens.filter((t) => (/\p{L}{3,}/u.test(t) || /\p{Script=Han}{2,}/u.test(t)) && !/\d/.test(t)).length;
  if (real === 0 || real < 0.5 * (words - (numbered.test(l.text) ? 1 : 0))) return false;
  if (l.size >= st.size * 1.12) return words <= 12;
  if (numbered.test(l.text)) return l.font !== st.font || words <= 8;
  return l.font !== st.font && l.size >= st.size * 0.95 && /^[\p{Lu}\p{Script=Han}]/u.test(l.text) && words <= 10;
}

/** blocksOf groups a page's lines into blocks. A line goes on no block
 * across the edge of a frame (crossed): a figure's panels are apart, and
 * what is set under one is not in it. In a figure, it goes on none in
 * another look (lookBreak), unless the block is a label: then it goes on
 * it on a line of its own (RawBlock.breaks). */
function blocksOf(page: number, lines: Line[], st: Stats, edges: Edges = NO_EDGES): RawBlock[] {
  const sorted = lines.slice().sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const open: RawBlock[] = [];
  const done: RawBlock[] = [];
  const start = (l: Line, heading: boolean) => {
    const b: RawBlock = { page, lines: [l], x0: l.x0, x1: l.x1, top: l.top, bottom: l.bottom, size: l.size, fonts: new Map(), text: "", styled: { text: "", fonts: [], scripts: [], under: [], colors: [], heavy: [] }, kind: "text", heading };
    open.push(b);
  };
  for (const l of sorted) {
    const isHeading = headingLike(l, st);
    let best: RawBlock | null = null;
    let bestScore = 0;
    let bestBreak = false;
    for (const b of open) {
      const last = b.lines[b.lines.length - 1]!;
      const s = Math.max(l.size, last.size);
      const d = l.base - last.base;
      if (d <= 0.3 * s || d > 1.7 * s) continue;
      if (b.lines.length >= 2) {
        const spacing = median(b.lines.slice(1).map((x, i) => x.base - b.lines[i]!.base));
        if (d > spacing * 1.35 + 0.5) continue;
      }
      if (Math.abs(l.size - last.size) > 0.16 * s) continue;
      const ov = Math.min(l.x1, b.x1) - Math.max(l.x0, b.x0);
      if (ov < 0.5 * Math.min(l.x1 - l.x0, b.x1 - b.x0)) continue;
      // A wide line below a column is not part of it.
      if (l.x0 < b.x0 - 3 * s && l.x1 > b.x1 + 3 * s) continue;
      // Nor is one that runs on past a table or figure set beside it.
      if (besides(sorted, b, l, s)) continue;
      if (crossed(edges, last, l)) continue;
      const look = lookBreak(last, l);
      if (look === "split") continue;
      const score = ov / Math.max(l.x1 - l.x0, b.x1 - b.x0);
      if (score > bestScore) ((best = b), (bestScore = score), (bestBreak = look === "break"));
    }
    if (best) {
      const last = best.lines[best.lines.length - 1]!;
      const s = l.size;
      const ended = terminal.test(last.text);
      const indented = l.x0 > best.x0 + 0.7 * s && l.x0 < best.x0 + 4 * s;
      const shortLast = last.x1 < best.x1 - 4 * s;
      // A title or heading set large may take two or three lines.
      const bigHeading =
        isHeading && best.heading && l.size >= st.size * 1.12 && Math.abs(l.size - last.size) < 0.5 && best.lines.length < 3 && !numbered.test(l.text);
      // A bold phrase opening a paragraph ("Model Architecture BERT's …")
      // fills its line and the next line goes on: it is no heading. Nor is
      // a labelled one ("Q4: … A4: …", "Remark 2.") with text below it.
      const runIn =
        best.heading && best.lines.length === 1 && !isHeading && !numbered.test(last.text) &&
        Math.abs(last.x0 - l.x0) < 1.5 * s &&
        (runInLabel.test(last.text) ||
          (!terminal.test(last.text) && (last.x1 >= l.x1 - 1.5 * s || continues(last, l) || fills(sorted, last, l))));
      if (runIn) best.heading = false;
      // A URL broken across lines ("… at https:" / "//github.com/…") goes on.
      const url = urlTail.test(last.text) && urlHead.test(l.text);
      // The sentence of a full line goes on, whatever font the next line
      // opens in ("Let k denote the size of the" / "KV cache. For …"): that
      // line is no heading either.
      const goesOnLine = !best.heading && !terminal.test(last.text) && last.x1 >= best.x1 - 2 * s && continues(last, l);
      // Past a label, its value goes on, whatever its look and stop.
      const split =
        !url &&
        ((!bigHeading && !runIn && ((isHeading && !goesOnLine) || best.heading)) ||
          listItem(last, l) ||
          (!bestBreak &&
            ((indented && ended) ||
              (shortLast && ended && best.lines.length > 1) ||
              ((ended || bulletRE.test(best.lines[0]!.text) || dashRE.test(best.lines[0]!.text)) && leadIn(l)) ||
              (l.font !== last.font && l.font !== st.font && l.x1 - l.x0 < 0.6 * (best.x1 - best.x0) && !goesOnLine))));
      if (!split) {
        if (bestBreak) (best.breaks ??= new Set()).add(l);
        best.lines.push(l);
        best.x0 = Math.min(best.x0, l.x0);
        best.x1 = Math.max(best.x1, l.x1);
        best.bottom = Math.max(best.bottom, l.bottom);
        best.top = Math.min(best.top, l.top);
        continue;
      }
      open.splice(open.indexOf(best), 1);
      done.push(best);
    }
    start(l, isHeading);
    // Blocks that ended above this line are closed.
    for (let i = open.length - 1; i >= 0; i--) {
      const b = open[i]!;
      if (l.top - b.bottom > 3 * l.size) done.push(...open.splice(i, 1));
    }
  }
  done.push(...open);
  // A line set apart by a tall symbol (√, ∑) may start a block of its own
  // inside a paragraph: it belongs to the paragraph.
  done.sort((a, b) => (b.x1 - b.x0) * (b.bottom - b.top) - (a.x1 - a.x0) * (a.bottom - a.top));
  for (let i = done.length - 1; i >= 0; i--) {
    const small = done[i]!;
    // A caption is never part of a paragraph.
    if (captionRE.test(small.lines[0]!.text)) continue;
    const host = done.find((b, j) => j < i && inside(small, b) && !apart(edges, small, b));
    if (!host) continue;
    host.lines.push(...small.lines);
    host.lines.sort((a, b) => a.base - b.base || a.x0 - b.x0);
    host.x0 = Math.min(host.x0, small.x0);
    host.x1 = Math.max(host.x1, small.x1);
    host.top = Math.min(host.top, small.top);
    host.bottom = Math.max(host.bottom, small.bottom);
    done.splice(i, 1);
  }
  for (const b of done) finishBlock(b, st);
  return done;
}

/** continues reports whether line l goes on with the sentence line a
 * leaves open: l starts in lower case, or a breaks off at a hyphen or a
 * word that cannot end a heading. */
function continues(a: Line, l: Line): boolean {
  return /^\p{Ll}/u.test(l.text) || /(?:\p{L}-|\b(?:a|an|the|of|in|on|at|for|to|with|and|or|by|from|that|which|is|are))$/iu.test(a.text);
}

// A bullet opening a list item (not "·" or "∙", which open "· · ·" in math,
// nor "□", which ends a proof).
const bulletRE = /^[•◦▪▫‣●○■►▶➢✓✔]\s/;
// A dash opening a list item, as itemize's second level sets it.
const dashRE = /^[–—\-*]\s/;

/** listItem reports whether line l opens a list item below line a: it
 * starts with a bullet, or with a dash where the indent changes or a's
 * sentence ended (a dash set apart in a sentence can open a line too). */
function listItem(a: Line, l: Line): boolean {
  if (bulletRE.test(l.text)) return true;
  return dashRE.test(l.text) && (Math.abs(l.x0 - a.x0) > 0.7 * l.size || terminal.test(a.text));
}

/** leadIn reports whether line l opens with a label set in bold, as a
 * theorem, a definition or a remark does: "Remark 2.3. Our goal …". */
function leadIn(l: Line): boolean {
  const first = l.runs.find((r) => r.str.trim());
  return !!first?.bold && (starter.test(l.text) || runInLabel.test(l.text));
}

// A line that ends inside a URL or a path: "https:", "http://x.org/a",
// "www.", "github.com/"; and one that goes on with it: "//github.com/…",
// "FMInference/H2O.".
const urlTail = /(?:^|\s)(?:(?:https?|ftp):\S*|www\.\S*|\S*\/)$/i;
const urlHead = /^\S*[/.]\S/;

/** fills reports whether line a, narrower than the next line l, still
 * fills the measure of the text above it: at least two wide lines of the
 * same column just above end where a ends, with something set beside them
 * (a table or figure, as in a wrapped figure whose short lines a ends). */
function fills(lines: Line[], a: Line, l: Line): boolean {
  const s = a.size;
  if (l.x1 < a.x1 + 3 * s) return false;
  let n = 0;
  let top = a.top;
  for (const o of lines) {
    if (o === a || Math.abs(o.size - s) > 0.16 * s) continue;
    const d = a.base - o.base;
    if (d < 0.5 * s || d > 5 * s) continue;
    if (o.x0 < a.x0 - 1.5 * s || o.x0 > a.x0 + 3 * s || o.x1 - o.x0 < 8 * s) continue;
    if (Math.abs(o.x1 - a.x1) < 1.5 * s) ((n += 1), (top = Math.min(top, o.top)));
  }
  return n >= 2 && lines.some((o) => o.x0 > a.x1 + 0.5 * s && o.x0 < l.x1 && o.bottom > top && o.top < a.bottom);
}

/** besides reports whether line l, wider than block b, a column of text,
 * would take in something set beside b: a line next to b, in the stretch
 * l adds. (In a table, a wide row below a column of cells is let be.) */
function besides(lines: Line[], b: RawBlock, l: Line, s: number): boolean {
  const lo = l.x0 < b.x0 - 3 * s;
  const hi = l.x1 > b.x1 + 3 * s;
  if (!lo && !hi) return false;
  // Justified text: most lines fill the column from edge to edge.
  const full = b.lines.filter((x) => Math.abs(x.x0 - b.x0) < s && Math.abs(x.x1 - b.x1) < s).length;
  if (b.lines.length < 2 || full < 0.6 * b.lines.length || b.x1 - b.x0 < 10 * s) return false;
  return lines.some(
    (o) =>
      o !== l && o.bottom > b.top && o.top < b.bottom &&
      ((hi && o.x0 >= b.x1 && o.x0 < l.x1) || (lo && o.x1 <= b.x0 && o.x1 > l.x0)),
  );
}

/** inside reports whether most of a lies within b. */
function inside(a: RawBlock, b: RawBlock): boolean {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return false;
  return (w * h) / ((a.x1 - a.x0) * (a.bottom - a.top)) > 0.6;
}

// ------------------------------------------------------------ frames
//
// A figure drawn as boxes (panels, a flow chart, a slide) sets its labels
// close, in sizes and fonts paragraphs have: they would be read as one.
// What parts them is what the page paints (paintOf in pagetext.ts): the
// edges of the boxes they are in, and the look each is set in.

/** A stretch of an edge of a frame that shows, not hidden by what is
 * painted over it: across the page at y = at (h), or down it at x = at
 * (v), from from to to. span is how tall the frame is. */
interface Edge {
  at: number;
  from: number;
  to: number;
  span: number;
}

/** The edges of a page's frames, and the frames that show, that text may
 * be set in. */
interface Edges {
  h: Edge[];
  v: Edge[];
  boxes: Frame[];
}

const NO_EDGES: Edges = { h: [], v: [], boxes: [] };

/** A frame of more than this share of its page is its paper, or a
 * background: no figure. */
const PAGE_FRAME = 0.5;

/** edgesOf finds the edges of a page's frames that show: of each frame
 * that shows (a box, a panel, not one taking most of the page), its four
 * edges, or a line's length, less what a fill painted later hides (a
 * panel's drop shadow is behind the panel, but for its rim). An image is a
 * frame text may be set in, but its edges are not taken for any: an icon's
 * transparent or white ground does not show. */
export function edgesOf(p: PageText): Edges {
  const fs = p.frames ?? [];
  if (!fs.length) return NO_EDGES;
  const big = PAGE_FRAME * p.width * p.height;
  const out: Edges = { h: [], v: [], boxes: [] };
  // The fills, by their place in paint order: those painted over a frame
  // may hide its edges.
  const fills = fs.flatMap((g, j) => (g.fill && !g.image ? [j] : []));
  fs.forEach((f, i) => {
    const w = f.x1 - f.x0;
    const h = f.y1 - f.y0;
    if (!f.shows || w * h >= big) return;
    const add = (list: Edge[], at: number, from: number, to: number, across: boolean) => {
      let parts: [number, number][] = [[from, to]];
      for (const j of fills) {
        if (j <= i) continue;
        const g = fs[j]!;
        const [lo, hi, a, b] = across ? [g.y0, g.y1, g.x0, g.x1] : [g.x0, g.x1, g.y0, g.y1];
        if (!(lo < at - 0.5 && hi > at + 0.5) || a >= to || b <= from) continue;
        parts = parts.flatMap(([x, y]): [number, number][] => (b <= x || a >= y ? [[x, y]] : ([[x, Math.min(y, a)], [Math.max(x, b), y]] as [number, number][]).filter(([u, v]) => v - u > 0)));
        if (!parts.length) return;
      }
      for (const [x, y] of parts) if (y - x >= 2) list.push({ at, from: x, to: y, span: h });
    };
    if (w <= 3) return add(out.v, (f.x0 + f.x1) / 2, f.y0, f.y1, false);
    out.boxes.push(f);
    if (f.image) return;
    add(out.h, f.y0, f.x0, f.x1, true);
    add(out.h, f.y1, f.x0, f.x1, true);
    add(out.v, f.x0, f.y0, f.y1, false);
    add(out.v, f.x1, f.y0, f.y1, false);
  });
  return out;
}

/** framed reports whether line l is set in a frame that shows, as a
 * figure's labels are: within it, but for a little of the line's size,
 * and the frame two lines tall and four ems wide at least (not a box
 * around a word, nor a highlight on a line). */
function framed(e: Edges, l: Line): boolean {
  const s = l.size;
  const t = 0.3 * s;
  return e.boxes.some((f) => f.y1 - f.y0 >= 2 * s && f.x1 - f.x0 >= 4 * s && f.x0 - t <= l.x0 && l.x1 <= f.x1 + t && f.y0 - t <= l.top && l.bottom <= f.y1 + t);
}

/** crossed reports whether an edge of a frame runs between line a and line
 * l below it: from under a's baseline to l's top (not through l, as a drop
 * shadow's may), across half of each or more, of a frame taller than a
 * line (not a highlight's). */
function crossed(e: Edges, a: Line, l: Line): boolean {
  if (!e.h.length) return false;
  const s = Math.max(a.size, l.size);
  const lo = a.base + 0.1 * s;
  const hi = l.top + 0.3 * s;
  const over = (x: Edge, m: Line) => Math.min(x.to, m.x1) - Math.max(x.from, m.x0) >= Math.min(0.5 * (m.x1 - m.x0), 2 * m.size);
  return e.h.some((x) => x.at > lo && x.at < hi && x.span >= 1.8 * s && over(x, a) && over(x, l));
}

/** walled reports whether a frame's edge runs down between x0 and x1, the
 * ends of two pieces of a line at y, its middle: an edge taller than a few
 * lines, so a box around a word parts nothing. */
function walled(e: Edges, x0: number, x1: number, y: number, s: number): boolean {
  return e.v.some((x) => x.at > x0 - 0.1 * s && x.at < x1 + 0.1 * s && x.from < y && x.to > y && x.to - x.from >= 3 * s);
}

/** apart reports whether an edge of a frame runs between a block and the
 * one it is inside of, as inside has it: between a line of one and the
 * nearest line of the other above or below it. */
function apart(e: Edges, a: RawBlock, b: RawBlock): boolean {
  if (!e.h.length) return false;
  for (const l of a.lines)
    for (const m of b.lines) {
      const [hi, lo] = m.base < l.base ? [m, l] : [l, m];
      if (lo.base - hi.base > 0.3 * Math.max(l.size, m.size) && crossed(e, hi, lo)) return true;
    }
  return false;
}

/** plainInk reports whether a colour is the text's own ink, which the
 * translation's stands for: black or close to it (a dark grey, a very dark
 * blue), white or close to it (text on a dark box), or none known. */
export function plainInk(c: string): boolean {
  if (!/^#[0-9a-f]{6}$/i.test(c)) return true;
  const v = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const hi = Math.max(...v);
  const lo = Math.min(...v);
  return (hi <= 0x40 && hi - lo <= 0x20) || lo >= 0xf0;
}

/** lookOf is the look most of a line's text is set in, math aside: in a
 * monospaced font or not, bold (or drawn heavy) or not, in italics or not,
 * and its colour, if not the text's own ink. */
function lookOf(l: Line): string {
  const byFont = new Map<string, Run>();
  for (const r of l.runs) byFont.set(r.font, r);
  const n = new Map<string, number>();
  for (let i = 0; i < l.text.length; i++) {
    const r = byFont.get(l.fonts[i] ?? "");
    if (!r || r.math || /\s/.test(l.text[i]!)) continue;
    const c = l.colors[i] ?? "";
    const k = `${+r.mono}${+(r.bold || !!l.heavy[i])}${+r.italic}${plainInk(c) ? "" : c}`;
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return maxKey(n) ?? "";
}

/** A figure's label: a few words and a colon, its value set after it. */
const labelEndRE = /^[^:：]{2,40}[:：]$/;

/** figureLabel reports whether line l is a label in a figure (framed): a
 * few words, with letters, and a colon. */
function figureLabel(l: Line): boolean {
  return !!l.framed && labelEndRE.test(l.text) && l.text.split(" ").length <= 5 && (l.text.match(/\p{L}/gu) ?? []).length >= 3;
}

/** boxTitle reports whether block b is the title of a box or a panel: a
 * line or two, of two words or more, in a frame, all in bold, not much
 * smaller than the body text, with no math. lookBreak, or the frame's
 * edge, parts it from the text under it, as a figure's label. */
function boxTitle(b: RawBlock, st: Stats): boolean {
  if (b.lines.length > 2) return false;
  for (const l of b.lines) {
    if (!l.framed || l.size < 0.75 * st.size || l.runs.some((r) => r.math && r.str.trim())) return false;
    if (!l.runs.every((r, k) => !r.str.trim() || r.bold || r.heavy.every(Boolean) || (k > 0 && /^\W+$/.test(r.str.trim())))) return false;
  }
  return b.text.split(" ").filter((w) => /\p{L}{2}/u.test(w)).length >= 2;
}

/** lookBreak tells how line l, below line a, goes on in a figure (both
 * framed), where its labels are set close: as text goes on ("join"), in
 * the same look, or carrying on a's sentence; on a line of its own
 * ("break"), after a label of a few words that ends in a colon ("End-
 * effector state:", then the state, in code); or not at all ("split"), in
 * another look: in code or not, bold or not, in italics or not, in another
 * colour or size. Outside a figure, text goes on whatever its look:
 * a paragraph's code and coloured words are no labels. */
function lookBreak(a: Line, l: Line): "join" | "break" | "split" {
  if (!a.framed || !l.framed) return "join";
  const same = lookOf(a) === lookOf(l) && Math.abs(a.size - l.size) <= 0.08 * Math.max(a.size, l.size);
  if (same) return "join";
  if (figureLabel(a)) return "break";
  if (!terminal.test(a.text) && continues(a, l)) return "join";
  return "split";
}

function joinLines(lines: Line[], breaks?: ReadonlySet<number>): Styled {
  const out: Styled = { text: "", fonts: [], scripts: [], under: [], colors: [], heavy: [] };
  lines.forEach((l, i) => {
    const s = out.text;
    const t = l.text;
    if (!s) {
      out.text = t;
      out.fonts = l.fonts.slice();
      out.scripts = l.scripts.slice();
      out.under = l.under.slice();
      out.colors = l.colors.slice();
      out.heavy = l.heavy.slice();
      return;
    }
    if (breaks?.has(i)) {
      append(out, "\n", "");
    } else if (/\p{L}-$/u.test(s) && /^\p{Ll}/u.test(t)) {
      // hyphenated at the line's end
      out.text = s.slice(0, -1);
      out.fonts.pop();
      out.scripts.pop();
      out.under.pop();
      out.colors.pop();
      out.heavy.pop();
    } else if (urlTail.test(s) && urlHead.test(t)) {
      // a URL broken without a hyphen: no space in it
    } else if (!(/[　-鿿]$/.test(s) && /^[　-鿿]/.test(t))) append(out, " ", "");
    out.text += t;
    out.fonts.push(...l.fonts);
    out.scripts.push(...l.scripts);
    out.under.push(...l.under);
    out.colors.push(...l.colors);
    out.heavy.push(...l.heavy);
  });
  return out;
}

/** normalizeBlockText is a block's text in NFKC, its white space squeezed,
 * but for the line breaks of a line list (lineBreaks). */
function normalizeBlockText(s: string): string {
  const n = s.normalize("NFKC");
  if (!n.includes("\n")) return n.replace(/\s+/g, " ").trim();
  return n
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// A line opening with a Unicode superscript/footnote mark or an explicit
// numbered/bracketed item marker (e.g. `¹University`, `∗ Equal contribution`,
// `[12] Author`, `(a) ...`).
const lineMarkerRE = /^(?:[¹²³⁴⁵⁶⁷⁸⁹⁰∗†‡§¶*]\s*\S|\[\d{1,3}\]\s+\S|\(\d{1,2}\)\s+\S|\([a-z]\)\s+\S)/;
// A numbered bibliography entry opening a line inside a reference block.
const refEntryRE = /^\[\d{1,3}\]\s+\S/;
// A short "Label: value" metadata line (e.g. `Date: June 18, 2026`,
// `Author E-mails: ...`, `Project Page: https://...`, `Code: https://...`).
const labelLineRE = /^[\p{Lu}][\p{L}\p{N}\s\-_/().]{0,26}:\s+\S/u;
// Words that leave a prose sentence hanging at the end of a wrapped line.
const hangsRE = /(?:\p{L}-|\b(?:a|an|the|of|in|on|at|for|to|with|and|or|by|from|that|which|is|are|as|but|not|their|our|its|this|these|those))$/iu;

function isLabelLine(l: Line): boolean {
  if (!labelLineRE.test(l.text)) return false;
  const label = l.text.slice(0, l.text.indexOf(":"));
  if (/[.?!;,]/.test(label)) return false;
  return label.trim().split(/\s+/).length <= 4;
}

function isMarkerLine(l: Line): boolean {
  return l.scripts[0] === 1 || lineMarkerRE.test(l.text);
}

/** Conservative upper bound on the width of a line's first word, used to
 * check whether the preceding line had room to keep going without wrapping. */
function firstWordWidth(l: Line): number {
  const tok = l.text.split(" ")[0] ?? "";
  return tok.length * l.size * 0.55;
}

/**
 * lineBreaks finds the lines of a line list that its text starts on a line
 * of their own, by their index in b.lines: each item of a list of
 * affiliations or notes with superscripts or marks, each "Label: value"
 * line of metadata (Date: …, Code: …), each entry of a block of
 * references, and each line of a short list whose lines end well short of
 * its edge with no sentence going on past them. A paragraph of prose, a
 * heading or a caption has none.
 */
function lineBreaks(b: RawBlock): Set<number> {
  const empty = new Set<number>();
  const ls = b.lines;
  if (ls.length < 2 || b.kind === "heading" || b.kind === "caption" || b.kind === "cell" || b.kind === "skip") return empty;
  const s = b.size;
  // Every line must sit on its own baseline (skip paragraphs with inline
  // math fragments merged in by inside()).
  for (let i = 1; i < ls.length; i++) if (ls[i]!.base - ls[i - 1]!.base < 0.6 * s) return empty;
  const minX = Math.min(...ls.map((l) => l.x0));
  const maxX = Math.max(...ls.map((l) => l.x1));
  const midX = (minX + maxX) / 2;
  const leftAligned = ls.every((l) => l.x0 - minX <= 2.5 * s);
  const centered = ls.every((l) => Math.abs((l.x0 + l.x1) / 2 - midX) <= 2.5 * s);
  if (!leftAligned && !centered) return empty;

  // 1. Marked items: leading superscripts (affiliations), footnote marks, or
  // numbered/bracketed entries. Only break before marked lines, so a long
  // item that wraps onto a second line stays joined with its continuation.
  const markers = ls.map(isMarkerLine);
  const markerCount = markers.filter(Boolean).length;
  if (markerCount >= 2) {
    const out = new Set<number>();
    for (let i = 1; i < ls.length; i++) if (markers[i]) out.add(i);
    if (out.size) return out;
  }
  if (b.kind === "reference") {
    const out = new Set<number>();
    for (let i = 1; i < ls.length; i++) if (refEntryRE.test(ls[i]!.text)) out.add(i);
    if (out.size) return out;
  }

  // 2. Key-value metadata blocks (`Date: ...`, `Author E-mails: ...`, etc.).
  const labels = ls.map(isLabelLine);
  const labelCount = labels.filter(Boolean).length;
  if (labelCount >= 2 && labelCount >= ls.length * 0.5) {
    const out = new Set<number>();
    for (let i = 1; i < ls.length; i++) if (labels[i]) out.add(i);
    if (out.size) return out;
  }

  // 3. Short ragged non-wrapping lines: no sentence continues across a line
  // break, and most non-last lines leave clear room for the next line's
  // first word within the block's own measure.
  const allLower = ls.every((l) => /^\p{Ll}/u.test(l.text));
  const nonLast = ls.length - 1;
  let forced = 0;
  let continuations = 0;
  for (let i = 0; i < nonLast; i++) {
    const a = ls[i]!;
    const next = ls[i + 1]!;
    const cont =
      (/\p{L}-$/u.test(a.text) && /^\p{Ll}/u.test(next.text)) ||
      (urlTail.test(a.text) && urlHead.test(next.text)) ||
      (!allLower && !terminal.test(a.text) && (/^\p{Ll}/u.test(next.text) || hangsRE.test(a.text)));
    if (cont) {
      continuations++;
      continue;
    }
    const avail = leftAligned ? maxX - a.x1 : maxX - minX - (a.x1 - a.x0);
    if (avail > firstWordWidth(next) + 1.2 * s) forced++;
  }
  const enough = forced >= Math.max(1, Math.ceil(nonLast * 0.6)) && (ls.length >= 3 || maxX - minX < 26 * s);
  if (continuations === 0 && enough) {
    const out = new Set<number>();
    for (let i = 1; i < ls.length; i++) out.add(i);
    return out;
  }
  return empty;
}

function finishBlock(b: RawBlock, st: Stats) {
  b.styled = joinLines(b.lines);
  b.text = b.styled.text.normalize("NFKC").replace(/\s+/g, " ").trim();
  b.size = median(b.lines.map((l) => l.size));
  let chars = 0;
  for (const l of b.lines)
    for (const r of l.runs) {
      const n = r.str.trim().length;
      b.fonts.set(r.font, (b.fonts.get(r.font) ?? 0) + n);
      chars += n;
    }
  for (const [k, n] of b.fonts) b.fonts.set(k, n / Math.max(chars, 1));
  const text = b.text;
  const item = bulletRE.test(text) || dashRE.test(text);
  const t = tally(b);
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const visible = text.replace(/\s/g, "").length;
  if (b.heading && b.lines.length <= 3) {
    b.kind = letters >= 2 ? "heading" : "skip";
    return;
  }
  if (captionRE.test(text)) {
    b.kind = "caption";
    return;
  }
  // A figure's label ("RGB image:", or "End-effector state:" with the
  // state, in code, below it) is translated, however few its words.
  if ((figureLabel(b.lines[0]!) || boxTitle(b, st)) && letters >= 4) {
    b.kind = "text";
    return;
  }
  // A list item or a labelled paragraph ("Definition 3.1 …") reads as text
  // by its words, however much math it has; an item may be two words long
  // ("• Coverage functions").
  const labelled = t.words >= 5 && (item || starter.test(text) || runInLabel.test(text));
  if (letters < 4 || letters / Math.max(visible, 1) < 0.5) b.kind = "skip";
  else if (listing(b)) b.kind = "skip";
  // Labels, equations, table cells, contents, code: few characters are set
  // in text fonts, or few of the tokens that are are words. (The math's own
  // tokens, a sentence's "S1," and "|Si|", count for neither.)
  else if (t.words < (item ? 2 : 3) || t.textChars < 0.35 || (t.words < 0.45 * t.text && !labelled)) b.kind = "skip";
  else if (b.size < st.size * 0.78 && t.words < 10) b.kind = "skip"; // small figure text
  else b.kind = "text";
}

/** A block's tokens (its text split at spaces), as finishBlock weighs
 * them: those set mostly in fonts of mathematics (mathFont) are the math's,
 * and the others, the text's, are words or not. */
interface Tally {
  /** Tokens set mostly in text fonts. */
  text: number;
  /** Words among them. */
  words: number;
  /** The share of the visible characters set in text fonts. */
  textChars: number;
}

// A word: letters, maybe hyphenated or with an apostrophe ("budget-additive",
// "model's"), or an abbreviation ("i.e.,", "e.g.", "w.r.t."), maybe in
// brackets or quotes or followed by a stop. The article "a" is a word too;
// other single letters are variables.
const wordRE = /^[("“'‘[]*(?:\p{L}{2,}(?:[-'’]\p{L}+)*|(?:\p{L}\.){2,}\p{L}?|a)[)"”'’\]]*[.,;:!?]*[)"”'’\]]*$/u;
// Operator names the math sets upright, in the text font: not words.
const operatorRE = /^(?:arg|max|min|exp|log|ln|lim|sup|inf|det|diag|tr|Pr|sin|cos|tan|mod)\b/;

function tally(b: RawBlock): Tally {
  const math = new Set<string>();
  for (const l of b.lines) for (const r of l.runs) if (r.math) math.add(r.font);
  const { text, fonts } = b.styled;
  const out: Tally = { text: 0, words: 0, textChars: 0 };
  let visible = 0;
  let textChars = 0;
  for (const m of text.matchAll(/\S+/g)) {
    const tok = m[0];
    let n = 0;
    for (let i = m.index; i < m.index + tok.length; i++) if (math.has(fonts[i] ?? "")) n++;
    visible += tok.length;
    textChars += tok.length - n;
    if (n >= tok.length / 2) continue;
    out.text++;
    const t = tok.normalize("NFKC");
    if (wordRE.test(t) && !operatorRE.test(t)) out.words++;
  }
  out.textChars = textChars / Math.max(visible, 1);
  return out;
}

/** listing reports whether a block is an algorithm's listing: it has
 * comments ("▷ Initialize the set"), or lines numbered "3:" ("3: for i = 1
 * → n do"), the way algorithmic sets them. */
function listing(b: RawBlock): boolean {
  return b.text.includes("▷") || b.lines.filter((l) => /^\d{1,2}:(?:\s|$)/.test(l.text)).length >= 2;
}

/** order puts a page's blocks in reading order: full-width blocks split the
 * page into bands, read column by column. */
function order(blocks: RawBlock[], pageWidth: number): RawBlock[] {
  if (!blocks.length) return [];
  // The text area, from the paragraphs (figure labels may stray).
  const body = blocks.filter((b) => b.kind === "text" || b.kind === "caption");
  const ref = body.length ? body : blocks;
  const minX = Math.max(0, Math.min(...ref.map((b) => b.x0)));
  const maxX = Math.min(pageWidth, Math.max(...ref.map((b) => b.x1)));
  const width = Math.max(maxX - minX, pageWidth * 0.3);
  const mid = minX + width / 2;
  const sorted = blocks.slice().sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const out: RawBlock[] = [];
  let band: RawBlock[] = [];
  const flush = () => {
    const left = band.filter((b) => (b.x0 + b.x1) / 2 < mid);
    const right = band.filter((b) => (b.x0 + b.x1) / 2 >= mid);
    out.push(...left, ...right);
    band = [];
  };
  for (const b of sorted) {
    if (b.x1 - b.x0 > 0.55 * width && b.x0 < mid && b.x1 > mid) {
      flush();
      out.push(b);
    } else band.push(b);
  }
  flush();
  return out;
}

/** analyze finds the blocks of a whole document. */
export function analyze(pages: PageText[]): Layout {
  const allEdges = pages.map((p) => edgesOf(p));
  const allLines = pages.map((p, i) => linesOf(p, allEdges[i]));
  // The body text's size and font: the most common, by characters.
  const sizes = new Map<number, number>();
  const fonts = new Map<string, number>();
  for (const lines of allLines)
    for (const l of lines) {
      const n = l.text.length;
      const k = Math.round(l.size * 2) / 2;
      sizes.set(k, (sizes.get(k) ?? 0) + n);
      fonts.set(l.font, (fonts.get(l.font) ?? 0) + n);
    }
  const st: Stats = { size: maxKey(sizes) ?? 10, font: maxKey(fonts) ?? "" };
  // Bold, italic and monospaced faces, other than the body text's.
  const faces: Faces = { bold: new Set(), italic: new Set(), mono: new Set(), math: new Set(), body: st.font };
  for (const lines of allLines)
    for (const l of lines)
      for (const r of l.runs) {
        if (r.font === st.font) continue;
        if (r.bold) faces.bold.add(r.font);
        if (r.italic) faces.italic.add(r.font);
        if (r.mono) faces.mono.add(r.font);
        if (r.math) faces.math.add(r.font);
      }

  // Each page's tables first: their lines are cells, not paragraphs.
  const ordered: RawBlock[] = [];
  pages.forEach((p, i) => {
    const lines = allLines[i]!;
    const tables = tablesOf(lines, p.rules ?? [], p.fonts ?? {});
    for (const t of tables) t.cells = cellsOf(t, i + 1, p.rules ?? [], p.fonts ?? {});
    const taken = new Set(tables.flatMap((t) => [...t.lines]));
    const rest = taken.size ? lines.filter((l) => !taken.has(l)) : lines;
    ordered.push(...orderTables(blocksOf(i + 1, rest, st, allEdges[i]), tables, p.width));
  });

  // Page 1: above the abstract, the title is translated, not the authors,
  // affiliations and notices.
  const abs = ordered.find((b) => b.page === 1 && /^abstract\b/i.test(b.text));
  if (abs) {
    const above = ordered.filter((b) => b.page === 1 && b !== abs && b.bottom <= abs.top + 1);
    const title = Math.max(0, ...above.map((b) => b.size));
    for (const b of above) {
      if (b.kind === "cell") continue;
      if (b.size >= title * 0.95 && /\p{L}{2}/u.test(b.text)) b.kind = "heading";
      else b.kind = "skip";
    }
  }
  // References and appendices:
  // - "References" / "Bibliography" marks bibliography entries as kind "reference"
  //   until the next real heading, which begins the appendix (most arXiv papers
  //   put appendices after references).
  // - Explicit appendix headings ("Appendix", "Supplementary Material", "附录",
  //   "A. Proofs", "Appendix A: ...", or "A Details ..." after numbered body
  //   sections) also begin the appendix when placed before references.
  // - References themselves stay kind "reference" and are never marked appendix,
  //   even if another References section appears inside the appendix.
  const headingStyle = (b: RawBlock) => {
    let total = 0;
    let bold = 0;
    let italic = 0;
    for (const l of b.lines)
      for (const r of l.runs) {
        const n = r.str.trim().length;
        total += n;
        if (r.bold || r.heavy.some(Boolean)) bold += n;
        if (r.italic) italic += n;
      }
    return { bold: total > 0 && bold >= 0.5 * total, italic: total > 0 && italic >= 0.5 * total };
  };
  let inToc = false;
  const tocHeadings = new Set<string>();
  let seenBody = false;
  let seenNumberedSection = false;
  let topSectionSize = 0;
  let inRefs = false;
  let refsSize = 0;
  let inAppendix = false;
  const isLetterSpaceAppendix = (idx: number): boolean => {
    if (!seenNumberedSection) return false;
    const cur = ordered[idx]!;
    let laterTopArabic = false;
    for (let j = idx + 1; j < ordered.length; j++) {
      const n = ordered[j]!;
      if (n.kind !== "heading") continue;
      if (referencesRE.test(n.text)) break;
      if (/^(?:B\.?\s+\p{Lu}|A\.\d+\.?\s+\p{L})/u.test(n.text)) return true;
      if (topArabicSectionRE.test(n.text) && n.size >= topSectionSize * 0.92) laterTopArabic = true;
    }
    return !laterTopArabic && cur.size >= topSectionSize * 0.92;
  };
  for (let i = 0; i < ordered.length; i++) {
    const b = ordered[i]!;
    if (b.kind === "skip") continue;
    if (inToc) {
      if (b.kind === "heading") {
        if (tocHeadings.has(b.text)) {
          inToc = false;
        } else {
          tocHeadings.add(b.text);
          continue;
        }
      } else if (b.kind === "text" && !/\.\s*\.\s*\.\s*\d+$/.test(b.text) && !/^(?:\d+(?:\.\d+)*|[A-Z])\s+.+\s+\d+$/.test(b.text)) {
        inToc = false;
      } else {
        continue;
      }
    }
    if (!inAppendix && !inRefs && b.kind === "heading" && tocRE.test(b.text)) {
      inToc = true;
      tocHeadings.clear();
      continue;
    }
    if (b.kind === "heading" && referencesRE.test(b.text)) {
      inRefs = true;
      refsSize = b.size;
      continue;
    }
    if (inRefs) {
      const style = b.kind === "heading" ? headingStyle(b) : null;
      const endsRefs =
        b.kind === "heading" &&
        !/^\[\d+\]/.test(b.text) &&
        !/-\s*$/.test(b.text) &&
        (appendixHeadingRE.test(b.text) ||
          letterDotAppendixRE.test(b.text) ||
          b.size >= Math.max(refsSize * 0.92, st.size * 1.08) ||
          (!!style?.bold && !style.italic));
      if (endsRefs) {
        inRefs = false;
        inAppendix = true;
      } else {
        if (b.kind !== "cell") b.kind = "reference";
        continue;
      }
    }
    if (!inAppendix && seenBody && b.kind === "heading") {
      if (appendixHeadingRE.test(b.text) || letterDotAppendixRE.test(b.text) || (letterSpaceAppendixRE.test(b.text) && isLetterSpaceAppendix(i))) {
        inAppendix = true;
      }
    }
    if (inAppendix) {
      b.appendix = true;
    } else {
      if (b.kind === "text") seenBody = true;
      if (b.kind === "heading" && topArabicSectionRE.test(b.text)) {
        seenNumberedSection = true;
        topSectionSize = Math.max(topSectionSize, b.size);
      }
    }
  }

  // Line-list blocks keep their explicit line breaks in block text.
  for (const b of ordered) {
    const breaks = lineBreaks(b);
    if (b.breaks && b.kind !== "heading" && b.kind !== "skip") b.lines.forEach((l, i) => b.breaks!.has(l) && i > 0 && breaks.add(i));
    if (!breaks.size) continue;
    b.styled = joinLines(b.lines, breaks);
    b.text = normalizeBlockText(b.styled.text);
  }

  // Paragraphs a break cut in two, to be translated as one.
  const next = new Map<RawBlock, RawBlock>();
  ordered.forEach((a, i) => {
    const f = following(ordered, i);
    if (f && goesOn(ordered, i, f.j, f.labels, st, pages)) next.set(a, ordered[f.j]!);
  });

  const blocks: Block[] = [];
  const ids = new Map<RawBlock, number>();
  for (const b of ordered) {
    if (b.kind === "skip") continue;
    ids.set(b, blocks.length);
    const pad = 0.6;
    const underlines = b.lines.flatMap((l) =>
      (l.underlines ?? []).map((u) => ({ x: round(u.x0), y: round(u.y0), w: round(u.x1 - u.x0), h: round(u.y1 - u.y0) })),
    );
    blocks.push({
      id: blocks.length,
      page: b.page,
      x: round(b.x0 - pad),
      y: round(b.top - pad),
      w: round(b.x1 - b.x0 + 2 * pad),
      h: round(b.bottom - b.top + 2 * pad),
      size: round(b.size),
      lines: b.lines.length,
      kind: b.kind,
      ...(b.align ? { align: b.align } : {}),
      text: b.kind === "heading" ? unmarked(b.text) : markup(b.styled, b.text, faces),
      ...(underlines.length ? { underlines } : {}),
      ...(b.appendix ? { appendix: true as const } : {}),
    });
  }
  for (const [a, b] of next) blocks[ids.get(a)!]!.next = ids.get(b)!;
  return { version: LAYOUT_VERSION, pages: pages.map((p) => ({ w: round(p.width), h: round(p.height) })), blocks };
}

// A paragraph's end: a sentence's, maybe followed by a footnote mark.
const ends = /[.!?:;。！？：；]["”’')\]]*(?:\s?(?:\d{1,2}|[*†‡§]))?$/;
// The start of a list item: a bullet, "(a) ", "(ii) ", "2) ", "3. ".
const listStart = /^(?:[•·▪◦‣∙●○■□►▶✓✔\-–—*]|\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})\)\s|\d{1,2}\.\s)/;

/** sameSize reports whether two blocks are set in the same size. */
function sameSize(a: RawBlock, b: RawBlock): boolean {
  return Math.abs(a.size - b.size) <= Math.max(0.25, 0.03 * a.size);
}

/** following finds the block a text block would go on in: the next text
 * block of its size in reading order, on its page or the next, past
 * figures, tables, captions, text of other sizes (footnotes, table cells,
 * figure labels) or of no sentences (table rows), and the labels and cells
 * of a figure or table above its caption, but not past a heading. labels
 * tells whether it went past headings that are a figure's labels. */
function following(ordered: RawBlock[], i: number): { j: number; labels: boolean } | undefined {
  const a = ordered[i]!;
  if (a.kind !== "text") return undefined;
  let labels = false;
  for (let j = i + 1; j < ordered.length; j++) {
    const c = ordered[j]!;
    if (c.page > a.page + 1) return undefined;
    if (c.kind === "skip" || c.kind === "caption" || c.kind === "cell") continue;
    if ((c.kind === "text" || c.kind === "heading") && inFigure(ordered, j, a.x1 - a.x0)) {
      labels ||= c.kind === "heading";
      continue;
    }
    if (c.kind !== "text") return undefined;
    if (sameSize(a, c) && prose(c.text)) return { j, labels };
  }
  return undefined;
}

/** inFigure reports whether block k is text inside a figure or table: a
 * label (a heading's look), a row of no sentences, or a short cell
 * narrower than the column (width) that ends no sentence, which, past more
 * such blocks, leads to a caption on its page set below it and spanning
 * it. A paragraph's last lines above a figure end a sentence. */
function inFigure(ordered: RawBlock[], k: number, width: number): boolean {
  const c = ordered[k]!;
  const short = (b: RawBlock) =>
    b.kind === "skip" ||
    b.kind === "cell" ||
    b.kind === "heading" ||
    (b.kind === "text" && (!prose(b.text) || (b.lines.length <= 2 && b.x1 - b.x0 < 0.7 * width && !ends.test(b.text))));
  if (!short(c)) return false;
  for (let j = k + 1; j < ordered.length && j <= k + 30; j++) {
    const d = ordered[j]!;
    if (d.page !== c.page) return false;
    if (d.kind === "caption") return d.top >= c.bottom - 1 && c.x0 >= d.x0 - d.size && c.x1 <= d.x1 + d.size;
    if (!short(d)) return false;
  }
  return false;
}

// A paragraph that opens with a label, as a proof or a theorem does.
const starter =
  /^(?:Proof|Lemma|Theorem|Definition|Corollary|Proposition|Claim|Assumption|Remark|Example|Note|Fact|Conjecture|Observation|Hypothesis|Case|Step)\b[^.:]{0,30}[.:]/;

/** goesOn reports whether text block j, the one following block i,
 * carries on i's paragraph: i breaks off mid-sentence with a full last
 * line, j is set in the same fonts and size and does not begin a
 * paragraph, and j is where the text goes on after a break (the next page,
 * the top of the next column, just below i past a table or figure set
 * beside it, or past a figure or table placed in the column), with no
 * displayed equation in between. Past a figure's labels (labels), which
 * look like headings, only a lower-case start or a hyphen will do. */
function goesOn(ordered: RawBlock[], i: number, j: number, labels: boolean, st: Stats, pages: PageText[]): boolean {
  const a = ordered[i]!;
  const b = ordered[j]!;
  if (!!a.appendix !== !!b.appendix) return false;
  const s = a.size;
  // Body text only, in the same fonts (emphasis aside): not table cells,
  // figure text, line lists, an algorithm or a theorem set in italics.
  if (a.text.includes("\n") || b.text.includes("\n")) return false;
  if (a.size < 0.9 * st.size || !sameSize(a, b) || overlap(a.fonts, b.fonts) < 0.4) return false;
  if (ends.test(a.text) || !prose(a.text)) return false;
  // The last line with words in it: a stray math glyph (the radical of a
  // root) can sit on a line of its own.
  const worded = a.lines.filter((l) => /[\p{L}\d].*[\p{L}\d].*[\p{L}\d]/u.test(l.text));
  const last = (worded.length ? worded : a.lines)[(worded.length || a.lines.length) - 1]!;
  if (last.x1 < a.x1 - 2 * s) return false; // a paragraph's short last line
  if ((listStart.test(b.text) && !inlineItem(a.text, b.text)) || numbered.test(b.text) || runInLabel.test(b.text) || captionRE.test(b.text) || starter.test(b.text))
    return false;
  const lower = /^\p{Ll}/u.test(b.text) || /\p{L}-$/u.test(a.text);
  if (labels && !lower) return false;
  if (!lower) {
    // Without a lower-case start or a hyphen, b must have the shape of a
    // paragraph's middle: two lines or more, the first not indented (as
    // paragraphs open), about as wide as a (a narrow block there is a
    // table's), after a line of a as wide as b's.
    if (b.lines.length < 2 || !/^[\p{L}\d(\[“"‘'$]/u.test(b.text)) return false;
    if (b.x1 - b.x0 < 0.75 * (a.x1 - a.x0)) return false;
    if (a.lines.length < 2 && a.x1 - a.x0 < 0.9 * (b.x1 - b.x0)) return false;
    const left = Math.min(...b.lines.slice(1).map((l) => l.x0));
    if (b.lines[0]!.x0 > left + 0.7 * s) return false;
  }
  const across = (x: RawBlock, y: RawBlock) => Math.min(x.x1, y.x1) - Math.max(x.x0, y.x0) > 0.5 * Math.min(x.x1 - x.x0, y.x1 - y.x0);
  // Just below: the paragraph was cut where a table beside it ends.
  if (b.page === a.page && across(a, b) && b.top >= a.bottom - 0.5 * s && b.top - a.bottom < 0.8 * s) return true;
  // What lies in the gap, in reading order: below a in its column, or above
  // b in its. A caption tells of a figure or table; anything else set apart
  // in the text's size (not page numbers and running heads, in the
  // margins, nor math in the footnotes), of a displayed equation the
  // sentence runs on around.
  const gap = (c: RawBlock) =>
    (c.page === a.page && c.top >= a.bottom - 1 && across(a, c)) || (c.page === b.page && c.bottom <= b.top + 1 && across(b, c));
  let notes = Infinity;
  for (let k = i + 1; k < j; k++) {
    const c = ordered[k]!;
    if (c.page === a.page && c.kind === "text" && c.size < a.size && gap(c)) notes = Math.min(notes, c.top);
  }
  let caption = false;
  let apart = false;
  for (let k = i + 1; k < j; k++) {
    const c = ordered[k]!;
    if (!gap(c) || (c.page === a.page && c.top >= notes - 0.5 * s)) continue;
    const h = pages[c.page - 1]!.height;
    if (c.kind === "caption") caption = true;
    else if ((c.kind === "skip" || c.kind === "cell" || !prose(c.text)) && c.size >= 0.9 * s && c.top > 0.09 * h && c.bottom < 0.91 * h) apart = true;
  }
  if (apart && !caption) return false;
  if (b.page === a.page + 1) return true;
  if (b.page !== a.page) return false;
  // The top of the next column; or further down the column, past a figure
  // or table placed in it.
  if (b.top < a.bottom - s && b.x0 > a.x1 - 2 * s) return true;
  return caption && across(a, b) && b.top > a.bottom;
}

/** inlineItem reports whether b, which opens like a list item, "(4) …",
 * goes on an enumeration run into a's sentence: a names the item before,
 * "(3)". */
function inlineItem(a: string, b: string): boolean {
  const m = /^(\(?)(\d{1,2}|[a-z])\)\s/.exec(b);
  if (!m) return false;
  const n = m[2]!;
  const prev = /\d/.test(n) ? String(Number(n) - 1) : String.fromCharCode(n.charCodeAt(0) - 1);
  return a.includes(`${m[1]}${prev})`);
}

/** prose reports whether text reads as running text, not a table's row
 * of names: in a cased script, many words are in lower case. */
function prose(text: string): boolean {
  const words = text.split(/\s+/).filter((w) => /^[(\[“"‘']?[\p{Lu}\p{Ll}]/u.test(w));
  if (words.length < 3) return true;
  return words.filter((w) => /^[(\[“"‘']?\p{Ll}/u.test(w)).length >= 0.4 * words.length;
}

/** overlap is the share of text two font mixes have in common. */
function overlap(a: Map<string, number>, b: Map<string, number>): number {
  let n = 0;
  for (const [k, x] of a) n += Math.min(x, b.get(k) ?? 0);
  return n;
}

function round(x: number) {
  return Math.round(x * 100) / 100;
}

// ------------------------------------------------------------ tables
//
// A table's text is not paragraphs: each of its cells is read on its own,
// across a row, and a column of row names is no paragraph, however close its
// lines are set. So the tables of a page are found first, from its lines,
// and each cell of text in them becomes a block of its own (kind "cell"),
// laid out in the cell's box; their numbers are not translated, and make no
// block. Finding them is conservative: a table is a run of rows with
// numbers in them, the numbers of its rows lined up, right below its
// caption ("Table 2: …") or right above it.

/** A table's caption: its label, "Table 3:", "Table 1 Harness study …",
 * "TABLE II.", then a stop or a capitalised word, so not a sentence that
 * names a table ("Table 6 demonstrates …"). */
const tableCaptionRE = /^(?:Table|TABLE)\s*(?:[A-Z]?\d+(?:\.\d+)?|[IVXL]+)(?=\s*[.:|]|\s+[\p{Lu}(]|$)/u;
/** The marks a table writes for a missing or failed value. */
const placeholderRE = /^(?:[-–—−]+|[✓✔✗✘×]|N\/A|n\/a|OOM|OOT|NaN|∞)$/;
/** A word of a cell that is worth translating: in lower or title case, so
 * not a name set in capitals or in camel case (PiQA, COPA, FlexGen), nor a
 * model's (GPT-5.4, OPT-13B). */
const cellWordRE = /^[(\["“'‘]*\p{Lu}?\p{Ll}{2,}(?:[-'’]\p{Ll}+)*[)\]"”'’.,;:!?%]*$/u;

/** How far apart, in ems, the pieces of a row are to be cells of their own
 * as rows are first read (rowOf): more than a space between words. */
const CELL_GAP = 0.6;
/** The most rows of text a table may have in a row (headings and the names
 * of groups of rows), and before its first row of numbers. */
const TEXT_ROWS = 4;
/** The furthest apart, in ems, two rows of a table may be, baseline to
 * baseline, and how far below (or above) its caption its first row is. */
const ROW_GAP = 2.5;
const CAPTION_GAP = 5;

/** A stretch of a table's row: runs set close together, as one cell. */
interface Piece {
  runs: Run[];
  /** Where its ink starts and ends: the runs' trailing spaces left out. */
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  line: Line;
  /** It is a number, or a mark that stands for one (dataLike). */
  data: boolean;
}

/** A row of a table: the lines on one baseline, split into pieces. */
interface TableRow {
  lines: Line[];
  pieces: Piece[];
  base: number;
  top: number;
  bottom: number;
  size: number;
}

/** A table found on a page: its rows, the lines they take, and its box. */
interface Table {
  rows: TableRow[];
  lines: Set<Line>;
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  /** Its cells of text, in reading order (cellsOf). */
  cells: RawBlock[];
}

/** dataLike reports whether a cell's text is a number, or a mark that
 * stands for one: digits with little else ("82.9", "0.6 (8, C)", "6.7B"),
 * or a dash, a tick, "OOM". */
function dataLike(text: string): boolean {
  const s = text.replace(/\s+/g, "");
  if (!s) return false;
  if (placeholderRE.test(s)) return true;
  const digits = (s.match(/\d/g) ?? []).length;
  return digits > 0 && letters(s) <= 0.3 * s.length;
}

/** inkOf is where a run's characters start and end, its leading and
 * trailing spaces left out: pdf.js gives a cell's run with the space after
 * it, as wide as the gap to the next column. */
function inkOf(r: Run, fonts: Record<string, FontInfo>): [number, number] | null {
  const a = r.str.search(/\S/);
  if (a < 0) return null;
  const b = r.str.trimEnd().length;
  if (a === 0 && b === r.str.length) return [r.x0, r.x1];
  const e = charEdges(r, fonts[r.font]?.widths);
  return [e[a]!, e[b]!];
}

/** inkLine is a line's ink, from the first character of its runs to the
 * last. */
function inkLine(l: Line, fonts: Record<string, FontInfo>): [number, number] {
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const r of l.runs) {
    const k = inkOf(r, fonts);
    if (k) ((x0 = Math.min(x0, k[0])), (x1 = Math.max(x1, k[1])));
  }
  return x0 <= x1 ? [x0, x1] : [l.x0, l.x1];
}

/** piecesOf splits a line's runs into pieces wherever join says two runs
 * next to each other are apart: runs a gap of more than CELL_GAP apart,
 * as rows are first read. */
function piecesOf(l: Line, fonts: Record<string, FontInfo>, join?: (a: Run, b: Run, gap: number) => boolean): Piece[] {
  const runs = l.runs
    .map((r) => ({ r, ink: inkOf(r, fonts) }))
    .filter((x): x is { r: Run; ink: [number, number] } => !!x.ink)
    .sort((a, b) => a.ink[0] - b.ink[0]);
  const out: Piece[] = [];
  for (const { r, ink } of runs) {
    const cur = out[out.length - 1];
    const gap = cur ? ink[0] - cur.x1 : Infinity;
    const close = cur && (join ? join(cur.runs[cur.runs.length - 1]!, r, gap) : gap <= CELL_GAP * l.size);
    if (cur && close) {
      cur.runs.push(r);
      cur.x1 = Math.max(cur.x1, ink[1]);
      cur.top = Math.min(cur.top, r.top);
      cur.bottom = Math.max(cur.bottom, r.bottom);
    } else out.push({ runs: [r], x0: ink[0], x1: ink[1], top: r.top, bottom: r.bottom, line: l, data: false });
  }
  for (const p of out) p.data = dataLike(p.runs.map((r) => r.str).join(""));
  return out;
}

/** pieceLine makes a piece's runs a line of their own, with its text. */
function pieceLine(p: Piece): Line {
  const l = newLine(p.runs[0]!);
  for (const r of p.runs.slice(1)) addRun(l, r);
  l.x0 = p.x0;
  l.x1 = p.x1;
  if (p.line.underlines?.length) {
    const us = p.line.underlines.filter((u) => {
      const w = u.x1 - u.x0;
      return w > 0 && Math.min(u.x1, p.x1) - Math.max(u.x0, p.x0) >= 0.5 * w;
    });
    if (us.length) l.underlines = us;
  }
  finishLine(l);
  return l;
}

/** A data row has a number after its first piece: a row of a table, not a
 * numbered line of an algorithm or a list ("3: for i = 1 to n"). */
const dataRow = (r: TableRow) => r.pieces.length >= 2 && r.pieces.some((p, i) => i > 0 && p.data);

/** tablesOf finds the tables of a page, by their captions (tableCaptionRE):
 * below one, or above it, the rows with numbers in them (tableAt). */
function tablesOf(lines: Line[], rules: Rule[], fonts: Record<string, FontInfo>): Table[] {
  const out: Table[] = [];
  const used = new Set<Line>();
  const sorted = lines.slice().sort((a, b) => a.base - b.base || a.x0 - b.x0);
  for (const cap of sorted) {
    if (used.has(cap) || !tableCaptionRE.test(cap.text)) continue;
    const caption = captionOf(sorted, cap, rules, fonts);
    const free = sorted.filter((l) => !used.has(l) && !caption.includes(l));
    const t = tableAt(free, caption, rules, fonts, 1) ?? tableAt(free, caption, rules, fonts, -1);
    if (!t) continue;
    for (const l of [...caption, ...t.lines]) used.add(l);
    out.push(t);
  }
  return out;
}

/** captionOf finds the lines of the caption that starts at line cap: the
 * lines right below it, set as it is, left aligned or centred with it, and
 * no rule between them (a table's \toprule under the caption). */
function captionOf(sorted: Line[], cap: Line, rules: Rule[], fonts: Record<string, FontInfo>): Line[] {
  const out = [cap];
  const [c0, c1] = inkLine(cap, fonts);
  for (let i = sorted.indexOf(cap) + 1; i < sorted.length; i++) {
    const last = out[out.length - 1]!;
    const l = sorted[i]!;
    const s = last.size;
    const d = l.base - last.base;
    if (d < 0.5 * s) continue;
    if (d > 1.6 * s) break;
    const [x0, x1] = inkLine(l, fonts);
    const aligned = Math.abs(x0 - c0) <= s || Math.abs((x0 + x1) / 2 - (c0 + c1) / 2) <= 2 * s;
    if (Math.abs(l.size - s) > 0.6 || !aligned || x1 > Math.max(c1, last.x1) + s) continue;
    if (rules.some((u) => u.y0 > last.bottom - 0.2 * s && u.y1 < l.top + 0.2 * s && u.x1 > x0 && u.x0 < x1)) break;
    out.push(l);
  }
  return out;
}

/** tableAt finds the table that a caption's lines are above (dir 1) or below
 * (-1): the rows next to it, each close to the last, and in the caption's
 * stretch of the page (widened to take in a table wider than it), up to the
 * first that is not a row of a table (a line of prose) or comes too far
 * away. Its rows of text (headings, the names of groups of rows) are at
 * most TEXT_ROWS in a row; under its caption, those after its last row of
 * numbers are not its own; above its caption, those above its top rule,
 * or with a single cell, are not. A table has two rows of numbers or more,
 * the numbers of two of them lined up, and three rows or two rules. */
function tableAt(free: Line[], caption: Line[], rules: Rule[], fonts: Record<string, FontInfo>, dir: 1 | -1): Table | null {
  const inks = caption.map((l) => inkLine(l, fonts));
  const s0 = caption[0]!.size;
  let w0 = Math.min(...inks.map((k) => k[0])) - 0.5 * s0;
  let w1 = Math.max(...inks.map((k) => k[1])) + 0.5 * s0;
  const edge = dir === 1 ? Math.max(...caption.map((l) => l.bottom)) : Math.min(...caption.map((l) => l.top));
  // A table wider than its caption: its rules next to the caption (its
  // \toprule below it, or its \bottomrule above it) show how wide it is.
  for (const u of rules) {
    const d = dir === 1 ? u.y0 - edge : edge - u.y1;
    if (d >= -0.2 * s0 && d <= CAPTION_GAP * s0 && u.x1 - u.x0 >= 4 * s0 && u.x0 < w1 && u.x1 > w0) ((w0 = Math.min(w0, u.x0)), (w1 = Math.max(w1, u.x1)));
  }
  const lines = dir === 1 ? free.filter((l) => l.top >= edge - 1) : free.filter((l) => l.bottom <= edge + 1).reverse();
  const rows: TableRow[] = [];
  let texts = 0;
  for (let i = 0; i < lines.length; ) {
    // The lines on this baseline.
    const first = lines[i]!;
    const band: Line[] = [];
    while (i < lines.length && Math.abs(lines[i]!.base - first.base) <= 0.35 * Math.max(first.size, lines[i]!.size)) band.push(lines[i++]!);
    const inside: Line[] = [];
    let stop = false;
    for (const l of band) {
      const [x0, x1] = inkLine(l, fonts);
      if (x0 >= w0 && x1 <= w1) inside.push(l);
      else if (Math.min(x1, w1) - Math.max(x0, w0) <= l.size) continue; // beside the table
      else if (prose(l.text) && x1 - x0 >= 12 * l.size) stop = true; // a paragraph across it
      else inside.push(l), (w0 = Math.min(w0, x0)), (w1 = Math.max(w1, x1));
    }
    if (stop) break;
    if (!inside.length) continue;
    const size = Math.max(...inside.map((l) => l.size));
    const prev = rows[rows.length - 1];
    const top = Math.min(...inside.map((l) => l.top));
    const bottom = Math.max(...inside.map((l) => l.bottom));
    const near = prev ? Math.abs(first.base - prev.base) <= ROW_GAP * Math.max(size, prev.size) : (dir === 1 ? top - edge : edge - bottom) <= CAPTION_GAP * size;
    if (!near) break;
    const row: TableRow = { lines: inside, pieces: inside.flatMap((l) => piecesOf(l, fonts)).sort((a, b) => a.x0 - b.x0), base: first.base, top, bottom, size };
    if (dataRow(row)) texts = 0;
    else {
      // A row of text: headings, the name of a group of rows, or a cell
      // wrapped onto a line of its own; a line of prose ends the table.
      const wide = row.pieces.some((p) => p.x1 - p.x0 > 0.6 * (w1 - w0) && prose(p.line.text) && p.line.text.split(" ").length >= 6);
      if (wide || ++texts > TEXT_ROWS) break;
    }
    rows.push(row);
  }
  if (dir === -1) rows.reverse();
  // Under its caption, its rows end with its last row of numbers.
  let lastData = rows.length - 1;
  while (lastData >= 0 && !dataRow(rows[lastData]!)) lastData--;
  const firstData = rows.findIndex(dataRow);
  if (lastData < 0) return null;
  let kept = dir === 1 ? rows.slice(0, lastData + 1) : rows;
  if (dir === -1) {
    // Above its caption, its headings are those below its top rule (the
    // highest of its rules over its first row of numbers), or with more
    // than one cell (a paragraph's last line has one).
    const span = (r: TableRow) => [Math.min(...r.pieces.map((p) => p.x0)), Math.max(...r.pieces.map((p) => p.x1))] as const;
    const [d0, d1] = span(kept[firstData]!);
    const s1 = kept[firstData]!.size;
    const top = rules
      .filter((u) => u.x1 - u.x0 >= 0.6 * (d1 - d0) && u.x0 < d1 && u.x1 > d0 && u.y1 <= kept[firstData]!.top && u.y0 >= kept[0]!.top - 1.5 * s1)
      .map((u) => u.y0);
    const ruleTop = top.length ? Math.min(...top) : -Infinity;
    let k = firstData;
    while (k > 0 && (kept[k - 1]!.top >= ruleTop || (ruleTop === -Infinity && kept[k - 1]!.pieces.length >= 2))) k--;
    kept = kept.slice(k);
  }
  const data = kept.filter(dataRow);
  if (data.length < 2) return null;
  // The numbers of two rows lined up, as in a column.
  const nums = data.map((r) => r.pieces.filter((p, i) => i > 0 && p.data));
  const lined = nums.some((a, i) =>
    nums.some((b, j) => j !== i && a.some((p) => b.some((q) => Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0) >= 0.5 * Math.min(p.x1 - p.x0, q.x1 - q.x0)))),
  );
  if (!lined) return null;
  const x0 = Math.min(...kept.flatMap((r) => r.pieces.map((p) => p.x0)));
  const x1 = Math.max(...kept.flatMap((r) => r.pieces.map((p) => p.x1)));
  const top = Math.min(...kept.map((r) => r.top));
  const bottom = Math.max(...kept.map((r) => r.bottom));
  const s = median(kept.map((r) => r.size));
  const ruled = rules.filter((u) => u.x1 - u.x0 >= 0.6 * (x1 - x0) && u.x0 < x1 && u.x1 > x0 && u.y0 > top - 2 * s && u.y1 < bottom + 2 * s).length;
  if (data.length < 3 && ruled < 2) return null;
  return { rows: kept, lines: new Set(kept.flatMap((r) => r.lines)), x0, x1, top, bottom, cells: [] };
}

/** columnsOf finds a table's columns, where its rows of numbers have ink:
 * the stretches of the page their pieces cover, apart. */
function columnsOf(t: Table): [number, number][] {
  const spans = t.rows
    .filter(dataRow)
    .flatMap((r) => r.pieces.map((p) => [p.x0, p.x1] as [number, number]))
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of spans) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** A cell of a table as cellsOf builds it: its lines, and where it is. */
interface Cell {
  pieces: Piece[];
  row: number;
  /** The columns its first piece is in, by index (columnsOf). */
  c0: number;
  c1: number;
  /** It is the only piece of its row. */
  alone: boolean;
}

/** cellsOf finds the cells of text of a table, each a block: the pieces of
 * its lines, split where the columns are (columnsOf), and a cell's line
 * that goes on in a line of its own below it (a row name too long for its
 * column) joined to it. A cell of numbers, or of names alone (GPT-5.4,
 * PiQA), makes no block. A block's box is the cell's ink, widened to its
 * column, as far as no other cell is in the way: so its translation is laid
 * out in its own column, never over the numbers beside it nor across a
 * column's rule. A cell set centred or flush right in its column, or
 * centred in the table (the name of a group of rows), is so marked (align). */
function cellsOf(t: Table, page: number, rules: Rule[], fonts: Record<string, FontInfo>): RawBlock[] {
  const cols = columnsOf(t);
  // The column a run is in, by its middle, or the nearest; and whether it
  // is in it.
  const colOf = (r: Run): [number, boolean] => {
    const k = inkOf(r, fonts)!;
    const mid = (k[0] + k[1]) / 2;
    let best = 0;
    let d = Infinity;
    cols.forEach(([a, b], i) => {
      const e = mid < a ? a - mid : mid > b ? mid - b : 0;
      if (e < d) ((best = i), (d = e));
    });
    return [best, d === 0];
  };
  // Runs close together are one cell, and so are runs in one column (a
  // heading's words set apart, "w. Local"); runs further apart outside the
  // columns (headings over row names) are not.
  const join = (s: number) => (a: Run, b: Run, gap: number) => {
    if (gap <= CELL_GAP * s) return true;
    const [ca, ina] = colOf(a);
    const [cb, inb] = colOf(b);
    return ca === cb && ina && inb;
  };
  const cells: Cell[] = [];
  t.rows.forEach((row, ri) => {
    const pieces = row.lines.flatMap((l) => piecesOf(l, fonts, join(l.size)));
    for (const p of pieces) {
      const cs = p.runs.map((r) => colOf(r)[0]);
      cells.push({ pieces: [p], row: ri, c0: Math.min(...cs), c1: Math.max(...cs), alone: pieces.length === 1 });
    }
  });
  // A line that goes on with the cell above it, in a row without numbers
  // or below one: the same font, where it starts or centred on it, and no
  // rule between.
  const hasData = t.rows.map(dataRow);
  for (let i = cells.length - 1; i >= 0; i--) {
    const c = cells[i]!;
    const p = c.pieces[0]!;
    const above = cells.filter((a) => a.row === c.row - 1 && a.c0 <= c.c1 && a.c1 >= c.c0 && !a.pieces.some((q) => q.data));
    if (above.length !== 1 || p.data || (hasData[c.row] && hasData[c.row - 1])) continue;
    const a = above[0]!;
    const q = a.pieces[a.pieces.length - 1]!;
    const s = Math.max(p.line.size, q.line.size);
    const lq = pieceLine(q);
    const lp = pieceLine(p);
    const ok =
      p.line.base - q.line.base <= 1.35 * s &&
      p.runs[0]!.font === q.runs[q.runs.length - 1]!.font &&
      (Math.abs(p.x0 - a.pieces[0]!.x0) <= 1.5 * s || Math.abs((p.x0 + p.x1) / 2 - (q.x0 + q.x1) / 2) <= s) &&
      continues(lq, lp) &&
      !rules.some((u) => u.y0 > q.bottom - 0.2 * s && u.y1 < p.top + 0.2 * s && u.x1 > p.x0 && u.x0 < p.x1);
    if (!ok) continue;
    a.pieces.push(p);
    a.alone &&= c.alone;
    cells.splice(i, 1);
  }
  const out: { b: RawBlock; row: number }[] = [];
  const all = cells.flatMap((c) => c.pieces);
  for (const c of cells) {
    const lines = c.pieces.map(pieceLine);
    const text = joinLines(lines).text.normalize("NFKC").replace(/\s+/g, " ").trim();
    const words = text.split(" ");
    if (c.pieces.some((p) => p.data) || !words.some((w) => cellWordRE.test(w))) continue;
    const x0 = Math.min(...c.pieces.map((p) => p.x0));
    const x1 = Math.max(...c.pieces.map((p) => p.x1));
    const top = Math.min(...c.pieces.map((p) => p.top));
    const bottom = Math.max(...c.pieces.map((p) => p.bottom));
    const s = median(lines.map((l) => l.size));
    // Its column, or, alone in its row, the table.
    const [k0, k1] = c.alone ? [t.x0, t.x1] : [Math.min(x0, cols[c.c0]![0]), Math.max(x1, cols[c.c1]![1])];
    const mid = (x0 + x1) / 2;
    const align: RawBlock["align"] =
      x0 - k0 <= 0.5 * s ? undefined : Math.abs(mid - (k0 + k1) / 2) <= (c.alone ? 1.5 : 0.5) * s ? "center" : !c.alone && k1 - x1 <= 0.5 * s ? "right" : undefined;
    // As far as the column goes, short of any other cell beside it.
    let lo = k0;
    let hi = c.alone && !align ? Math.max(x1, cols[c.c1]?.[1] ?? x1) : k1;
    for (const q of all) {
      if (c.pieces.includes(q) || q.bottom <= top || q.top >= bottom) continue;
      if (q.x0 >= x1) hi = Math.min(hi, q.x0 - 0.5 * s);
      else if (q.x1 <= x0) lo = Math.max(lo, q.x1 + 0.5 * s);
    }
    hi = Math.max(hi, x1);
    lo = Math.min(lo, x0);
    let [b0, b1] = align === "center" ? [mid - Math.min(mid - lo, hi - mid), mid + Math.min(mid - lo, hi - mid)] : align === "right" ? [lo, x1] : [x0, hi];
    b0 = Math.min(b0, x0);
    b1 = Math.max(b1, x1);
    const b: RawBlock = {
      page, lines, x0: b0, x1: b1, top, bottom, size: s, fonts: new Map(), text, styled: joinLines(lines), kind: "cell", heading: false,
      ...(align ? { align } : {}),
    };
    let chars = 0;
    for (const l of lines)
      for (const r of l.runs) {
        const n = r.str.trim().length;
        b.fonts.set(r.font, (b.fonts.get(r.font) ?? 0) + n);
        chars += n;
      }
    for (const [k, n] of b.fonts) b.fonts.set(k, n / Math.max(chars, 1));
    out.push({ b, row: c.row });
  }
  // In reading order: row by row, across.
  return out.sort((a, b) => a.row - b.row || a.b.x0 - b.b.x0).map((c) => c.b);
}

/** orderTables puts a page's blocks in reading order (order), each table's
 * cells together, in their own order, where the table is. */
function orderTables(blocks: RawBlock[], tables: Table[], pageWidth: number): RawBlock[] {
  const stand = new Map<RawBlock, RawBlock[]>();
  for (const t of tables) {
    if (!t.cells.length) continue;
    stand.set({ ...t.cells[0]!, x0: t.x0, x1: t.x1, top: t.top, bottom: t.bottom }, t.cells);
  }
  return order([...blocks, ...stand.keys()], pageWidth).flatMap((b) => stand.get(b) ?? [b]);
}

// ------------------------------------------------------------ inline style

type Script = 0 | 1 | -1; // normal, superscript, subscript

/** Text with the font each of its UTF-16 code units is set in, whether
 * it is a sub- or superscript, whether it is underlined, the colour it is
 * drawn in ("#rrggbb", "" unknown) and whether it is drawn heavy (faux
 * bold). */
interface Styled {
  text: string;
  fonts: string[];
  scripts: Script[];
  under: boolean[];
  colors: string[];
  heavy: boolean[];
}

/** append adds s to t, in font and script, underlined, in colours and
 * heavy as under, colors and heavy say of each of its code units, or of
 * all. */
function append(
  t: Styled, s: string, font: string, script: Script = 0, under: boolean | boolean[] = false, colors: string | string[] = "", heavy: boolean | boolean[] = false,
) {
  t.text += s;
  for (let i = 0; i < s.length; i++) {
    t.fonts.push(font);
    t.scripts.push(script && !/\s/.test(s[i]!) ? script : 0);
    t.under.push(typeof under === "boolean" ? under : !!under[i]);
    t.colors.push(typeof colors === "string" ? colors : (colors[i] ?? ""));
    t.heavy.push(typeof heavy === "boolean" ? heavy : !!heavy[i]);
  }
}

/** squeeze collapses runs of white space into one space and trims, as
 * .replace(/\s+/g, " ").trim() does, keeping the fonts in step. */
function squeeze(t: Styled): Styled {
  const out: Styled = { text: "", fonts: [], scripts: [], under: [], colors: [], heavy: [] };
  let space = false;
  for (let i = 0; i < t.text.length; i++) {
    const c = t.text[i]!;
    if (/\s/.test(c)) {
      space = true;
      continue;
    }
    if (space && out.text) append(out, " ", "");
    space = false;
    out.text += c;
    out.fonts.push(t.fonts[i] ?? "");
    out.scripts.push(t.scripts[i] ?? 0);
    out.under.push(!!t.under[i]);
    out.colors.push(t.colors[i] ?? "");
    out.heavy.push(!!t.heavy[i]);
  }
  return out;
}

/** The faces of a document that mark a span: its bold, italic and
 * monospaced ones, its mathematical ones, and the body text's, which marks
 * nothing. */
interface Faces {
  bold: Set<string>;
  italic: Set<string>;
  mono: Set<string>;
  math: Set<string>;
  body: string;
}

/** A span set in bold that is worth keeping: a word, not a bold symbol of
 * the math (a vector, a matrix) or a number. */
const BOLD_LETTERS = 3;
/** A span set in italics that is worth keeping: words, not variables. Math
 * set in a text's italic face (as mathptmx does) has single letters between
 * the upright symbols. */
const ITALIC_LETTERS = 3;
/** The longest stretch, in characters, that markup bridges in bold. */
const BRIDGE = 12;
/** What a sub- or superscript may hold to be written as math: no character
 * TeX takes for a command. */
const scriptText = /^[\p{L}\p{N}+\-−=,.()*∗†‡§′]+$/u;

/** tagRE finds what reads as a tag of bold, italics, underline, code or
 * colour in text. */
const tagRE = /<\/?(?:[biu]|code)>|<c=#[0-9a-f]{6}>|<\/c>/gi;
const hasTag = /<\/?(?:[biu]|code)>|<c=#[0-9a-f]{6}>|<\/c>/i;

/** unmarked keeps text that reads as a tag, rare in a paper, from being
 * taken for one, by writing its angle brackets as ‹ ›. */
function unmarked(text: string): string {
  return text.replace(tagRE, (t) => t.replace("<", "‹").replace(">", "›"));
}

/** spaced marks each horizontal space as the characters on both sides of it
 * are; line breaks stay unmarked so styles do not cross them. */
function spaced(text: string, on: boolean[]) {
  const n = text.length;
  const space = (i: number) => text[i] === " " || text[i] === "\t";
  let before = false;
  for (let i = 0; i < n; i++) {
    if (!space(i)) before = on[i]!;
    else on[i] = before;
  }
  let after = false;
  for (let i = n - 1; i >= 0; i--) {
    if (!space(i)) after = on[i]!;
    else on[i] = on[i]! && after;
  }
}

/** keepSpans turns off each span of on whose text keep rejects. */
function keepSpans(text: string, on: boolean[], keep: (span: string, start: number, end: number) => boolean) {
  for (let i = 0; i < on.length; ) {
    let j = i;
    while (j < on.length && on[j] === on[i]) j++;
    if (on[i] && !keep(text.slice(i, j).normalize("NFKC"), i, j)) on.fill(false, i, j);
    i = j;
  }
}

const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;

/** A span that is a measure and not a word: digits with a decimal point,
 * a percent, an error or a comparison sign ("71.2", "3.928", "98.5%",
 * "±0.5"). A lone digit ("1") may be a bold vector, the all-ones of the
 * math, so a measure has two digits or a sign. */
const boldNumber = /^[\d.,+\-−–—%±~≈<>≤≥()/\s]+$/u;
/** A span that is a short label and not a word: capitals and digits, a
 * colon of a tag ("RL", "AI", "VM", "3D", "Q1:", "A1:"). A single letter,
 * a bold vector of the math ("x", "W"), is no label, and a letter doubled
 * ("WW") is a matrix product, not an abbreviation. */
const boldLabel = /^[A-Z\d]{2,4}:?$/u;
/** What may stand right before or after a measure or a label: white space
 * or punctuation, but no letter, digit or symbol of the math (⊤, ≤). */
const separator = /[\s\p{P}]/u;

/** atWordBreak reports whether text[start, end) stands on its own, between
 * white space, punctuation or the text's ends. */
const atWordBreak = (text: string, start: number, end: number) =>
  (start === 0 || separator.test(text[start - 1]!)) && (end === text.length || separator.test(text[end]!));

/** boldMask marks the characters of text in a bold face. A space between
 * bold words is bold, so that a phrase is one span; one at a span's edge is
 * not. So is a short stretch between bold words in another font but the
 * body text's: a name set in sans serif or math within a bold sentence
 * ("Q1: Can H2O empower …"), as bridge does. Spans of fewer than BOLD_LETTERS letters are
 * left out, unless they are a measure ("71.2", "98.5%") or a short label
 * ("RL", "3D", "Q1:") that stands on its own: a number in a table, a bold
 * abbreviation, a tag—all of them set in a text face, not a symbol of the
 * math nor a script. */
function boldMask(styled: Styled, f: Faces): boolean[] {
  const on = styled.fonts.map((x, i) => f.bold.has(x) || !!styled.heavy[i]);
  spaced(styled.text, on);
  bridge(styled, on, (_c, font) => font === f.body);
  keepSpans(styled.text, on, (s, start, end) => {
    if (letters(s) >= BOLD_LETTERS) return true;
    const digits = (s.match(/\d/g) ?? []).length;
    const core = s.replace(/:$/, "");
    const numeric = boldNumber.test(s) && digits > 0 && (digits >= 2 || /[%±.]/.test(s));
    const label = boldLabel.test(s) && /[A-Z]/.test(s) && !/^([A-Z])\1+$/.test(core);
    if (!(numeric || label) || !atWordBreak(styled.text, start, end)) return false;
    for (let k = start; k < end; k++) if (f.math.has(styled.fonts[k]!) || styled.scripts[k]) return false;
    return true;
  });
  return on;
}

/** italicMask marks the characters of text in an italic face, as boldMask
 * does bold. The stretches it bridges may have the body text's symbols, but
 * not its letters: the math of a theorem set in italics ("Let x ∈ [n]
 * denote …") is part of the span. Spans of fewer than ITALIC_LETTERS
 * letters, or without two letters in a row, are left out: variables set in
 * a text's italic face, as mathptmx does, between upright symbols. */
function italicMask(styled: Styled, f: Faces): boolean[] {
  const on = styled.fonts.map((x) => f.italic.has(x));
  spaced(styled.text, on);
  bridge(styled, on, (c, font) => font === f.body && /\p{L}/u.test(c));
  keepSpans(styled.text, on, (s) => letters(s) >= ITALIC_LETTERS && /\p{L}{2}/u.test(s));
  return on;
}

/** codeMask marks the characters of text set in a monospaced face, as
 * code is, a space between them too (spaced); a span with no letter or
 * digit (a bracket) is left out. */
function codeMask(styled: Styled, f: Faces): boolean[] {
  const on = styled.fonts.map((x) => f.mono.has(x));
  spaced(styled.text, on);
  keepSpans(styled.text, on, (s) => /[\p{L}\p{N}]/u.test(s));
  return on;
}

/** colorMask gives the colour each character of text is drawn in, if not
 * the text's own ink (plainInk), "" if it is; a space between characters
 * of one colour is of it too. */
function colorMask(styled: Styled): string[] {
  const { text } = styled;
  const out = styled.colors.map((c) => (plainInk(c) ? "" : c.toLowerCase()));
  const space = (i: number) => text[i] === " " || text[i] === "\t";
  for (let i = 0; i < text.length; i++) {
    if (!space(i)) continue;
    let a = i - 1;
    while (a >= 0 && space(a)) a--;
    let b = i + 1;
    while (b < text.length && space(b)) b++;
    out[i] = a >= 0 && b < text.length && out[a] === out[b] ? out[a]! : "";
  }
  return out;
}

/** underMask marks the characters of text that are underlined, whole
 * words at a time: the letters and digits of a word (from its first to its
 * last) most of which are, or half of a short one (on, of), as the edges
 * charEdges places may cut one; a few letters of a long word are none (the
 * initials of an acronym's words). The punctuation around them goes by its
 * own. A space between underlined words is underlined, as spaced does, and
 * a span with no letter or digit is left out. */
function underMask(styled: Styled): boolean[] {
  const { text } = styled;
  const on = styled.under.slice();
  for (const m of text.matchAll(/[\p{L}\p{N}](?:\S*[\p{L}\p{N}])?/gu)) {
    let k = 0;
    for (let i = m.index; i < m.index + m[0].length; i++) if (on[i]) k++;
    const n = m[0].length;
    on.fill(2 * k > n || (n <= 3 && 2 * k >= n && k > 0), m.index, m.index + n);
  }
  spaced(text, on);
  keepSpans(text, on, (s) => /[\p{L}\p{N}]/u.test(s));
  return on;
}

/** bridge marks the stretches of up to BRIDGE characters between marked
 * ones that have no character stops rejects. */
function bridge({ text, fonts }: Styled, on: boolean[], stops: (c: string, font: string) => boolean) {
  const n = text.length;
  for (let i = 0; i < n; ) {
    if (on[i]) {
      i++;
      continue;
    }
    let j = i;
    let chars = 0;
    let stop = false;
    for (; j < n && !on[j]; j++) {
      if (text[j] === "\n") {
        stop = true;
        continue;
      }
      if (/\s/.test(text[j]!)) continue;
      chars++;
      if (stops(text[j]!, fonts[j]!)) stop = true;
    }
    if (i > 0 && j < n && chars <= BRIDGE && !stop) on.fill(true, i, j);
    i = j;
  }
}

/** markup writes plain, a block's text, from styled, the same text before
 * NFKC with its fonts, scripts and underlines: the spans of it set in a bold
 * face marked <b>…</b>, those in an italic face <i>…</i>, the underlined
 * ones <u>…</u> (nested as writeTags does), and sub- and superscripts as
 * $_{…}$ and $^{…}$, styled as the character they are set on. Should
 * anything not line up, plain comes back unmarked. */
function markup(styled: Styled, plain: string, f: Faces): string {
  const { text, fonts } = styled;
  if (hasTag.test(text)) return unmarked(plain);
  const n = text.length;
  // A $ of the text's own would pair with a script's; code has none.
  const scripts: Script[] = text.includes("$") ? new Array<Script>(n).fill(0) : styled.scripts.map((x, i) => (f.mono.has(fonts[i]!) ? 0 : x));
  const anyBold = fonts.some((x, i) => f.bold.has(x) || styled.heavy[i]);
  const anyItalic = fonts.some((x) => f.italic.has(x));
  const anyUnder = styled.under.some((u) => u);
  const anyCode = fonts.some((x) => f.mono.has(x));
  const anyColor = styled.colors.some((c) => !plainInk(c));
  if (!anyBold && !anyItalic && !anyUnder && !anyCode && !anyColor && !scripts.some((s) => s)) return unmarked(plain);
  const bold = anyBold ? boldMask(styled, f) : new Array<boolean>(n).fill(false);
  const italic = anyItalic ? italicMask(styled, f) : new Array<boolean>(n).fill(false);
  const under = anyUnder ? underMask(styled) : new Array<boolean>(n).fill(false);
  const code = anyCode ? codeMask(styled, f) : new Array<boolean>(n).fill(false);
  const color = anyColor ? colorMask(styled) : new Array<string>(n).fill("");

  // The pieces: stretches of one style, NFKC'd; a script is one, as math.
  type Look = { bold: boolean; italic: boolean; under: boolean; code: boolean; color: string };
  const look = (k: number): Look => ({ bold: bold[k]!, italic: italic[k]!, under: under[k]!, code: code[k]!, color: color[k]! });
  const pieces: ({ text: string; flat: string } & Look)[] = [];
  for (let i = 0; i < n; ) {
    let j = i + 1;
    if (scripts[i]) {
      while (j < n && scripts[j] === scripts[i]) j++;
      const t = text.slice(i, j).normalize("NFKC");
      if (scriptText.test(t)) {
        // Styled as the character it is set on, or, opening a footnote, the
        // one after it.
        const k = i > 0 && !/\s/.test(text[i - 1]!) ? i - 1 : j < n ? j : i;
        pieces.push({ text: `$${scripts[i] === 1 ? "^" : "_"}{${t}}$`, flat: t, ...look(k) });
        i = j;
        continue;
      }
      scripts.fill(0, i, j);
      j = i + 1;
    }
    while (
      j < n && !scripts[j] && bold[j] === bold[i] && italic[j] === italic[i] && under[j] === under[i] && code[j] === code[i] && color[j] === color[i]
    ) j++;
    const t = text.slice(i, j).normalize("NFKC");
    pieces.push({ text: t, flat: t, ...look(i) });
    i = j;
  }
  // As characters, horizontal white space squeezed and explicit line breaks kept.
  const chars: ({ c: string } & Look)[] = [];
  const none: Look = { bold: false, italic: false, under: false, code: false, color: "" };
  let flat = "";
  for (const p of pieces) {
    flat += p.flat;
    const { text: _, flat: __, ...pl } = p;
    for (const c of p.text) {
      if (c === "\n") {
        if (chars[chars.length - 1]?.c === " ") chars.pop();
        if (chars.length && chars[chars.length - 1]!.c !== "\n") chars.push({ c: "\n", ...none });
      } else if (!/\s/.test(c)) {
        chars.push({ c, ...pl });
      } else if (chars.length && chars[chars.length - 1]!.c !== " " && chars[chars.length - 1]!.c !== "\n") {
        chars.push({ c: " ", ...pl });
      }
    }
  }
  while (chars.length && (chars[chars.length - 1]!.c === " " || chars[chars.length - 1]!.c === "\n")) chars.pop();
  if (normalizeBlockText(flat) !== plain) return unmarked(plain);
  // A space keeps a style only between characters that both have it.
  chars.forEach((ch, i) => {
    if (ch.c !== " ") return;
    const a = chars[i - 1]!;
    const b = chars[i + 1]!;
    ch.bold &&= a.bold && b.bold;
    ch.italic &&= a.italic && b.italic;
    ch.under &&= a.under && b.under;
    ch.code &&= a.code && b.code;
    if (ch.color && !(a.color === ch.color && b.color === ch.color)) ch.color = "";
  });
  return writeTags(
    chars.map((ch) => ch.c),
    chars.map((ch) => (ch.bold ? BOLD : 0) | (ch.italic ? ITALIC : 0) | (ch.under ? UNDER : 0) | (ch.code ? CODE : 0) | (ch.color ? COLOR : 0)),
    chars.map((ch) => ch.color),
  );
}

const BOLD = 1;
const ITALIC = 2;
const UNDER = 4;
const CODE = 8;
const COLOR = 16;
const TAGS: [number, string][] = [
  [BOLD, "b"],
  [ITALIC, "i"],
  [UNDER, "u"],
  [CODE, "code"],
  [COLOR, "c"],
];

/** writeTags writes chars with the styles of marks (BOLD, ITALIC, UNDER,
 * CODE, COLOR) as tags, nested: of two spans that open together, or one
 * inside the other, the longer goes outside; one that ends inside another
 * closes it, to open it again after. A span of colour is of one colour,
 * colors[k] ("#rrggbb"), written <c=#rrggbb>…</c>: where the colour changes,
 * it closes and another opens. (The engine writes them alike: see
 * internal/engine/inline.go.) */
export function writeTags(chars: string[], marks: number[], colors: string[] = []): string {
  const n = chars.length;
  const same = (j: number, k: number, bit: number) => !!(marks[j]! & bit) && (bit !== COLOR || colors[j] === colors[k]);
  const end = (k: number, bit: number) => {
    let j = k;
    while (j < n && same(j, k, bit)) j++;
    return j;
  };
  const stack: number[] = [];
  let color = "";
  let out = "";
  const close = (bit: number) => (out += `</${TAGS.find((t) => t[0] === bit)![1]}>`);
  for (let k = 0; k <= n; k++) {
    const want = k < n ? marks[k]! : 0;
    const d = stack.findIndex((bit) => !(want & bit) || (bit === COLOR && colors[k] !== color));
    const reopen = d < 0 ? [] : stack.splice(d).reverse();
    reopen.forEach(close);
    const opening = TAGS.map((t) => t[0])
      .filter((bit) => want & bit && !stack.includes(bit))
      .sort((a, b) => end(k, b) - end(k, a));
    for (const bit of opening) {
      if (bit === COLOR) color = colors[k] ?? "";
      out += bit === COLOR ? `<c=${color}>` : `<${TAGS.find((t) => t[0] === bit)![1]}>`;
      stack.push(bit);
    }
    if (k < n) out += chars[k];
  }
  return out;
}
