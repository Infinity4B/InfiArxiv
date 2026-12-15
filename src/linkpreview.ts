// Pure logic for Zotero-style hover previews of internal PDF links (#156):
// target classification, column detection, crop-box calculation, preview
// sizing & placement, and the show/hide hover timing state machine.
import type { Rect } from "./geom";
import { anchorOf, type PageLink } from "./links";

/** Semantic kind of an internal link target, used to choose its crop box. */
type TargetKind = "reference" | "figure" | "table" | "section" | "equation" | "footnote" | "other";

/** Minimal layout block shape needed to compute crop regions. */
export interface PreviewBlock {
  x: number;
  y: number;
  w: number;
  h: number;
  size?: number;
  kind: string;
  text?: string;
}

/** A box in viewport/client coordinates (e.g. DOMRect). */
interface ClientBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Detected horizontal column structure of a page, in scale-1 page units. */
interface Columns {
  twoColumn: boolean;
  contentLeft: number;
  contentRight: number;
  left?: [number, number];
  right?: [number, number];
  mid: number;
}

/** Inputs to computeCropBox, all in top-left scale-1 page units. */
export interface CropInput {
  pageW: number;
  pageH: number;
  targetX: number | null;
  targetY: number;
  kind: TargetKind;
  label?: string | null;
  blocks: readonly PreviewBlock[];
  visuals?: readonly Rect[];
}

export const SHOW_DELAY_MS = 300;
export const HIDE_DELAY_MS = 200;

const PAD_X = 10;
const PAD_Y = 8;
/** Default vertical window height for sections/appendices/equations/fallbacks (~30% of page). */
const DEFAULT_HEIGHT_RATIO = 0.3;
/** Maximum reference block height before clamping around targetY (guards merged ref blocks). */
const MAX_REF_HEIGHT_RATIO = 0.45;
/** Maximum figure/table crop height so huge floats stay a compact preview. */
const MAX_FLOAT_HEIGHT_RATIO = 0.68;

/** isInternalLink reports whether a PageLink targets an internal PDF destination (not a URL). */
export function isInternalLink(link: Pick<PageLink, "dest" | "url"> | null | undefined): boolean {
  return !!link && !!link.dest && !link.url;
}

/** destKeyOf turns a named or explicit PDF destination into a stable cache key. */
export function destKeyOf(dest: string | unknown[]): string {
  return typeof dest === "string" ? `n:${dest}` : `e:${JSON.stringify(dest)}`;
}

type LinkHint = Pick<PageLink, "dest" | "url" | "label" | "text" | "pre" | "post">;
type FloatKind = "figure" | "table";

export function excludedDestination(dest: PageLink["dest"]) {
  return typeof dest === "string" &&
    /^(?:algorithm|lstlisting|(?:sub){0,2}section|(?:sub)?paragraph|chapter|part|appendix|cite|bib|equation|AMS|H?footnote|theorem|lemma|lot|lof|page|item)\*?(?:[.:]|$)/i.test(dest);
}

function printedAnchor(link: LinkHint) {
  const a = anchorOf({ rect: { x: 0, y: 0, w: 0, h: 0 }, ...link });
  if (a?.kind === "figure" || a?.kind === "table") return a;
  const match = /(?:^|[^a-z])(figure|fig\.|table|图|表)\s*((?:[A-Z]\.?)?\d+(?:\.\d+)?[a-z]?)\s*$/i.exec(
    link.pre + (link.label || link.text),
  ) ?? /^(figure|fig\.|table|图|表)\s*((?:[A-Z]\.?)?\d+(?:\.\d+)?[a-z]?)\b/i.exec(link.text);
  return match ? { kind: /^(?:表|table)/i.test(match[1]!) ? "table" : "figure", label: match[2]! } : a;
}

export function classifyFloatJumpTarget(link: LinkHint): FloatKind | null {
  if (!isInternalLink(link) || excludedDestination(link.dest)) return null;
  if (typeof link.dest === "string") {
    if (/^(?:sub)?fig(?:ure)?\*?[.:]/i.test(link.dest)) return "figure";
    if (/^(?:sub)?(?:tab(?:le)?\*?|tbl)[.:]/i.test(link.dest)) return "table";
  }
  const kind = printedAnchor(link)?.kind;
  return kind === "figure" || kind === "table" ? kind : null;
}

/** classifyTarget classifies what an internal link points to from its named
 * destination and surrounding anchor text. */
