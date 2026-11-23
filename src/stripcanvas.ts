// Edit-style glyph stripping for reader canvases (#138): skips drawing the
// original glyphs that lie inside translated blocks while pdf.js draws a page
// (or its high-zoom detail canvas), leaving backgrounds, borders, graphics,
// formulas and untranslated paragraphs untouched.
//
// In pdfjs-dist 6.x, PDFPageProxy.render ignores a passed canvasContext when
// canvas is present (which defaults to canvasContext.canvas), and
// CanvasGraphics also swaps this.ctx to offscreen canvases with shifted
// transforms for transparency and groups — and draws outlined/pattern/Type3
// glyphs via fill(path) or drawImage, indistinguishable from non-text art.
// Filtering at the CanvasGraphics.showText level on each RenderTask (never
// mutating the shared operatorList, which split views share) handles normal,
// outlined, pattern-filled and Type3 fonts per glyph, keeps exact text advance
// for neighbours on the same line, and reports per-block stripped counts so
// unreadable/scanned blocks fall back cleanly to sampled-colour covers.
import { mul } from "./layout";
import type { Rect } from "./links";
import type { Block } from "./mygo";

/** pdf.js OPS numeric IDs that CanvasGraphics dispatches by index. */
export const STRIP_OPS = {
  save: 10,
  restore: 11,
  transform: 12,
  showText: 44,
  beginAnnotation: 80,
  endAnnotation: 81,
} as const;

/** Slack, in top-left page units, around a translated block's box for a
 * glyph's centre, matching strip.ts. */
const SLACK = 0.5;
/** Where a horizontal glyph's centre sits above its baseline, as a share of
 * font size, matching strip.ts. */
const MID = 0.3;

/** One translated block whose original glyphs should be stripped on a page. */
export interface StripZone {
  id: number;
  box: Rect;
}

/** What a page's render should strip: the translated blocks' boxes, the boxes
 * of untranslated blocks on the same page (protected from a neighbour's slack),
 * and a canonical key that changes iff the set of translated block IDs changes. */
export interface StripPagePlan {
  zones: readonly StripZone[];
  others: readonly Rect[];
  key: string;
}

/** buildStripPlan builds a page's strip plan from its blocks and which ones
 * currently have a translation. */
export function buildStripPlan(blocks: readonly Block[], hasTranslation: (id: number) => boolean): StripPagePlan {
  const zones: StripZone[] = [];
  const others: Rect[] = [];
  const ids: number[] = [];
  for (const b of blocks) {
    const box: Rect = { x: b.x, y: b.y, w: b.w, h: b.h };
    if (hasTranslation(b.id)) {
      zones.push({ id: b.id, box });
      ids.push(b.id);
    } else {
      others.push(box);
    }
  }
  ids.sort((a, b) => a - b);
  return { zones, others, key: ids.join(",") };
}

const inRect = (r: Rect, x: number, y: number, pad: number) =>
  x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;

/** zoneForPoint returns the index in zones whose block owns a glyph centred at
 * (x, y) in top-left page units, or -1 if the glyph stays. Exact boxes win over
 * slack so a glyph inside an adjacent untranslated block is never eaten by a
 * translated neighbour's slack; when boxes overlap, the smallest area wins. */
export function zoneForPoint(
  x: number,
  y: number,
  zones: readonly StripZone[],
  others: readonly Rect[],
  slack = SLACK,
): number {
  let best = -1;
  let bestArea = Infinity;
  for (let i = 0; i < zones.length; i++) {
    const b = zones[i]!.box;
    if (!inRect(b, x, y, 0)) continue;
    const area = b.w * b.h;
    if (area < bestArea) {
      bestArea = area;
      best = i;
    }
  }
  if (best >= 0) return best;
  for (const o of others) if (inRect(o, x, y, 0)) return -1;
  if (!(slack > 0)) return -1;
  for (let i = 0; i < zones.length; i++) {
    const b = zones[i]!.box;
    if (!inRect(b, x, y, slack)) continue;
    const area = b.w * b.h;
    if (area < bestArea) {
      bestArea = area;
      best = i;
    }
  }
  return best;
}

