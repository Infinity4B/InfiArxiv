// Paragraph detection for translation: from the text
// items pdf.js finds on each page (strings with a position and a font), the
// paragraphs, headings and captions of the paper, with their boxes, in
// reading order. Pure functions, so they run in Node for tests.

/** The version of this algorithm; the backend keeps it with the layout. */
export const LAYOUT_VERSION = 5;

export interface TextItem {
  str: string;
  /** The item's transform in PDF space: [a, b, c, d, e, f]. */
  transform: number[];
  /** Advance width in PDF points. */
  width: number;
  fontName: string;
  hasEOL?: boolean;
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
  kind: "text" | "heading" | "caption" | "reference";
  text: string;
  /** The block the paragraph goes on in, when a column or page break, or
   * a table or figure set beside it, broke it off. */
  next?: number;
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
  kind: Block["kind"] | "skip";
  heading: boolean;
}

function mul(m: number[], n: number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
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
    out.push({
      str: it.str,
      x0: m[4]!,
      x1: m[4]! + width,
      base,
      top: base - size * ascent,
      bottom: base + size * descent,
      size,
      font: it.fontName,
    });
  }
  return out;
}

function vOverlap(a: { top: number; bottom: number }, b: { top: number; bottom: number }) {
  return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
}

function newLine(r: Run): Line {
  return { runs: [r], x0: r.x0, x1: r.x1, top: r.top, bottom: r.bottom, base: r.base, size: r.size, font: r.font, text: "" };
}

function addRun(l: Line, r: Run) {
  l.runs.push(r);
  l.x0 = Math.min(l.x0, r.x0);
  l.x1 = Math.max(l.x1, r.x1);
  l.top = Math.min(l.top, r.top);
  l.bottom = Math.max(l.bottom, r.bottom);
}

/** joins reports whether run r continues line l on the right. */
function joins(l: Line, r: Run): boolean {
  const s = Math.max(l.size, r.size);
  const gap = r.x0 - l.x1;
  if (gap < -0.5 * s || gap > 0.8 * s) return false;
  // Sub- and superscripts are smaller and shifted, but overlap the line.
  return vOverlap(l, r) >= 0.45 * Math.min(l.bottom - l.top, r.bottom - r.top);
}

/** finishLine works out a line's text and dominant metrics. */
function finishLine(l: Line) {
  l.runs.sort((a, b) => a.x0 - b.x0);
  const bySize = new Map<number, number>();
  const byFont = new Map<string, number>();
  let text = "";
  let prev: Run | null = null;
  for (const r of l.runs) {
    const n = r.str.trim().length;
    const k = Math.round(r.size * 2) / 2;
    bySize.set(k, (bySize.get(k) ?? 0) + n);
    byFont.set(r.font, (byFont.get(r.font) ?? 0) + n);
    if (prev) {
      const gap = r.x0 - prev.x1;
      if (gap > 0.15 * Math.min(prev.size, r.size) && !/\s$/.test(text) && !/^\s/.test(r.str)) text += " ";
    }
    text += r.str;
    prev = r;
  }
  l.text = text.replace(/\s+/g, " ").trim();
  l.size = maxKey(bySize) ?? l.size;
  l.font = maxKey(byFont) ?? l.font;
  const main = l.runs.filter((r) => Math.abs(r.size - l.size) < 0.6);
  if (main.length) l.base = median(main.map((r) => r.base));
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

/** linesOf groups a page's runs into lines. */
export function linesOf(p: PageText): Line[] {
  const lines: Line[] = [];
  let cur: Line | null = null;
  // Content order first: LaTeX and most writers draw a line left to right.
  for (const r of runsOf(p)) {
    if (cur && joins(cur, r)) addRun(cur, r);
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
      if (Math.abs(a.base - b.base) < 0.3 * s && gap > -0.5 * s && gap < 1.2 * s && !(gap > 0.3 * s && gutter(lines, a, b))) {
        for (const r of b.runs) addRun(a, r);
        lines.splice(j, 1);
        j = i; // a grew: look again
      }
    }
  }
  for (const l of lines) finishLine(l);
  return lines.filter((l) => l.text !== "");
}

const terminal = /[.!?:;。！？：；]["”’')\]]*$/;
const numbered = /^(?:\d{1,2}(?:\.\d{1,2})*\.?|[A-Z](?:\.\d{1,2})+\.?|[A-Z]\.?|[IVX]+\.)\s+\p{Lu}/u;
const captionRE = /^(?:Figure|Fig\.|Table|Algorithm|Listing)\s*[A-Z]?\d+(?:\.\d+)?\s*[.:|]/i;
// The label of a paragraph set in bold, as in a Q&A or a remark: "Q4:",
// "A1.", "Remark 2.", "Observation:".
const runInLabel =
  /^(?:[QA]\d{1,2}\s*[.:)]|(?:Remark|Observation|Finding|Takeaway|Insight|Question|Answer|Example|Note)\s*(?:\d{1,2}(?:\.\d{1,2})*)?\s*[.:])/;
const referencesRE = /^(?:\d+\.?\s*|[A-Z]\.?\s+)?(?:references|bibliography|literature cited)$/i;

interface Stats {
  size: number;
  font: string;
}