export function classifyTarget(link: LinkHint): TargetKind {
  const float = classifyFloatJumpTarget(link);
  if (float) return float;
  if (typeof link.dest === "string") {
    const d = link.dest;
    if (/^(?:cite|bib)\./i.test(d)) return "reference";
    // Preserve algorithm previews, but never opt them into centred jumps.
    if (/^(?:algorithm|lstlisting)\./i.test(d)) return "figure";
    if (/^(?:equation|AMS)\./i.test(d)) return "equation";
    if (/^H?footnote\./i.test(d)) return "footnote";
    if (/^(?:section|subsection|subsubsection|paragraph|subparagraph|chapter|appendix|part)\./i.test(d)) return "section";
  }
  const a = anchorOf({ rect: { x: 0, y: 0, w: 0, h: 0 }, ...link });
  if (!a) return "other";
  switch (a.kind) {
    case "cite":
      return "reference";
    case "figure":
    case "algorithm":
      return "figure";
    case "table":
      return "table";
    case "equation":
    case "eqref":
      return "equation";
    case "footnote":
      return "footnote";
    case "section":
    case "appendix":
      return "section";
    default:
      return "other";
  }
}

/** extractTargetLabel returns the figure/table/etc. number label if known,
 * e.g. "3" for Figure 3 or "A.2" for Table A.2. */
export function extractTargetLabel(link: LinkHint): string | null {
  const a = printedAnchor(link);
  if (a && (a.kind === "figure" || a.kind === "table")) return a.label;
  if (typeof link.dest === "string") {
    if (/\.caption\./i.test(link.dest)) return null;
    const m = /^(?:sub)?(?:fig(?:ure)?|tab(?:le)?|tbl|algorithm|lstlisting)\*?[.:]((?:[A-Z]\.?)?\d+(?:\.\d+)*[a-z]?)$/i.exec(link.dest);
    if (m) return m[1]!;
  }
  return link.label || null;
}

/** detectColumns infers single- or two-column content bounds from a page's layout blocks. */
export function detectColumns(blocks: readonly PreviewBlock[], pageW: number): Columns {
  const fallback: Columns = {
    twoColumn: false,
    contentLeft: pageW * 0.06,
    contentRight: pageW * 0.94,
    mid: pageW / 2,
  };
  const bs = blocks.filter((b) => b.kind !== "cell" && b.w >= pageW * 0.12 && b.h > 0);
  if (!bs.length) return fallback;

  let contentLeft = Math.max(0, Math.min(...bs.map((b) => b.x)));
  let contentRight = Math.min(pageW, Math.max(...bs.map((b) => b.x + b.w)));
  const span = contentRight - contentLeft;
  if (span < pageW * 0.2) {
    contentLeft = fallback.contentLeft;
    contentRight = fallback.contentRight;
  }
  const mid = (contentLeft + contentRight) / 2;
  const fullSpan = contentRight - contentLeft;
  const narrow = bs.filter((b) => b.w < fullSpan * 0.54);
  const leftBlocks = narrow.filter((b) => b.x + b.w <= mid + 6);
  const rightBlocks = narrow.filter((b) => b.x >= mid - 6);

  if (leftBlocks.length && rightBlocks.length) {
    const lx0 = Math.max(0, Math.min(...leftBlocks.map((b) => b.x)));
    const lx1 = Math.min(pageW, Math.max(...leftBlocks.map((b) => b.x + b.w)));
    const rx0 = Math.max(0, Math.min(...rightBlocks.map((b) => b.x)));
    const rx1 = Math.min(pageW, Math.max(...rightBlocks.map((b) => b.x + b.w)));
    if (lx1 <= rx0 + 4 && lx1 - lx0 >= pageW * 0.18 && rx1 - rx0 >= pageW * 0.18) {
      return {
        twoColumn: true,
        contentLeft,
        contentRight,
        left: [lx0, lx1],
        right: [rx0, rx1],
        mid: (lx1 + rx0) / 2,
      };
    }
  }
  return { twoColumn: false, contentLeft, contentRight, mid };
}

function clampRect(x0: number, y0: number, x1: number, y1: number, pageW: number, pageH: number): Rect {
  const cx0 = Math.max(0, Math.min(pageW, x0));
  const cy0 = Math.max(0, Math.min(pageH, y0));
  const cx1 = Math.max(cx0 + 1, Math.min(pageW, x1));
  const cy1 = Math.max(cy0 + 1, Math.min(pageH, y1));
  return {
    x: Math.min(cx0, Math.max(0, pageW - 1)),
    y: Math.min(cy0, Math.max(0, pageH - 1)),
    w: Math.min(pageW, cx1 - cx0),
    h: Math.min(pageH, cy1 - cy0),
  };
}

function horizontalMatch(b: PreviewBlock, targetX: number | null): boolean {
  return targetX === null || (targetX >= b.x - 36 && targetX <= b.x + b.w + 16);
}