/** linkInBoxes tells whether a link annotation's centre lies inside any
 * stripped block's box: those links are replaced by .tr-link in the overlay,
 * so the original annotation border should not show through transparent blocks. */
export function linkInBoxes(link: Rect, boxes: readonly Rect[], slack = SLACK): boolean {
  const cx = link.x + link.w / 2;
  const cy = link.y + link.h / 2;
  return boxes.some((b) => inRect(b, cx, cy, slack));
}

/** A glyph entry in pdf.js's OPS.showText argument array. */
export interface PdfGlyph {
  width: number;
  isSpace?: boolean;
  isInFont?: boolean;
  unicode?: string;
  vmetric?: readonly number[];
  operatorListId?: string;
}

/** The CanvasGraphics text state relevant to placing and advancing glyphs in
 * showText / showType3Text. */
export interface TextDrawState {
  fontSize: number;
  fontDirection: number;
  fontMatrix: readonly number[];
  textMatrix: readonly number[] | null;
  x: number;
  y: number;
  textRise: number;
  textHScale: number;
  charSpacing: number;
  wordSpacing: number;
  textRenderingMode: number;
  vertical: boolean;
  isType3: boolean;
  isInvalidFont: boolean;
  missingFile: boolean;
  contentVisible: boolean;
  hasCharProc?: (id: string) => boolean;
}

export interface FilterGlyphsResult {
  /** Replacement glyphs array with stripped glyphs turned into exact spacing
   * numbers, or null when nothing in this showText call changed. */
  glyphs: (PdfGlyph | number)[] | null;
  changed: boolean;
  /** True when isInvalidFont had every glyph stripped so showText should only
   * advance current.x and skip drawing. */
  allStripped: boolean;
  /** Sum of glyph.width for isInvalidFont when allStripped is true. */
  totalWidth: number;
}

const apply = (m: readonly number[], x: number, y: number): [number, number] => [
  m[0]! * x + m[2]! * y + m[4]!,
  m[1]! * x + m[3]! * y + m[5]!,
];

const NO_CHANGE: FilterGlyphsResult = { glyphs: null, changed: false, allStripped: false, totalWidth: 0 };

/** pushAdvance appends a spacing number to out, coalescing with a trailing
 * number so a run of stripped glyphs collapses into a single advance. */
function pushAdvance(out: (PdfGlyph | number)[], n: number) {
  if (!Number.isFinite(n) || n === 0) return;
  const last = out[out.length - 1];
  if (typeof last === "number") out[out.length - 1] = last + n;
  else out.push(n);
}

/** isVisibleGlyph tells whether a stripped glyph actually painted visible ink
 * (so it counts as evidence that stripping worked for its block). Invisible
 * text (3 Tr, e.g. OCR over a scan) and pure whitespace never count. */
function isVisibleGlyph(g: PdfGlyph, state: TextDrawState): boolean {
  if (g.isSpace) return false;
  if (state.isType3) {
    return !!g.operatorListId && (!state.hasCharProc || state.hasCharProc(g.operatorListId));
  }
  if (!g.isInFont && !state.missingFile) return false;
  if (g.unicode !== undefined && g.unicode.trim() === "") return false;
  return true;
}

/** filterGlyphs drops the glyphs of one pdf.js showText call whose centres
 * fall in zones, replacing each dropped glyph with a spacing number of the
 * exact same advance so following glyphs on the same line stay put. Visible
 * stripped glyphs increment found[zoneIndex]. */
