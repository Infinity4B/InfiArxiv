// Pure, DOM-free logic for paper annotations: coordinate conversions between
// viewport/client rects and scale-1 page coordinates, translation segment
// range verification & fuzzy relocation, style preferences, and Markdown note
// block generation/update/removal under the "## 摘录" section.

import { buildPaperLink } from "./noteslogic";

export type AnnotationKind = "highlight" | "underline" | "note";
export type AnnotationColor = "yellow" | "green" | "blue" | "pink" | "purple";
export type AnnotationSide = "original" | "translation";

export const ANNOTATION_COLORS: readonly AnnotationColor[] = ["yellow", "green", "blue", "pink", "purple"];

export const ANNOTATION_COLOR_META: Record<
  AnnotationColor,
  {
    label: string;
    swatch: string;
    fillLight: string;
    fillNight: string;
    lineLight: string;
    lineNight: string;
    pdfRgb: readonly [number, number, number];
  }
> = {
  yellow: {
    label: "黄色",
    swatch: "#eab308",
    fillLight: "rgba(250, 204, 21, 0.36)",
    fillNight: "rgba(250, 204, 21, 0.28)",
    lineLight: "#ca8a04",
    lineNight: "#facc15",
    pdfRgb: [0.98, 0.85, 0.18],
  },
  green: {
    label: "绿色",
    swatch: "#22c55e",
    fillLight: "rgba(74, 222, 128, 0.32)",
    fillNight: "rgba(74, 222, 128, 0.26)",
    lineLight: "#16a34a",
    lineNight: "#4ade80",
    pdfRgb: [0.35, 0.85, 0.48],
  },
  blue: {
    label: "蓝色",
    swatch: "#3b82f6",
    fillLight: "rgba(96, 165, 250, 0.32)",
    fillNight: "rgba(96, 165, 250, 0.28)",
    lineLight: "#2563eb",
    lineNight: "#60a5fa",
    pdfRgb: [0.38, 0.65, 0.98],
  },
  pink: {
    label: "粉色",
    swatch: "#ec4899",
    fillLight: "rgba(244, 114, 182, 0.32)",
    fillNight: "rgba(244, 114, 182, 0.28)",
    lineLight: "#db2777",
    lineNight: "#f472b6",
    pdfRgb: [0.95, 0.45, 0.72],
  },
  purple: {
    label: "紫色",
    swatch: "#a855f7",
    fillLight: "rgba(192, 132, 252, 0.34)",
    fillNight: "rgba(192, 132, 252, 0.28)",
    lineLight: "#9333ea",
    lineNight: "#c084fc",
    pdfRgb: [0.75, 0.52, 0.98],
  },
};

export function normalizeColor(color: string | undefined): AnnotationColor {
  return (ANNOTATION_COLORS as readonly string[]).includes(color ?? "") ? (color as AnnotationColor) : "yellow";
}

export function normalizeKind(kind: string | undefined): AnnotationKind {
  return kind === "underline" || kind === "note" ? kind : "highlight";
}

// ------------------------------------------------------------ style prefs

const STYLE_PREF_KEY = "annotationStylePref";

export interface AnnotationStylePref {
  color: AnnotationColor;
  kind: "highlight" | "underline";
}