function findReferenceBlock(candidates: readonly PreviewBlock[], targetX: number | null, targetY: number): PreviewBlock | null {
  const horiz = candidates.filter((b) => horizontalMatch(b, targetX));
  const pool = horiz.length ? horiz : candidates;
  if (!pool.length) return null;

  // 1. Direct containment: avoid grazing the very bottom edge of the preceding entry
  //    when hyperref places the anchor just above the next entry.
  const inside = pool.filter((b) => {
    const innerBottom = b.y + Math.max(b.h - 2, b.h * 0.85);
    return targetY >= b.y - 2 && targetY <= innerBottom;
  });
  if (inside.length) {
    if (targetX === null || inside.length === 1) return inside[0]!;
    return inside.reduce((best, b) => (Math.abs(b.x - targetX) < Math.abs(best.x - targetX) ? b : best));
  }

  // 2. Nearest entry starting at or just below targetY (typical hyperref \bibitem anchor).
  let best: PreviewBlock | null = null;
  let bestDist = Infinity;
  for (const b of pool) {
    const dy = b.y - targetY;
    const maxDy = Math.max(24, (b.size ?? 10) * 2.4);
    if (dy >= -4 && dy <= maxDy && dy < bestDist) {
      best = b;
      bestDist = dy;
    }
  }
  return best;
}