export function filterGlyphs(
  glyphs: readonly (PdfGlyph | number)[],
  state: TextDrawState,
  ctm: readonly number[],
  zones: readonly StripZone[],
  others: readonly Rect[],
  found: number[],
): FilterGlyphsResult {
  // Invisible text rendering mode (3 = INVISIBLE, 7 = INVISIBLE | CLIP):
  // never strip or count — scanned PDFs carry an invisible OCR text layer
  // whose glyphs must not trick fallback into thinking the scan was erased.
  if (!state.contentVisible || state.fontSize === 0 || (state.textRenderingMode & 3) === 3 || !zones.length || !glyphs.length) {
    return NO_CHANGE;
  }
  const fontSize = state.fontSize;
  const fontDirection = state.fontDirection || 1;
  const textHScale = state.textHScale * fontDirection;
  const spacingDir = state.vertical ? 1 : -1;
  const widthAdvanceScale = fontSize * (state.fontMatrix[0] ?? 0.001);
  let m: number[] = state.textMatrix ? mul(ctm as number[], state.textMatrix as number[]) : (ctm as number[]);
  if (state.x !== 0 || state.y + state.textRise !== 0) {
    m = mul(m, [1, 0, 0, 1, state.x, state.y + state.textRise]);
  }

  // Invalid PDF.js fonts concatenate glyph.unicode into one fillText call and
  // do not accept numeric spacing entries; strip only when the whole run falls
  // inside translated blocks, else leave for fallback cover.
  if (state.isInvalidFont) {
    let x = 0;
    let totalWidth = 0;
    const hits: number[] = [];
    for (const item of glyphs) {
      if (typeof item === "number") continue;
      const w = item.width * widthAdvanceScale;
      const [px, py] = apply(m, (x + w / 2) * textHScale, fontDirection * MID * fontSize);
      const z = zoneForPoint(px, py, zones, others);
      if (z < 0) return NO_CHANGE;
      if (isVisibleGlyph(item, state)) hits.push(z);
      x += w + ((item.isSpace ? state.wordSpacing : 0) + state.charSpacing) * fontDirection;
      totalWidth += item.width;
    }
    for (const z of hits) found[z]!++;
    return { glyphs: [], changed: true, allStripped: true, totalWidth };
  }

  let x = 0;
  let out: (PdfGlyph | number)[] | null = null;
  for (let i = 0; i < glyphs.length; i++) {
    const item = glyphs[i]!;
    if (typeof item === "number") {
      x += (spacingDir * item * fontSize) / 1000;
      if (out) pushAdvance(out, item);
      continue;
    }
    const width = state.vertical && item.vmetric ? -item.vmetric[0]! : item.width;
    const spacing = (item.isSpace ? state.wordSpacing : 0) + state.charSpacing;
    const charWidth = state.vertical
      ? width * widthAdvanceScale - spacing * fontDirection
      : width * widthAdvanceScale + spacing * fontDirection;
    const lx = state.vertical ? 0 : (x + (item.width * widthAdvanceScale) / 2) * textHScale;
    const ly = state.vertical ? -(x + (width * widthAdvanceScale) / 2) * fontDirection : fontDirection * MID * fontSize;
    const [px, py] = apply(m, lx, ly);
    const z = zoneForPoint(px, py, zones, others);
    if (z >= 0) {
      if (!out) {
        out = [];
        for (let k = 0; k < i; k++) {
          const prev = glyphs[k]!;
          if (typeof prev === "number") pushAdvance(out, prev);
          else out.push(prev);
        }
      }
      pushAdvance(out, (charWidth * 1000) / (spacingDir * fontSize));
      if (isVisibleGlyph(item, state)) found[z]!++;
    } else if (out) {
      out.push(item);
    }
    x += charWidth;
  }
  if (!out) return NO_CHANGE;
  return { glyphs: out, changed: true, allStripped: false, totalWidth: 0 };
}

// ------------------------------------------------ pdf.js CanvasGraphics hook