export function loadAnnotationStylePref(storage?: Pick<Storage, "getItem"> | null): AnnotationStylePref {
  const fallback: AnnotationStylePref = { color: "yellow", kind: "highlight" };
  try {
    const raw = storage?.getItem(STYLE_PREF_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AnnotationStylePref>;
    return {
      color: normalizeColor(parsed.color),
      kind: parsed.kind === "underline" ? "underline" : "highlight",
    };
  } catch {
    return fallback;
  }
}

export function saveAnnotationStylePref(storage: Pick<Storage, "setItem"> | null | undefined, pref: AnnotationStylePref) {
  try {
    storage?.setItem(STYLE_PREF_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage failures.
  }
}

// ------------------------------------------------ coordinate conversions

export interface ClientRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

/** Scale-1 top-left page coordinates: [x0, y0, x1, y1]. */
export type PageRect4 = [number, number, number, number];

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** clientRectToPageRect converts a client-space DOMRect on a page element into
 * scale-1 top-left page coordinates [x0, y0, x1, y1]. */
export function clientRectToPageRect(
  rect: ClientRectLike,
  pageBox: ClientRectLike,
  pageSize: { w: number; h: number },
): PageRect4 | null {
  const pw = pageBox.width ?? pageBox.right - pageBox.left;
  const ph = pageBox.height ?? pageBox.bottom - pageBox.top;
  if (!(pw > 0) || !(ph > 0) || !(pageSize.w > 0) || !(pageSize.h > 0)) return null;
  const x0 = clamp(((rect.left - pageBox.left) / pw) * pageSize.w, 0, pageSize.w);
  const y0 = clamp(((rect.top - pageBox.top) / ph) * pageSize.h, 0, pageSize.h);
  const x1 = clamp(((rect.right - pageBox.left) / pw) * pageSize.w, 0, pageSize.w);
  const y1 = clamp(((rect.bottom - pageBox.top) / ph) * pageSize.h, 0, pageSize.h);
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;
  return [round2(x0), round2(y0), round2(x1), round2(y1)];
}

/** mergeLineRects merges fragmented client rects (per glyph/span) that belong
 * to the same visual line into clean line highlight boxes. */
export function mergeLineRects(rects: readonly PageRect4[]): PageRect4[] {
  const clean = rects
    .filter(([x0, y0, x1, y1]) => x1 - x0 >= 0.5 && y1 - y0 >= 0.5)
    .map((r): PageRect4 => [r[0], r[1], r[2], r[3]])
    .sort((a, b) => (Math.abs(a[1] - b[1]) > 2 ? a[1] - b[1] : a[0] - b[0]));
  const out: PageRect4[] = [];
  for (const r of clean) {
    const prev = out[out.length - 1];
    if (!prev) {
      out.push(r);
      continue;
    }
    const ph = prev[3] - prev[1];
    const rh = r[3] - r[1];
    const minH = Math.min(ph, rh);
    const maxH = Math.max(ph, rh);
    const vOverlap = Math.min(prev[3], r[3]) - Math.max(prev[1], r[1]);
    const sameLine = vOverlap >= minH * 0.5 && Math.abs(prev[1] - r[1]) <= maxH * 0.45 && Math.abs(prev[3] - r[3]) <= maxH * 0.45;
    const hGap = r[0] - prev[2];
    if (sameLine && hGap <= maxH * 0.75 && r[2] >= prev[0] - maxH * 0.3) {
      prev[0] = round2(Math.min(prev[0], r[0]));
      prev[1] = round2(Math.min(prev[1], r[1]));
      prev[2] = round2(Math.max(prev[2], r[2]));
      prev[3] = round2(Math.max(prev[3], r[3]));
    } else {
      out.push(r);
    }
  }
  return out;
}

/** clientRectsToPageRects converts selection client rects on a page into merged
 * scale-1 page coordinates. */
export function clientRectsToPageRects(
  clientRects: readonly ClientRectLike[],
  pageBox: ClientRectLike,
  pageSize: { w: number; h: number },
): PageRect4[] {
  const raw: PageRect4[] = [];
  for (const cr of clientRects) {
    const pr = clientRectToPageRect(cr, pageBox, pageSize);
    if (pr) raw.push(pr);
  }
  return mergeLineRects(raw);
}

/** pageRectToViewportRect converts a scale-1 [x0, y0, x1, y1] rect to CSS
 * pixels inside the page element at the given viewport scale. */
export function pageRectToViewportRect(rect: PageRect4, scale: number): { left: number; top: number; width: number; height: number } {
  return {
    left: rect[0] * scale,
    top: rect[1] * scale,
    width: Math.max(0, (rect[2] - rect[0]) * scale),
    height: Math.max(0, (rect[3] - rect[1]) * scale),
  };
}

/** boundingPageBox computes the enclosing {x, y, w, h} box of rects in page units. */
export function boundingPageBox(rects: readonly PageRect4[]): { x: number; y: number; w: number; h: number } | null {
  if (!rects.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [ax0, ay0, ax1, ay1] of rects) {
    if (ax0 < x0) x0 = ax0;
    if (ay0 < y0) y0 = ay0;
    if (ax1 > x1) x1 = ax1;
    if (ay1 > y1) y1 = ay1;
  }
  if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** hitTestPageRects reports whether point (x, y) in scale-1 page units falls
 * inside any of rects (with optional tolerance padding). */
export function hitTestPageRects(rects: readonly PageRect4[], x: number, y: number, pad = 2): boolean {
  for (const [x0, y0, x1, y1] of rects) {
    if (x >= x0 - pad && x <= x1 + pad && y >= y0 - pad && y <= y1 + pad) return true;
  }
  return false;
}

// ----------------------------------------- translation range relocation

const FORMULA_CHAR = "\uFFFC";

function collapseWS(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** matchesAtRange checks whether slice (which may contain \uFFFC formula
 * placeholders) matches expectedText (which may hold rendered formula text). */
function matchesAtRange(slice: string, expectedText: string): boolean {
  const exp = collapseWS(expectedText);
  if (!exp) return slice.length > 0;
  if (!slice.includes(FORMULA_CHAR)) {
    return collapseWS(slice) === exp;
  }
  const parts = slice.split(FORMULA_CHAR).map((p) => collapseWS(p));
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part) continue;
    const found = exp.indexOf(part, pos);
    if (found < 0) return false;
    if (i === 0 && found > 0 && parts.length === 1) return false;
    pos = found + part.length;
  }
  return parts.some((p) => p.length > 0) || slice.includes(FORMULA_CHAR);
}

export interface RelocatedRange {
  range: [number, number];
  relocated: boolean;
  stale: boolean;
}

/** relocateSegmentRange resolves an annotation's [start, end] character offsets
 * inside blockText. If the text at [start, end] changed (e.g. after
 * re-translation or layout update), it searches for expectedText exactly and
 * then fuzzily inside blockText; if still not found, marks stale: true. */
export function relocateSegmentRange(
  blockText: string,
  range: readonly [number, number],
  expectedText: string,
): RelocatedRange {
  const len = blockText.length;
  const s0 = clamp(Math.floor(range[0]), 0, len);
  const e0 = clamp(Math.floor(range[1]), 0, len);
  if (e0 > s0) {
    const cur = blockText.slice(s0, e0);
    if (matchesAtRange(cur, expectedText)) {
      return { range: [s0, e0], relocated: false, stale: false };
    }
  }
  const needle = expectedText.trim();
  if (!needle) {
    return { range: [s0, e0], relocated: false, stale: e0 <= s0 };
  }

  // 1. Exact substring search (picking the occurrence closest to s0).
  const exactHits: number[] = [];
  let at = blockText.indexOf(needle);
  while (at >= 0) {
    exactHits.push(at);
    at = blockText.indexOf(needle, at + 1);
  }
  if (exactHits.length > 0) {
    exactHits.sort((a, b) => Math.abs(a - s0) - Math.abs(b - s0));
    const best = exactHits[0]!;
    return { range: [best, best + needle.length], relocated: true, stale: false };
  }

  // 2. Whitespace-tolerant exact match over stripped spaces.
  const fuzzy = fuzzyLocate(blockText, needle, s0);
  if (fuzzy) {
    return { range: fuzzy, relocated: true, stale: false };
  }
  return { range: [s0, e0], relocated: false, stale: true };
}

/** Older multi-block annotations store only the whole selection. Check their
 * slices against the corresponding part of that quote at the saved offsets. */
export function relocateAnnotationSpan(
  block: string,
  span: { range: number[]; text?: string },
  quote: string,
  index: number,
  count: number,
): RelocatedRange {
  const range: [number, number] = [span.range[0]!, span.range[1]!];
  if (span.text !== undefined || count === 1) {
    return relocateSegmentRange(block, range, span.text ?? quote);
  }
  const slice = collapseWS(block.slice(...range));
  const whole = collapseWS(quote);
  const matches = index === 0 ? whole.startsWith(slice)
    : index === count - 1 ? whole.endsWith(slice) : whole.includes(slice);
  return { range, relocated: false, stale: !slice || !matches || range[0] < 0 || range[1] > block.length };
}

function fuzzyLocate(haystack: string, needle: string, hintStart: number): [number, number] | null {
  const cleanNeedle = needle.replace(/\s+/g, "");
  if (cleanNeedle.length < 2) return null;

  // Map each non-whitespace character in haystack back to its raw index.
  const chars: string[] = [];
  const rawIdx: number[] = [];
  for (let i = 0; i < haystack.length; i++) {
    const ch = haystack[i]!;
    if (!/\s/.test(ch)) {
      chars.push(ch);
      rawIdx.push(i);
    }
  }
  if (chars.length < 2) return null;
  const compact = chars.join("");

  // Exact match ignoring whitespace.
  const compactHits: number[] = [];
  let pos = compact.indexOf(cleanNeedle);
  while (pos >= 0) {
    compactHits.push(pos);
    pos = compact.indexOf(cleanNeedle, pos + 1);
  }
  if (compactHits.length > 0) {
    compactHits.sort((a, b) => Math.abs(rawIdx[a]! - hintStart) - Math.abs(rawIdx[b]! - hintStart));
    const startC = compactHits[0]!;
    const endC = startC + cleanNeedle.length - 1;
    return [rawIdx[startC]!, rawIdx[endC]! + 1];
  }

  // Sliding n-gram Dice similarity for modified translations.
  const n = cleanNeedle.length >= 6 ? 3 : 2;
  if (cleanNeedle.length < n || compact.length < n) return null;
  const needleGrams = new Map<string, number>();
  for (let i = 0; i <= cleanNeedle.length - n; i++) {
    const g = cleanNeedle.slice(i, i + n);
    needleGrams.set(g, (needleGrams.get(g) ?? 0) + 1);
  }
  const totalNeedleGrams = cleanNeedle.length - n + 1;

  const minW = Math.max(n, Math.floor(cleanNeedle.length * 0.7));
  const maxW = Math.min(compact.length, Math.ceil(cleanNeedle.length * 1.35));
  let bestScore = 0;
  let bestSpan: [number, number] | null = null;
  let bestDist = Infinity;

  for (let start = 0; start <= compact.length - minW; start++) {
    // Quick prefix filter: only examine windows starting near a matching gram or hint.
    const counts = new Map<string, number>();
    let overlap = 0;
    for (let end = start + n; end <= Math.min(compact.length, start + maxW); end++) {
      const g = compact.slice(end - n, end);
      const target = needleGrams.get(g) ?? 0;
      const cur = counts.get(g) ?? 0;
      if (cur < target) overlap++;
      counts.set(g, cur + 1);

      const wLen = end - start;
      if (wLen < minW) continue;
      const winGrams = wLen - n + 1;
      const dice = (2 * overlap) / (totalNeedleGrams + winGrams);
      if (dice >= 0.55) {
        const dist = Math.abs(rawIdx[start]! - hintStart);
        if (dice > bestScore + 1e-6 || (Math.abs(dice - bestScore) <= 1e-6 && dist < bestDist)) {
          bestScore = dice;
          bestDist = dist;
          bestSpan = [rawIdx[start]!, rawIdx[end - 1]! + 1];
        }
      }
    }
  }
  return bestSpan;
}

// ------------------------------------------------ Markdown note blocks

export const ANNOTATION_SECTION_HEADING = "## 摘录";

export interface AnnotationNoteInput {
  id: string;
  page: number;
  text: string;
  comment?: string;
}

function normNL(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** formatAnnotationNoteBody formats the Markdown quote, backlink, and optional
 * comment inside an annotation's HTML comment boundary. */
export function formatAnnotationNoteBody(paperId: string, ann: AnnotationNoteInput): string {
  const lines = normNL(ann.text)
    .trim()
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"));
  if (lines.length === 1 && lines[0] === ">") {
    lines.pop();
  }
  const link = buildPaperLink(paperId, ann.page, ann.id);
  lines.push(`> — [第 ${ann.page} 页](${link})`);
  const quote = lines.join("\n");
  const comment = normNL(ann.comment ?? "").trim();
  return comment ? `${quote}\n\n${comment}` : quote;
}

/** formatAnnotationNoteBlock formats a full HTML-comment-delimited block for notes.md. */
export function formatAnnotationNoteBlock(paperId: string, ann: AnnotationNoteInput): string {
  return `<!-- annotation:${ann.id} -->\n${formatAnnotationNoteBody(paperId, ann)}\n<!-- /annotation:${ann.id} -->`;
}

function findAnnotationBlockSpan(text: string, annId: string): { start: number; end: number; body: string } | null {
  const idPat = escapeRegExp(annId);
  const re = new RegExp(`<!--\\s*annotation:${idPat}\\s*-->\\n([\\s\\S]*?)\\n<!--\\s*\\/annotation:${idPat}\\s*-->`);
  const m = re.exec(text);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length, body: m[1]! };
}

/** findExcerptsSection returns the line indices of `## 摘录` and the end offset
 * of that section (before the next level 1-2 heading, or EOF), ignoring headings
 * inside fenced code blocks. */
function findExcerptsSection(text: string): { headingStart: number; headingEnd: number; sectionEnd: number } | null {
  const lines = text.split("\n");
  let offset = 0;
  let inFence = false;
  let headingStart = -1;
  let headingEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1;

    if (/^```/.test(line.trimStart())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (headingStart < 0) {
      if (/^##\s+摘录\s*$/.test(line)) {
        headingStart = lineStart;
        headingEnd = lineEnd;
      }
    } else if (/^#{1,2}\s+/.test(line)) {
      return { headingStart, headingEnd, sectionEnd: lineStart };
    }
  }
  if (headingStart >= 0) {
    return { headingStart, headingEnd, sectionEnd: text.length };
  }
  return null;
}

/** upsertAnnotationInNote inserts a new annotation block under "## 摘录" (creating
 * the section at the end if missing), or updates an existing block in place when
 * its content has not been manually edited since prev. */
export function upsertAnnotationInNote(
  noteText: string,
  paperId: string,
  next: AnnotationNoteInput,
  prev?: AnnotationNoteInput,
): { text: string; status: "inserted" | "updated" | "skipped-manual" } {
  const norm = normNL(noteText);
  const existing = findAnnotationBlockSpan(norm, next.id);
  const nextBlock = formatAnnotationNoteBlock(paperId, next);

  if (existing) {
    if (prev) {
      const expectedPrev = formatAnnotationNoteBody(paperId, prev).trim();
      if (existing.body.trim() !== expectedPrev) {
        return { text: noteText, status: "skipped-manual" };
      }
    }
    const updated = norm.slice(0, existing.start) + nextBlock + norm.slice(existing.end);
    return { text: updated.endsWith("\n") ? updated : `${updated}\n`, status: "updated" };
  }

  const sec = findExcerptsSection(norm);
  if (sec) {
    const before = norm.slice(0, sec.sectionEnd).replace(/\n+$/, "");
    const after = norm.slice(sec.sectionEnd).replace(/^\n+/, "");
    const joined = after ? `${before}\n\n${nextBlock}\n\n${after}` : `${before}\n\n${nextBlock}\n`;
    return { text: joined.endsWith("\n") ? joined : `${joined}\n`, status: "inserted" };
  }

  const trimmed = norm.replace(/\n+$/, "");
  const appended = trimmed
    ? `${trimmed}\n\n${ANNOTATION_SECTION_HEADING}\n\n${nextBlock}\n`
    : `${ANNOTATION_SECTION_HEADING}\n\n${nextBlock}\n`;
  return { text: appended, status: "inserted" };
}

/** removeAnnotationFromNote removes an annotation block from notes.md when it was
 * not manually edited since prev. If the "## 摘录" section becomes empty, the
 * section heading is removed as well. */
export function removeAnnotationFromNote(
  noteText: string,
  paperId: string,
  prev: AnnotationNoteInput,
): { text: string; status: "removed" | "skipped-manual" | "not-found" } {
  const norm = normNL(noteText);
  const existing = findAnnotationBlockSpan(norm, prev.id);
  if (!existing) {
    return { text: noteText, status: "not-found" };
  }
  const expectedPrev = formatAnnotationNoteBody(paperId, prev).trim();
  if (existing.body.trim() !== expectedPrev) {
    return { text: noteText, status: "skipped-manual" };
  }

  const before = norm.slice(0, existing.start).replace(/\n+$/, "");
  const after = norm.slice(existing.end).replace(/^\n+/, "");
  let result = before && after ? `${before}\n\n${after}` : `${before}${after}`;

  // Clean up an empty "## 摘录" section if nothing remains inside it.
  const sec = findExcerptsSection(result);
  if (sec) {
    const inner = result.slice(sec.headingEnd, sec.sectionEnd).trim();
    if (!inner) {
      const hBefore = result.slice(0, sec.headingStart).replace(/\n+$/, "");
      const hAfter = result.slice(sec.sectionEnd).replace(/^\n+/, "");
      result = hBefore && hAfter ? `${hBefore}\n\n${hAfter}` : `${hBefore}${hAfter}`;
    }
  }
  result = result.trim() ? `${result.replace(/\n+$/, "")}\n` : "";
  return { text: result, status: "removed" };
}