const plain = (text = "") => text.replace(/<\/?(?:b|i|u|code|c(?:=#[\da-f]+)?)>/gi, "").trim();
const captionPrefix = /^(Figure|Fig\.|Table|Algorithm|Listing)\s*((?:[A-Z]\.?)?\d+(?:\.\d+)?[a-z]?)\b/i;

function captionInfo(b: PreviewBlock, label?: string | null) {
  if (b.kind !== "caption" && b.kind !== "text") return null;
  const text = plain(b.text);
  const m = captionPrefix.exec(text);
  if (!m) return null;
  const exact = !!label && [label, label.replace(/[a-z]$/i, "")].some((l) => l.toLowerCase() === m[2]!.toLowerCase());
  const rest = text.slice(m[0].length).trim();
  if (b.kind === "text" && !/^[:.\-–—]/.test(rest) &&
      (/^[a-z]/.test(rest) || (!/^<b>/i.test(b.text?.trim() ?? "") && !(exact && /^[A-Z]/.test(rest))))) return null;
  return { kind: /^table/i.test(m[1]!) ? "table" : "figure", exact };
}

function spansBothColumns(b: PreviewBlock, cols: Columns, pageW: number): boolean {
  if (!cols.twoColumn) return true;
  if (b.x < cols.mid && b.x + b.w > cols.mid) return true;
  // Short centered caption sitting straddling/centered around the page midline.
  const center = b.x + b.w / 2;
  const inLeft = b.x + b.w <= cols.mid - 8;
  const inRight = b.x >= cols.mid + 8;
  return !inLeft && !inRight && Math.abs(center - cols.mid) < pageW * 0.08;
}

function captionCompatible(b: PreviewBlock, cols: Columns, targetX: number | null, pageW: number): boolean {
  if (!cols.twoColumn || targetX === null) return true;
  if (spansBothColumns(b, cols, pageW)) return true;
  const capLeft = b.x + b.w / 2 < cols.mid;
  const targetLeft = targetX < cols.mid;
  return capLeft === targetLeft;
}

function findCaptionBlock(
  blocks: readonly PreviewBlock[],
  cols: Columns,
  kind: "figure" | "table",
  label: string | null | undefined,
  targetX: number | null,
  targetY: number,
  pageW: number,
  pageH: number,
): PreviewBlock | null {
  let best: PreviewBlock | null = null;
  let score = Infinity;
  for (const b of blocks) {
    if (bottom(b) < targetY - 4 || b.y - targetY > pageH * 0.92) continue;
    const info = b.kind === "caption" && !b.text ? { kind, exact: false } : captionInfo(b, label);
    if (info?.kind !== kind) continue;
    // Exact number, compatible column, layout caption, then nearest anchor.
    const rank = (info.exact ? 0 : 8) + (captionCompatible(b, cols, targetX, pageW) ? 0 : 4)
      + (b.kind === "caption" ? 0 : 2);
    const distance = rank * pageH + Math.abs(b.y - targetY);
    if (distance < score) {
      score = distance;
      best = b;
    }
  }
  return best;
}

function columnSpanFor(cols: Columns, blocks: readonly PreviewBlock[], targetX: number | null, targetY: number): [number, number] {
  if (!cols.twoColumn) return [cols.contentLeft, cols.contentRight];
  const fullSpan = cols.contentRight - cols.contentLeft;
  const wideAtTarget = blocks.find(
    (b) =>
      b.kind !== "cell" &&
      b.w > fullSpan * 0.58 &&
      b.x < cols.mid &&
      b.x + b.w > cols.mid &&
      targetY >= b.y - 16 &&
      targetY <= b.y + b.h + 10,
  );
  if (wideAtTarget) {
    return [Math.min(cols.contentLeft, wideAtTarget.x), Math.max(cols.contentRight, wideAtTarget.x + wideAtTarget.w)];
  }
  if (targetX !== null) return targetX < cols.mid ? cols.left! : cols.right!;
  // Destination had no X (e.g. FitH): infer column from blocks starting near targetY.
  const near = blocks.filter((b) => b.kind !== "cell" && b.y >= targetY - 12 && b.y <= targetY + 48);
  if (near.length) {
    const allLeft = near.every((b) => b.x + b.w <= cols.mid + 6);
    if (allLeft) return cols.left!;
    const allRight = near.every((b) => b.x >= cols.mid - 6);
    if (allRight) return cols.right!;
  }
  return [cols.contentLeft, cols.contentRight];
}

export function figureCaption(input: CropInput): PreviewBlock | null {
  const { blocks, pageW, pageH, targetX, targetY, label } = input;
  return findCaptionBlock(blocks, detectColumns(blocks, pageW), input.kind === "table" ? "table" : "figure", label, targetX, targetY, pageW, pageH);
}

/** A first-page teaser can precede the first paragraph retained by layout.
 * Recover its lines for this preview only, stopping before the abstract. */
export function captionFromLines(
  lines: readonly { x0: number; x1: number; top: number; bottom: number; size: number; text: string }[],
  targetY: number,
): PreviewBlock | null {
  const index = lines.findIndex((l) => Math.abs(l.top - targetY) <= 14 && captionPrefix.test(plain(l.text)));
  const first = lines[index];
  if (!first) return null;
  let right = first.x1, end = first.bottom;
  for (const l of lines.slice(index + 1)) {
    if (l.top - end > first.size * 0.65 || captionPrefix.test(plain(l.text)) || /^\s*abstract\b/i.test(l.text)) break;
    if (Math.abs(l.x0 - first.x0) > first.size * 2 || Math.abs(l.size - first.size) > 1) continue;
    right = Math.max(right, l.x1);
    end = Math.max(end, l.bottom);
  }
  return { kind: "caption", text: first.text, x: first.x0, y: first.top, w: right - first.x0, h: end - first.top };
}

export function needsFigureVisuals(cap: PreviewBlock | null, targetY: number): boolean {
  return !cap || cap.y - targetY < 36;
}

const FIGURE_GAP = 48;
const bottom = (r: Rect) => r.y + r.h;

/** Walk from the caption outwards. The next panel can be separated from
 * the previous one by a row of subfigure labels. */
function adjacentPanels(visuals: readonly Rect[], start: number, limit: number, above: boolean): Rect[] {
  const candidates = visuals.filter((v) => above
    ? v.y >= limit - 4 && bottom(v) <= start + 6 && v.y < start
    : bottom(v) <= limit + 4 && v.y >= start - 6 && bottom(v) > start);
  candidates.sort((a, b) => above ? bottom(b) - bottom(a) : a.y - b.y);
  const panels: Rect[] = [];
  let edge = start;
  for (const v of candidates) {
    if ((above ? edge - bottom(v) : v.y - edge) > FIGURE_GAP) break;
    panels.push(v);
    edge = above ? Math.min(edge, v.y) : Math.max(edge, bottom(v));
  }
  return panels;
}

// Plot text is sometimes classified as prose. Keep it inside a form
// or between two consecutive panels, never across a heading or caption.
function inPlot(b: PreviewBlock, visuals: readonly Rect[]) {
  let prev = -Infinity, next = Infinity;
  for (const v of visuals) {
    if (v.x >= b.x + b.w || v.x + v.w <= b.x) continue;
    if (v.y <= b.y + 2 && bottom(v) >= bottom(b) - 2 && v.x <= b.x + 4 && v.x + v.w >= b.x + b.w - 4) return true;
    if (bottom(v) <= b.y + 2) prev = Math.max(prev, bottom(v));
    if (v.y >= bottom(b) - 2) next = Math.min(next, v.y);
  }
  return next - prev <= FIGURE_GAP;
}

function figureBounds(input: CropInput, cols: Columns, cap: PreviewBlock | null, targetY: number): Rect | null {
  const { blocks, pageW, pageH, targetX, visuals: all = [] } = input;
  const top = cap?.y ?? targetY;
  const end = cap ? bottom(cap) : targetY;
  const span = cols.contentRight - cols.contentLeft;
  let [x0, x1] = cap ? [cols.contentLeft, cols.contentRight] : columnSpanFor(cols, blocks, targetX, targetY);
  let minX = 0, maxX = pageW;
  if (cap) {
    const center = cap.x + cap.w / 2;
    const narrow = cap.w < span * 0.54 && Math.abs(center - cols.mid) > span * 0.08;
    const left = center < cols.mid;
    if (narrow && cols.twoColumn) {
      // A short caption can label several panels across its entire column.
      [x0, x1] = left ? cols.left! : cols.right!;
      if (left) maxX = cols.mid;
      else minX = cols.mid;
    } else if (narrow) {
      // Require prose beside the caption or its image before treating it
      // as a wrapfigure. Stop expansion at the prose edge.
      const aligned = all.filter((v) => v.x < cap.x + cap.w && v.x + v.w > cap.x);
      const panels = adjacentPanels(aligned, top, 0, true);
      for (const b of blocks) {
        if (b.kind !== "text" && b.kind !== "reference") continue;
        if (left ? b.x < cap.x + cap.w : b.x + b.w > cap.x) continue;
        const besideCaption = b.y < end && bottom(b) > top;
        if (!besideCaption && !panels.some((v) => v.y < bottom(b) && bottom(v) > b.y)) continue;
        if (inPlot(b, all)) continue;
        if (left) maxX = Math.min(maxX, b.x);
        else minX = Math.max(minX, b.x + b.w);
      }
    }
    x0 = Math.max(minX, Math.min(x0, cap.x));
    x1 = Math.min(maxX, Math.max(x1, cap.x + cap.w));
  }
  const visuals = all.filter((v) => v.x < x1 && v.x + v.w > x0);
  let ceiling = 0, floor = pageH;
  for (const b of blocks) {
    if (b === cap || b.x >= x1 - 4 || b.x + b.w <= x0 + 4) continue;
    if (b.kind !== "heading" && b.kind !== "caption" && !captionInfo(b) &&
        !((b.kind === "text" || b.kind === "reference") && !inPlot(b, visuals))) continue;
    if (bottom(b) <= top) ceiling = Math.max(ceiling, bottom(b));
    if (b.y >= end) floor = Math.min(floor, b.y);
  }

  let panels = adjacentPanels(visuals, top, ceiling, true);
  // A preceding table's horizontal rules can be within the panel gap.
  if (blocks.some(b => captionInfo(b)?.kind === "table" && b.y < top)) {
    const firstImage = panels.filter(v => v.h > 24);
    if (firstImage.length) {
      const edge = Math.min(...firstImage.map(v => v.y));
      panels = panels.filter(v => v.y >= edge);
    }
  }
  const above = panels.length > 0;
  if (!cap) {
    // Without a caption a lone rule is weak evidence. Preserve the usual
    // downward window when the destination could be a top anchor.
    if (!panels.some((v) => v.h >= 12 && v.w >= 12) ||
        adjacentPanels(visuals, end, floor, false).some((v) => v.h >= 12 && v.w >= 12)) return null;
  } else if (!above) {
    panels = adjacentPanels(visuals, end, floor, false);
  }

  // The column is a search window. Use actual panel and caption widths for zoomed jumps.
  if (cap && panels.length) {
    x0 = cap.x;
    x1 = right(cap);
  }
  let y0 = Math.min(top, targetY), y1 = end;
  for (const v of panels) {
    y0 = Math.min(y0, v.y);
    y1 = Math.max(y1, bottom(v));
    x0 = Math.min(x0, v.x);
    x1 = Math.max(x1, v.x + v.w);
  }
  if (!panels.length) y0 = ceiling || Math.max(0, top - pageH * DEFAULT_HEIGHT_RATIO);
  return clampRect(Math.max(minX, x0), y0, Math.min(maxX, x1), y1, pageW, pageH);
}

const right = (r: Rect) => r.x + r.w;
const rule = (r: Rect) => r.h <= 4 && r.w > 30;

function tableBounds(input: CropInput, cap: PreviewBlock, visuals: Rect[]): Rect | null {
  const { pageH, pageW, blocks, targetY } = input;
  let left = 0, limit = pageW;
  // A short centred title alone tells us nothing about the table width.
  // Only clip at a neighbouring column when it actually overlaps the title.
  for (const b of blocks) {
    if (b === cap || bottom(b) <= cap.y || b.y >= bottom(cap) || b.kind === "cell") continue;
    if (right(b) <= cap.x) left = Math.max(left, right(b));
    if (b.x >= right(cap)) limit = Math.min(limit, b.x);
  }
  const overlaps = (b: Rect) => b.x < limit - 4 && right(b) > left + 4;
  let floor = pageH, ceiling = 0;
  const cells: Rect[] = [];
  const rows: Rect[] = [];
  for (const b of blocks) {
    if (b === cap || !overlaps(b)) continue;
    if (b.kind === "cell") {
      cells.push(b);
      continue;
    }
    // A column of values or a misclassified row between rules isn't prose.
    const title = captionInfo(b) || (b.kind === "caption" && !/^\([a-z]\)/i.test(plain(b.text)));
    const prose = b.kind === "reference" || (b.kind === "text" && b.w > (limit - left) * 0.56 && b.h > 22);
    const heading = b.kind === "heading" && !/^(?:\d+\s|\([a-z]\))/i.test(plain(b.text));
    // Some table headers are classified as section headings. A short label
    // immediately between two matching rules is part of the table.
    if (heading && visuals.some(v => rule(v) && bottom(v) <= b.y && b.y - bottom(v) <= 12 &&
        v.x < right(b) && right(v) > b.x && visuals.some(r => rule(r) &&
        r.y >= bottom(b) && r.y - bottom(b) <= 12 && Math.abs(r.x - v.x) < 6 && Math.abs(r.w - v.w) < 6))) continue;
    if (!title && !prose && !heading) {
      if (b.kind === "text" && b.h <= 18) rows.push(b);
      continue;
    }
    if (bottom(b) <= cap.y) ceiling = Math.max(ceiling, bottom(b));
    if (b.y >= bottom(cap)) floor = Math.min(floor, b.y);
  }

  const marks = visuals.filter((v) => overlaps(v) && v.w > 30 && v.x >= left - 4 && right(v) <= limit + 4);
  function body(above: boolean, textOnly = false): Rect[] {
    const start = above ? cap.y : bottom(cap);
    const near = (r: Rect) => above ? -bottom(r) : r.y;
    const far = (r: Rect) => above ? -r.y : bottom(r);
    const origin = above ? -start : start;
    const eligible = (r: Rect) => near(r) >= origin - (above ? 5 : Math.max(5, cap.h - 6)) && far(r) <= (above ? -ceiling : floor) + 3;
    const candidates = (textOnly ? rows : [...marks, ...cells]).filter(eligible).sort((a, b) => near(a) - near(b));
    const found: Rect[] = [];
    let edge = origin;
    for (const r of candidates) {
      const gap = near(r) - edge;
      if (textOnly) {
        if (gap > (found.length ? 8 : 16)) break;
        found.push(r);
        edge = Math.max(edge, far(r));
        continue;
      }
      const aligned = found.some(v => Math.abs(v.x - r.x) < 8 && Math.abs(right(v) - right(r)) < 8);
      const row = found.some(v => v.w > 30 && r.x >= v.x - 8 && right(r) <= right(v) + 8);
      // Row shading can coalesce into one tall rectangle flush with a rule.
      const shaded = r.h <= 90 && row && (gap <= 5 || candidates.some(v => rule(v) && Math.abs(near(v) - far(r)) <= 4));
      if (r.h > 40 && !cells.includes(r) && !shaded) {
        if (Math.abs(near(r) - origin) < 6 &&
            candidates.some(v => rule(v) && (v.x >= right(r) || right(v) <= r.x))) continue;
        break;
      }
      if (gap > FIGURE_GAP && !(aligned && r.h <= 24)) break;
      found.push(r);
      edge = Math.max(edge, far(r));
    }
    return found;
  }
  let parts = body(false);
  if (!parts.length) parts = body(true);
  if (!parts.length) parts = body(false, true);
  if (!parts.length) parts = body(true, true);
  if (!parts.length) return null;
  // A side plot sharing the rows' vertical extent belongs to the table.
  const end = Math.max(bottom(cap), ...parts.map(bottom));
  for (const v of marks) {
    if (v.h > 40 && Math.abs(v.y - bottom(cap)) < 6 && Math.abs(bottom(v) - end) < 18) parts.push(v);
  }
  return clampRect(Math.max(left, Math.min(cap.x, ...parts.map(p => p.x))),
    Math.min(targetY, cap.y, ...parts.map(p => p.y)), Math.min(limit, Math.max(right(cap), ...parts.map(right))),
    Math.max(end, ...parts.map(bottom)), pageW, pageH);
}

/** Physical bounds in page units. Only previews may trim these. */
export function solveFloatBounds(input: CropInput): Rect | null {
  const { kind, blocks, pageH, pageW, targetY } = input;
  if (kind !== "figure" && kind !== "table") return null;
  const cap = figureCaption(input);
  const margin = Math.min(52, pageH * 0.07);
  const visuals = (input.visuals ?? []).filter(v => !rule(v) || (v.y >= margin && v.y <= pageH - margin));
  const cols = detectColumns(blocks, pageW);
  if (cap && !needsFigureVisuals(cap, targetY)) {
    // hypcap points to the top, sometimes a baseline inside the image.
    const panels = visuals.filter(v => v.y >= targetY - 20 && bottom(v) <= cap.y + 4 &&
      v.x < right(cap) && right(v) > cap.x && (kind === "table" || v.h > 4));
    const [x0, x1] = spansBothColumns(cap, cols, pageW) ? [cols.contentLeft, cols.contentRight]
      : cap.x < cols.mid ? cols.left! : cols.right!;
    return clampRect(Math.min(cap.x, panels.length ? pageW : x0, ...panels.map(v => v.x)),
      Math.min(targetY, ...panels.map(v => v.y)), Math.max(right(cap), panels.length ? 0 : x1, ...panels.map(right)),
      bottom(cap), pageW, pageH);
  }
  if (kind === "table") return cap ? tableBounds(input, cap, visuals) : null;
  return figureBounds({ ...input, visuals }, cols, cap, targetY);
}

function paddedFloat(input: CropInput, box: Rect) {
  const max = input.pageH * MAX_FLOAT_HEIGHT_RATIO;
  const pad = Math.max(0, Math.min(PAD_Y, (max - box.h) / 2));
  let y = box.y - pad, end = bottom(box) + pad;
  let padX = PAD_X;
  const atCaption = needsFigureVisuals(figureCaption(input), input.targetY);
  if (input.kind === "figure" && atCaption) {
    for (const b of input.blocks) {
      if (bottom(b) <= box.y) y = Math.max(y, bottom(b));
      else if (b.y >= bottom(box)) end = Math.min(end, b.y);
      else if (b.x >= right(box) || right(b) <= box.x) padX = 0;
    }
  }
  if (end - y > max) {
    if (input.targetY - box.y < 36 && atCaption) y = end - max;
    else end = y + max;
  }
  return clampRect(box.x - padX, y, right(box) + padX, end, input.pageW, input.pageH);
}

/** computeCropBox computes the target PDF region (in top-left scale-1 page units)
 * to render inside the link preview popup. */
export function computeCropBox(input: CropInput, solved = solveFloatBounds(input)): Rect {
  const { pageW, pageH, targetX, kind, blocks } = input;
  const targetY = Math.max(0, Math.min(pageH, input.targetY));
  if (!(pageW > 0 && pageH > 0)) return { x: 0, y: 0, w: 1, h: 1 };

  // 1. Reference entry: show just the targeted reference block.
  const refBlocks = blocks.filter((b) => b.kind === "reference");
  const tryRef = kind === "reference" || (kind !== "figure" && kind !== "table" && refBlocks.length > 0);
  if (tryRef) {
    let ref = findReferenceBlock(refBlocks, targetX, targetY);
    // Single-page lazy analysis on a continuation bibliography page lacks the
    // "References" heading from an earlier page, so entries are tagged "text".
    if (!ref && kind === "reference" && refBlocks.length === 0) {
      const candidate = findReferenceBlock(
        blocks.filter((b) => b.kind === "text"),
        targetX,
        targetY,
      );
      if (candidate && candidate.h <= pageH * MAX_REF_HEIGHT_RATIO) ref = candidate;
    }
    if (ref) {
      const x0 = targetX !== null && targetX < ref.x && targetX >= ref.x - 36 ? targetX : ref.x;
      const x1 = ref.x + ref.w;
      if (ref.h <= pageH * MAX_REF_HEIGHT_RATIO) {
        return clampRect(x0 - PAD_X, ref.y - PAD_Y, x1 + PAD_X, ref.y + ref.h + PAD_Y, pageW, pageH);
      }
      const y0 = Math.max(ref.y, targetY - PAD_Y);
      const y1 = Math.min(ref.y + ref.h, y0 + pageH * 0.25);
      return clampRect(x0 - PAD_X, y0 - PAD_Y, x1 + PAD_X, y1 + PAD_Y, pageW, pageH);
    }
  }

  if (solved) return paddedFloat(input, solved);
  const cols = detectColumns(blocks, pageW);

  // 3. Section / Appendix / Equation / Footnote / Other (and captionless fallback):
  //    fixed-height window (~30% of page height) in the target's column.
  const [colX0, colX1] = columnSpanFor(cols, blocks, targetX, targetY);
  const topPad = kind === "equation" ? 14 : 10;
  const winH = pageH * DEFAULT_HEIGHT_RATIO;
  let y0 = Math.max(0, targetY - topPad);
  const y1 = Math.min(pageH, y0 + winH);
  if (y1 - y0 < 36) y0 = Math.max(0, y1 - Math.min(winH, pageH * 0.15));
  return clampRect(colX0 - PAD_X, y0, colX1 + PAD_X, y1, pageW, pageH);
}

/** computePreviewSize picks the CSS display dimensions (in px) for a crop box
 * so text stays legible while fitting comfortably inside the window. */
export function computePreviewSize(
  crop: { w: number; h: number },
  viewerScale: number,
  viewport: { w: number; h: number },
): { w: number; h: number } {
  const cw = Math.max(1, crop.w);
  const ch = Math.max(1, crop.h);
  const desired = Math.max(1.15, Math.min(viewerScale > 0 ? viewerScale : 1.25, 1.8));
  const maxW = Math.max(160, Math.min(540, viewport.w - 32));
  const maxH = Math.max(120, Math.min(440, Math.round(viewport.h * 0.55)));
  const scale = Math.min(desired, maxW / cw, maxH / ch);
  return {
    w: Math.max(1, Math.round(cw * scale)),
    h: Math.max(1, Math.round(ch * scale)),
  };
}

interface PreviewPlacement {
  left: number;
  top: number;
  placement: "below" | "above";
}

/** placePreview places a preview popup of size (w, h) flush beside a link's
 * bounding box, keeping it wholly within the viewport by margin. */
export function placePreview(
  anchor: ClientBox,
  size: { w: number; h: number },
  viewport: { w: number; h: number },
  gap = 6,
  margin = 8,
): PreviewPlacement {
  const center = (anchor.left + anchor.right) / 2;
  const maxLeft = Math.max(margin, viewport.w - size.w - margin);
  const left = Math.round(Math.max(margin, Math.min(center - size.w / 2, maxLeft)));
  const below = viewport.h - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  if (size.h <= below) {
    return { left, top: Math.round(anchor.bottom + gap), placement: "below" };
  }
  if (size.h <= above) {
    return { left, top: Math.round(anchor.top - gap - size.h), placement: "above" };
  }
  if (below >= above) {
    const maxTop = Math.max(margin, viewport.h - size.h - margin);
    return { left, top: Math.round(Math.max(margin, Math.min(anchor.bottom + gap, maxTop))), placement: "below" };
  }
  return { left, top: Math.round(Math.max(margin, anchor.top - gap - size.h)), placement: "above" };
}

/** Timer scheduler interface for deterministic testing of PreviewHoverMachine. */
export interface TimerScheduler {
  set(fn: () => void, ms: number): number;
  clear(id: number): void;
}

const defaultTimers: TimerScheduler = {
  set: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clear: (id) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
};

type HoverPhase = "idle" | "pending" | "visible" | "hiding";

interface HoverCallbacks<T> {
  onShow: (payload: T) => void;
  onHide: () => void;
}

/** PreviewHoverMachine governs the Zotero-style show/hide timing of the link
 * preview popup:
 * - Hovering a link waits showDelayMs (~300ms) before showing.
 * - Moving the pointer into the popup keeps it open and cancels any pending switch.
 * - Leaving both the link and the popup waits hideDelayMs (~200ms) before hiding.
 * - dismiss() (Esc, scroll, click, drag, blur) hides immediately and cancels all timers. */
export class PreviewHoverMachine<T> {
  private showTimer: number | null = null;
  private hideTimer: number | null = null;
  private activeKey: string | null = null;
  private activePayload: T | null = null;
  private pendingKey: string | null = null;
  private pendingPayload: T | null = null;
  private hoveredLinkKey: string | null = null;
  private inPopup = false;

  constructor(
    private callbacks: HoverCallbacks<T>,
    private showDelayMs = SHOW_DELAY_MS,
    private hideDelayMs = HIDE_DELAY_MS,
    private timers: TimerScheduler = defaultTimers,
  ) {}

  get state(): HoverPhase {
    if (this.activeKey !== null) return this.hideTimer !== null ? "hiding" : "visible";
    return this.pendingKey !== null ? "pending" : "idle";
  }

  get current(): T | null {
    return this.activePayload;
  }

  enterLink(key: string, payload: T) {
    this.hoveredLinkKey = key;
    this.cancelHide();

    // Re-entered the link whose preview is already visible.
    if (this.activeKey === key) {
      this.cancelShow();
      this.activePayload = payload;
      return;
    }

    // Already waiting to show this exact link.
    if (this.pendingKey === key) {
      this.pendingPayload = payload;
      return;
    }

    this.cancelShow();
    this.pendingKey = key;
    this.pendingPayload = payload;
    this.showTimer = this.timers.set(() => {
      this.showTimer = null;
      const nextKey = this.pendingKey;
      const nextPayload = this.pendingPayload;
      this.pendingKey = null;
      this.pendingPayload = null;
      if (nextKey === null || nextPayload === null) return;
      this.activeKey = nextKey;
      this.activePayload = nextPayload;
      this.callbacks.onShow(nextPayload);
    }, this.showDelayMs);
  }

  leaveLink(key?: string) {
    if (key !== undefined && this.hoveredLinkKey !== key && this.pendingKey !== key) return;
    if (key === undefined || this.hoveredLinkKey === key) this.hoveredLinkKey = null;
    if (key === undefined || this.pendingKey === key) this.cancelShow();
    if (this.activeKey !== null && !this.inPopup && this.hoveredLinkKey === null) {
      this.scheduleHide();
    }
  }

  enterPopup() {
    this.inPopup = true;
    this.cancelHide();
    // Pointer crossed another link briefly on its way into the open preview: keep current.
    this.cancelShow();
  }

  leavePopup() {
    this.inPopup = false;
    if (this.activeKey !== null && this.hoveredLinkKey === null && this.pendingKey === null) {
      this.scheduleHide();
    }
  }

  dismiss() {
    this.cancelShow();
    this.cancelHide();
    this.hoveredLinkKey = null;
    this.inPopup = false;
    if (this.activeKey !== null) {
      this.activeKey = null;
      this.activePayload = null;
      this.callbacks.onHide();
    }
  }

  private scheduleHide() {
    if (this.hideTimer !== null) return;
    this.hideTimer = this.timers.set(() => {
      this.hideTimer = null;
      if (this.inPopup || this.hoveredLinkKey !== null) return;
      if (this.activeKey !== null) {
        this.activeKey = null;
        this.activePayload = null;
        this.callbacks.onHide();
      }
    }, this.hideDelayMs);
  }

  private cancelShow() {
    if (this.showTimer !== null) {
      this.timers.clear(this.showTimer);
      this.showTimer = null;
    }
    this.pendingKey = null;
    this.pendingPayload = null;
  }

  private cancelHide() {
    if (this.hideTimer !== null) {
      this.timers.clear(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