interface GfxFont {
  vertical?: boolean;
  isType3Font?: boolean;
  isInvalidPDFjsFont?: boolean;
  missingFile?: boolean;
  charProcOperatorList?: Map<string, unknown>;
}

interface GfxState {
  font?: GfxFont | null;
  fontSize: number;
  fontDirection: number;
  fontMatrix?: number[];
  textMatrix: number[] | null;
  x: number;
  y: number;
  textRise: number;
  textHScale: number;
  charSpacing: number;
  wordSpacing: number;
  textRenderingMode: number;
}

interface CanvasGraphicsLike {
  current: GfxState;
  stateStack: unknown[];
  contentVisible: boolean;
  save(opIdx?: number): void;
  restore(opIdx?: number): void;
  transform(opIdx: number, a: number, b: number, c: number, d: number, e: number, f: number): void;
  showText(opIdx: number, glyphs: (PdfGlyph | number)[]): void;
  beginAnnotation?(opIdx: number, ...args: unknown[]): void;
  endAnnotation?(opIdx: number, ...args: unknown[]): void;
  [op: number]: ((...args: unknown[]) => unknown) | undefined;
}

interface InternalRenderTaskLike {
  gfx?: CanvasGraphicsLike | null;
  initializeGraphics?: (...args: unknown[]) => Promise<unknown>;
}

interface RenderTaskLike {
  _internalRenderTask?: InternalRenderTaskLike;
  promise?: Promise<unknown>;
}

/** installGlyphStripper wraps one CanvasGraphics instance so its showText calls
 * skip glyphs inside plan.zones, returning the live per-zone found counts. */
export function installGlyphStripper(
  gfx: CanvasGraphicsLike,
  vpTransform: readonly number[],
  plan: StripPagePlan,
): number[] {
  const found = new Array<number>(plan.zones.length).fill(0);
  if (!plan.zones.length) return found;

  let ctm: number[] = Array.from(vpTransform);
  const stack: number[][] = [];
  let inAnnotation = 0;

  const origSave = gfx.save;
  const origRestore = gfx.restore;
  const origTransform = gfx.transform;
  const origShowText = gfx.showText;
  const origBeginAnnot = gfx.beginAnnotation;
  const origEndAnnot = gfx.endAnnotation;

  const save = function (this: CanvasGraphicsLike, opIdx?: number) {
    stack.push(ctm);
    return origSave.call(this, opIdx);
  };
  const restore = function (this: CanvasGraphicsLike, opIdx?: number) {
    // Mirror CanvasGraphics.restore's empty-stack guard so our CTM stack never
    // drifts out of sync on malformed PDFs with extra Q operators.
    if (this.stateStack.length > 0 && stack.length > 0) ctm = stack.pop()!;
    return origRestore.call(this, opIdx);
  };
  const transform = function (this: CanvasGraphicsLike, opIdx: number, a: number, b: number, c: number, d: number, e: number, f: number) {
    ctm = mul(ctm, [a, b, c, d, e, f]);
    return origTransform.call(this, opIdx, a, b, c, d, e, f);
  };
  const showText = function (this: CanvasGraphicsLike, opIdx: number, glyphs: (PdfGlyph | number)[]) {
    const cur = this.current;
    const font = cur?.font;
    if (inAnnotation > 0 || !font || !Array.isArray(glyphs)) {
      return origShowText.call(this, opIdx, glyphs);
    }
    const state: TextDrawState = {
      fontSize: cur.fontSize,
      fontDirection: cur.fontDirection,
      fontMatrix: cur.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0],
      textMatrix: cur.textMatrix,
      x: cur.x,
      y: cur.y,
      textRise: cur.textRise,
      textHScale: cur.textHScale,
      charSpacing: cur.charSpacing,
      wordSpacing: cur.wordSpacing,
      textRenderingMode: cur.textRenderingMode,
      vertical: !!font.vertical,
      isType3: !!font.isType3Font,
      isInvalidFont: !!font.isInvalidPDFjsFont,
      missingFile: !!font.missingFile,
      contentVisible: this.contentVisible,
      hasCharProc: font.charProcOperatorList ? (id) => font.charProcOperatorList!.has(id) : undefined,
    };
    const res = filterGlyphs(glyphs, state, ctm, plan.zones, plan.others, found);
    if (!res.changed) return origShowText.call(this, opIdx, glyphs);
    if (res.allStripped) {
      const widthAdvanceScale = state.fontSize * (state.fontMatrix[0] ?? 0.001);
      cur.x += res.totalWidth * widthAdvanceScale * (state.textHScale * (state.fontDirection || 1));
      return;
    }
    return origShowText.call(this, opIdx, res.glyphs!);
  };

  gfx.save = save;
  gfx[STRIP_OPS.save] = save as (...args: unknown[]) => unknown;
  gfx.restore = restore;
  gfx[STRIP_OPS.restore] = restore as (...args: unknown[]) => unknown;
  gfx.transform = transform;
  gfx[STRIP_OPS.transform] = transform as (...args: unknown[]) => unknown;
  gfx.showText = showText;
  gfx[STRIP_OPS.showText] = showText as (...args: unknown[]) => unknown;

  if (origBeginAnnot) {
    const beginAnnotation = function (this: CanvasGraphicsLike, opIdx: number, ...args: unknown[]) {
      inAnnotation++;
      return origBeginAnnot.call(this, opIdx, ...args);
    };
    gfx.beginAnnotation = beginAnnotation;
    gfx[STRIP_OPS.beginAnnotation] = beginAnnotation as (...args: unknown[]) => unknown;
  }
  if (origEndAnnot) {
    const endAnnotation = function (this: CanvasGraphicsLike, opIdx: number, ...args: unknown[]) {
      try {
        return origEndAnnot.call(this, opIdx, ...args);
      } finally {
        if (inAnnotation > 0) inAnnotation--;
      }
    };
    gfx.endAnnotation = endAnnotation;
    gfx[STRIP_OPS.endAnnotation] = endAnnotation as (...args: unknown[]) => unknown;
  }

  return found;
}