function headingLike(l: Line, st: Stats): boolean {
  if (l.text.length > 90 || l.text.length < 2) return false;
  if (/[.,;]$/.test(l.text) && !/^\d+(\.\d+)*\.?\s/.test(l.text)) return false;
  if (!l.text.includes(" ") && l.text.length <= 4) return false;
  // Displayed equations are not headings.
  if (/[=∑∏∫√≤≥≈±×∈→←^_{}]/.test(l.text)) return false;
  const tokens = l.text.split(" ");
  const words = tokens.length;
  if (words > 14) return false;
  const real = tokens.filter((t) => /\p{L}{3,}/u.test(t) && !/\d/.test(t)).length;
  if (real === 0 || real < 0.5 * (words - (numbered.test(l.text) ? 1 : 0))) return false;
  if (l.size >= st.size * 1.12) return words <= 12;
  if (numbered.test(l.text)) return l.font !== st.font || words <= 8;
  return l.font !== st.font && l.size >= st.size * 0.95 && /^\p{Lu}/u.test(l.text) && words <= 10;
}

/** blocksOf groups a page's lines into blocks. */
function blocksOf(page: number, lines: Line[], st: Stats): RawBlock[] {
  const sorted = lines.slice().sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const open: RawBlock[] = [];
  const done: RawBlock[] = [];
  const start = (l: Line, heading: boolean) => {
    const b: RawBlock = { page, lines: [l], x0: l.x0, x1: l.x1, top: l.top, bottom: l.bottom, size: l.size, fonts: new Map(), text: "", kind: "text", heading };
    open.push(b);
  };
  for (const l of sorted) {
    const isHeading = headingLike(l, st);
    let best: RawBlock | null = null;
    let bestScore = 0;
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
      const score = ov / Math.max(l.x1 - l.x0, b.x1 - b.x0);
      if (score > bestScore) ((best = b), (bestScore = score));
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
      const split =
        (!bigHeading && !runIn && (isHeading || best.heading)) ||
        (indented && ended) ||
        (shortLast && ended && best.lines.length > 1) ||
        (l.font !== last.font && l.font !== st.font && l.x1 - l.x0 < 0.6 * (best.x1 - best.x0));
      if (!split) {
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
    const host = done.find((b, j) => j < i && inside(small, b));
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

function joinLines(lines: Line[]): string {
  let s = "";
  for (const l of lines) {
    const t = l.text;
    if (!s) s = t;
    else if (/\p{L}-$/u.test(s) && /^\p{Ll}/u.test(t)) s = s.slice(0, -1) + t; // hyphenated at the line's end
    else if (/[　-鿿]$/.test(s) && /^[　-鿿]/.test(t)) s += t;
    else s += " " + t;
  }
  return s;
}

function finishBlock(b: RawBlock, st: Stats) {
  b.text = joinLines(b.lines).normalize("NFKC").replace(/\s+/g, " ").trim();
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
  const tokens = text.split(" ");
  const words = tokens.filter((t) => /^[("“'‘]?\p{L}{3,}[)"”'’,.;:!?]?$/u.test(t)).length;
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
  if (letters < 4 || letters / Math.max(visible, 1) < 0.5) b.kind = "skip";
  else if (words < 3 || words / tokens.length < 0.4) b.kind = "skip"; // labels, equations, table cells
  else if (b.size < st.size * 0.78 && words < 10) b.kind = "skip"; // small figure text
  else b.kind = "text";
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
  const allLines = pages.map((p) => linesOf(p));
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

  const ordered: RawBlock[] = [];
  pages.forEach((p, i) => ordered.push(...order(blocksOf(i + 1, allLines[i]!, st), p.width)));

  // Page 1: above the abstract, the title is translated, not the authors,
  // affiliations and notices.
  const abs = ordered.find((b) => b.page === 1 && /^abstract\b/i.test(b.text));
  if (abs) {
    const above = ordered.filter((b) => b.page === 1 && b !== abs && b.bottom <= abs.top + 1);
    const title = Math.max(0, ...above.map((b) => b.size));
    for (const b of above) {
      if (b.size >= title * 0.95 && /\p{L}{2}/u.test(b.text)) b.kind = "heading";
      else b.kind = "skip";
    }
  }
  // The bibliography, up to the next heading (an appendix).
  let inRefs = false;
  for (const b of ordered) {
    if (b.kind === "heading" && referencesRE.test(b.text)) {
      inRefs = true;
      continue;
    }
    if (inRefs && b.kind === "heading" && !/^\[\d+\]/.test(b.text)) inRefs = false;
    if (inRefs && b.kind !== "skip") b.kind = "reference";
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
      text: b.text,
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
    if (c.kind === "skip" || c.kind === "caption") continue;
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
  const s = a.size;
  // Body text only, in the same fonts (emphasis aside): not table cells,
  // figure text, an algorithm or a theorem set in italics.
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
    else if ((c.kind === "skip" || !prose(c.text)) && c.size >= 0.9 * s && c.top > 0.09 * h && c.bottom < 0.91 * h) apart = true;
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
  const words = text.split(" ").filter((w) => /^[(\[“"‘']?[\p{Lu}\p{Ll}]/u.test(w));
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