export interface GlyphStripHook {
  /** Whether the RenderTask could be hooked on the main thread. */
  ok: boolean;
  /** Returns the IDs of blocks in plan.zones that lost at least one visible
   * glyph during this render. Empty when not hooked or nothing was stripped. */
  stripped(): Set<number>;
}

/** attachGlyphStripper hooks a pdf.js RenderTask so its CanvasGraphics skips
 * glyphs in plan.zones. Call hook.stripped() once the render resolves (or pass
 * onDone) to read which block IDs actually lost visible glyphs. Returns ok=false
 * if the task has no hookable main-thread graphics (e.g. worker rendering), in
 * which case callers keep the sampled-colour fallback cover. */
export function attachGlyphStripper(
  renderTask: unknown,
  vpTransform: readonly number[],
  plan: StripPagePlan,
  onDone?: (strippedIds: Set<number>) => void,
): GlyphStripHook {
  const task = renderTask as RenderTaskLike | null | undefined;
  const internal = task?._internalRenderTask;
  if (!internal || typeof internal.initializeGraphics !== "function") {
    return { ok: false, stripped: () => new Set() };
  }
  let found: number[] | null = null;
  const origInit = internal.initializeGraphics;
  internal.initializeGraphics = async function (this: InternalRenderTaskLike, ...args: unknown[]) {
    const res = await origInit.apply(this, args);
    if (this.gfx) found = installGlyphStripper(this.gfx, vpTransform, plan);
    return res;
  };
  const stripped = () => {
    const ids = new Set<number>();
    if (found) {
      for (let i = 0; i < plan.zones.length; i++) {
        if (found[i]! > 0) ids.add(plan.zones[i]!.id);
      }
    }
    return ids;
  };
  if (onDone && task.promise) {
    void task.promise.then(() => onDone(stripped()), () => {});
  }
  return { ok: true, stripped };
}

// -------------------------------------------------- redraw coalescer / queue

export interface RedrawQueueOptions {
  /** Wait this long after the last mark to coalesce rapid streaming segments. */
  debounceMs?: number;
  /** Flush at least this often during continuous streaming so pages keep up. */
  maxWaitMs?: number;
  now?: () => number;
}

/** RedrawQueue coalesces and throttles page redraw requests as translations
 * stream in. A streaming mark for a page whose redraw is in flight is held
 * aside and scheduled again once that redraw ends, so a steady stream of
 * segments never cancels every redraw before it lands. A mode switch
 * (flushNow) does not wait: the canvas drawn for the old mode would show in
 * the new one until the follow-up landed, so the page is flushed at once and
 * the caller supersedes the redraw in flight. */
export class RedrawQueue {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private pending = new Set<number>();
  /** How many redraws of each page are running: a superseded redraw ends,
   * and says so, after its replacement began. */
  private inFlight = new Map<number, number>();
  private deferred = new Set<number>();
  private firstMarkedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onFlush: (pages: number[]) => void,
    opts: RedrawQueueOptions = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 180;
    this.maxWaitMs = Math.max(this.debounceMs, opts.maxWaitMs ?? 600);
    this.now = opts.now ?? (() => Date.now());
  }

  /** mark queues pages for a coalesced redraw. */
  mark(pages: Iterable<number>) {
    let added = false;
    for (const p of pages) {
      if (this.inFlight.has(p)) {
        this.deferred.add(p);
      } else {
        this.pending.add(p);
        added = true;
      }
    }
    if (!added) return;
    this.schedule();
  }

  /** flushNow flushes the given pages, and all pending ones, at once,
   * bypassing the debounce window and any redraw in flight: used for mode
   * and document switches. */
  flushNow(pages?: Iterable<number>) {
    if (pages) {
      for (const p of pages) {
        this.deferred.delete(p);
        this.pending.add(p);
      }
    }
    this.fire();
  }

  /** begin records that an async redraw of page has started. */
  begin(page: number) {
    this.pending.delete(page);
    this.inFlight.set(page, (this.inFlight.get(page) ?? 0) + 1);
  }

  /** end records that an async redraw of page finished or was cancelled. If
   * updates arrived for the page while it was drawing, and no other redraw of
   * it is still running, it is queued for a follow-up redraw. */
  end(page: number) {
    const n = (this.inFlight.get(page) ?? 0) - 1;
    if (n > 0) {
      this.inFlight.set(page, n);
      return;
    }
    this.inFlight.delete(page);
    if (this.deferred.delete(page)) {
      this.pending.add(page);
      this.schedule();
    }
  }

  /** clear drops pending/deferred redraws for the given pages, or all pages. */
  clear(pages?: Iterable<number>) {
    if (!pages) {
      this.pending.clear();
      this.deferred.clear();
      this.inFlight.clear();
      this.cancelTimer();
      return;
    }
    for (const p of pages) {
      this.pending.delete(p);
      this.deferred.delete(p);
    }
    if (!this.pending.size) this.cancelTimer();
  }

  dispose() {
    this.clear();
  }

  private schedule() {
    if (!this.pending.size) return;
    const now = this.now();
    if (this.firstMarkedAt === null) this.firstMarkedAt = now;
    const remainingMax = Math.max(0, this.maxWaitMs - (now - this.firstMarkedAt));
    const delay = Math.min(this.debounceMs, remainingMax);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), delay);
  }

  private fire() {
    this.cancelTimer();
    if (!this.pending.size) return;
    const batch = [...this.pending].sort((a, b) => a - b);
    this.pending.clear();
    this.onFlush(batch);
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.firstMarkedAt = null;
  }
}
