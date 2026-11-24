import { afterEach, describe, expect, it, vi } from "vitest";
import * as pdfjs from "pdfjs-dist";
import type { Block } from "./mygo";
import {
  RedrawQueue,
  STRIP_OPS,
  attachGlyphStripper,
  buildStripPlan,
  filterGlyphs,
  filterUnderlinePath,
  installGlyphStripper,
  linkInBoxes,
  zoneForPoint,
  type PdfGlyph,
  type TextDrawState,
} from "./stripcanvas";

const blk = (id: number, x: number, y: number, w: number, h: number, page = 1): Block => ({
  id,
  page,
  x,
  y,
  w,
  h,
  size: 10,
  lines: 1,
  kind: "text",
  text: "",
});

const baseState = (over: Partial<TextDrawState> = {}): TextDrawState => ({
  fontSize: 10,
  fontDirection: 1,
  fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
  textMatrix: null,
  x: 0,
  y: 0,
  textRise: 0,
  textHScale: 1,
  charSpacing: 0,
  wordSpacing: 0,
  textRenderingMode: 0,
  vertical: false,
  isType3: false,
  isInvalidFont: false,
  missingFile: false,
  contentVisible: true,
  ...over,
});

const glyph = (ch: string, width = 500, extra: Partial<PdfGlyph> = {}): PdfGlyph => ({
  width,
  isSpace: ch === " ",
  isInFont: true,
  unicode: ch,
  ...extra,
});

describe("STRIP_OPS", () => {
  it("matches pdfjs-dist OPS numeric values", () => {
    for (const [name, value] of Object.entries(STRIP_OPS)) {
      expect(value, name).toBe(pdfjs.OPS[name as keyof typeof pdfjs.OPS]);
    }
  });
});

describe("buildStripPlan and zoneForPoint", () => {
  it("splits translated and untranslated blocks and computes a stable sorted key", () => {
    const blocks = [blk(5, 10, 100, 80, 20), blk(2, 10, 50, 80, 20), blk(7, 10, 150, 80, 20)];
    const plan = buildStripPlan(blocks, (id) => id === 5 || id === 2);
    expect(plan.zones.map((z) => z.id)).toEqual([5, 2]);
    expect(plan.others).toEqual([{ x: 10, y: 150, w: 80, h: 20 }]);
    expect(plan.key).toBe("2,5");
  });

  it("matches exact boxes, applies slack at edges, and protects untranslated neighbours", () => {
    const plan = buildStripPlan(
      [blk(0, 100, 100, 200, 40), blk(1, 100, 140.2, 200, 40)],
      (id) => id === 0,
    );
    // Inside translated block 0
    expect(zoneForPoint(150, 120, plan.zones, plan.others)).toBe(0);
    // Within slack just above block 0
    expect(zoneForPoint(150, 99.6, plan.zones, plan.others)).toBe(0);
    // Beyond slack
    expect(zoneForPoint(150, 99.0, plan.zones, plan.others)).toBe(-1);
    // Inside untranslated block 1 even though within 0.5pt slack of block 0
    expect(zoneForPoint(150, 140.4, plan.zones, plan.others)).toBe(-1);
  });

  it("picks the smallest zone when translated blocks overlap", () => {
    const plan = buildStripPlan([blk(0, 0, 0, 200, 200), blk(1, 50, 50, 40, 20)], () => true);
    expect(zoneForPoint(60, 60, plan.zones, plan.others)).toBe(1);
    expect(zoneForPoint(10, 10, plan.zones, plan.others)).toBe(0);
  });
});

describe("linkInBoxes", () => {
  it("detects links centred inside stripped boxes and leaves outside links alone", () => {
    const boxes = [{ x: 100, y: 200, w: 300, h: 50 }];
    expect(linkInBoxes({ x: 150, y: 210, w: 20, h: 10 }, boxes)).toBe(true);
    expect(linkInBoxes({ x: 150, y: 260, w: 20, h: 10 }, boxes)).toBe(false);
  });
});

describe("filterGlyphs", () => {
  // Standard PDF page (612x792): vpTransform flips Y -> [1, 0, 0, -1, 0, 792]
  const vp = [1, 0, 0, -1, 0, 792];

  it("replaces glyphs inside a translated zone with coalesced spacing advances and keeps neighbours in place", () => {
    // Baseline at PDF y=692 -> page y=100; ascender centre (MID=0.3 * 10 = 3) -> page y=97.
    // Three glyphs at x=100..105, 105..110, 110..115 (width=500 -> 5pt each).
    // Zone covers x=100..110 (first two glyphs); third glyph at x=112.5 stays.
    const plan = buildStripPlan([blk(0, 100, 90, 10, 15)], () => true);
    const found = [0];
    const glyphs = [glyph("A", 500), glyph("B", 500), glyph("C", 500)];
    const res = filterGlyphs(glyphs, baseState({ textMatrix: [1, 0, 0, 1, 100, 692] }), vp, plan.zones, plan.others, found);
    expect(res.changed).toBe(true);
    expect(found).toEqual([2]);
    // Two glyphs of 5pt each (500/1000 * 10pt) -> spacingDir=-1 -> -500 each, coalesced to -1000
    expect(res.glyphs).toEqual([-1000, glyphs[2]]);
  });

  it("returns NO_CHANGE with zero allocation when no glyph falls in a zone", () => {
    const plan = buildStripPlan([blk(0, 300, 300, 100, 20)], () => true);
    const found = [0];
    const glyphs = [glyph("A"), glyph("B")];
    const res = filterGlyphs(glyphs, baseState({ textMatrix: [1, 0, 0, 1, 100, 692] }), vp, plan.zones, plan.others, found);
    expect(res.changed).toBe(false);
    expect(res.glyphs).toBeNull();
    expect(found).toEqual([0]);
  });

  it("accounts for kerning numbers, charSpacing and wordSpacing in both position and replacement advance", () => {
    // Glyph 0: width=500 (5pt) + charSpacing=1 -> advance=6pt; centre at x=102.5
    // Space: width=250 (2.5pt) + wordSpacing=2 + charSpacing=1 -> advance=5.5pt
    // Kerning number -200 -> advances x by (-1)*(-200)*10/1000 = +2pt -> next glyph starts at x=113.5
    const plan = buildStripPlan([blk(0, 100, 90, 12, 15)], () => true);
    const found = [0];
    const glyphs: (PdfGlyph | number)[] = [glyph("A", 500), glyph(" ", 250), -200, glyph("D", 500)];
    const res = filterGlyphs(
      glyphs,
      baseState({ textMatrix: [1, 0, 0, 1, 100, 692], charSpacing: 1, wordSpacing: 2 }),
      vp,
      plan.zones,
      plan.others,
      found,
    );
    expect(res.changed).toBe(true);
    // Space does not count as a visible glyph, only 'A' does.
    expect(found).toEqual([1]);
    // A: -600, space: -550, kerning: -200 -> coalesced to -1350; D stays at x=113.5 (outside 112+0.5)
    expect(res.glyphs).toEqual([-1350, glyphs[3]]);
  });

  it("never strips or counts invisible OCR text (3 Tr) so scanned pages fall back to backdrop cover", () => {
    const plan = buildStripPlan([blk(0, 100, 90, 50, 20)], () => true);
    const found = [0];
    const res = filterGlyphs(
      [glyph("S"), glyph("c"), glyph("a"), glyph("n")],
      baseState({ textMatrix: [1, 0, 0, 1, 100, 692], textRenderingMode: 3 }),
      vp,
      plan.zones,
      plan.others,
      found,
    );
    expect(res.changed).toBe(false);
    expect(found).toEqual([0]);
  });

  it("strips Type3 glyphs with charProcs and skips counting Type3 glyphs lacking charProcs", () => {
    const plan = buildStripPlan([blk(0, 100, 90, 50, 20)], () => true);
    const found = [0];
    const glyphs = [
      glyph("x", 500, { operatorListId: "op1" }),
      glyph("y", 500, { operatorListId: "missing" }),
    ];
    const res = filterGlyphs(
      glyphs,
      baseState({
        textMatrix: [1, 0, 0, 1, 100, 692],
        isType3: true,
        hasCharProc: (id) => id === "op1",
      }),
      vp,
      plan.zones,
      plan.others,
      found,
    );
    expect(res.changed).toBe(true);
    expect(found).toEqual([1]);
    expect(res.glyphs).toEqual([-1000]);
  });

  it("handles invalid PDF.js fonts only when the full run is inside translated blocks", () => {
    const plan = buildStripPlan([blk(0, 100, 90, 20, 20)], () => true);
    const found = [0];
    const allIn = filterGlyphs(
      [glyph("A", 500), glyph("B", 500)],
      baseState({ textMatrix: [1, 0, 0, 1, 100, 692], isInvalidFont: true }),
      vp,
      plan.zones,
      plan.others,
      found,
    );
    expect(allIn).toEqual({ glyphs: [], changed: true, allStripped: true, totalWidth: 1000 });
    expect(found).toEqual([2]);

    const found2 = [0];
    const partial = filterGlyphs(
      [glyph("A", 500), glyph("B", 500), glyph("C", 500), glyph("D", 500), glyph("E", 500)],
      baseState({ textMatrix: [1, 0, 0, 1, 100, 692], isInvalidFont: true }),
      vp,
      plan.zones,
      plan.others,
      found2,
    );
    expect(partial.changed).toBe(false);
    expect(found2).toEqual([0]);
  });
});

describe("installGlyphStripper and attachGlyphStripper", () => {
  it("tracks save/restore/transform CTM and skips stripping inside annotations", async () => {
    const calls: (PdfGlyph | number)[][] = [];
    const gfx: {
      current: {
        font: { vertical: boolean; isType3Font: boolean; isInvalidPDFjsFont: boolean; missingFile: boolean };
        fontSize: number;
        fontDirection: number;
        fontMatrix: number[];
        textMatrix: number[] | null;
        x: number;
        y: number;
        textRise: number;
        textHScale: number;
        charSpacing: number;
        wordSpacing: number;
        textRenderingMode: number;
      };
      stateStack: unknown[];
      contentVisible: boolean;
      save(opIdx?: number): void;
      restore(opIdx?: number): void;
      transform(opIdx: number, a: number, b: number, c: number, d: number, e: number, f: number): void;
      showText(opIdx: number, g: (PdfGlyph | number)[]): void;
      beginAnnotation(opIdx?: number): void;
      endAnnotation(opIdx?: number): void;
      [op: number]: ((...args: unknown[]) => unknown) | undefined;
    } = {
      current: {
        font: { vertical: false, isType3Font: false, isInvalidPDFjsFont: false, missingFile: false },
        fontSize: 10,
        fontDirection: 1,
        fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        textMatrix: [1, 0, 0, 1, 0, 0],
        x: 0,
        y: 0,
        textRise: 0,
        textHScale: 1,
        charSpacing: 0,
        wordSpacing: 0,
        textRenderingMode: 0,
      },
      stateStack: [],
      contentVisible: true,
      save() {
        this.stateStack.push({});
      },
      restore() {
        this.stateStack.pop();
      },
      transform(_opIdx: number, _a: number, _b: number, _c: number, _d: number, _e: number, _f: number) {},
      showText(_opIdx: number, g: (PdfGlyph | number)[]) {
        calls.push(g);
      },
      beginAnnotation() {},
      endAnnotation() {},
    };

    const plan = buildStripPlan([blk(10, 100, 90, 40, 20)], () => true);
    const found = installGlyphStripper(gfx, [1, 0, 0, -1, 0, 792], plan);

    // Transform into block (100, 692 -> page 100, 100)
    gfx.save();
    gfx.transform(1, 1, 0, 0, 1, 100, 692);
    gfx[STRIP_OPS.showText]!(2, [glyph("H"), glyph("i")]);
    // Inside annotation at the same coordinates -> must NOT be stripped
    gfx.beginAnnotation();
    gfx[STRIP_OPS.showText]!(3, [glyph("!")]);
    gfx.endAnnotation();
    gfx.restore();
    // After restore, origin is back at (0, 792) -> outside block
    gfx[STRIP_OPS.showText]!(4, [glyph("X")]);

    expect(found).toEqual([2]);
    expect(calls[0]).toEqual([-1000]);
    expect(calls[1]).toHaveLength(1);
    expect((calls[1]![0] as PdfGlyph).unicode).toBe("!");
    expect((calls[2]![0] as PdfGlyph).unicode).toBe("X");
  });

  it("reports stripped block IDs when the renderTask resolves", async () => {
    const plan = buildStripPlan([blk(3, 100, 90, 40, 20), blk(4, 300, 300, 40, 20)], () => true);
    let resolveRender!: () => void;
    const gfx = {
      current: {
        font: { vertical: false },
        fontSize: 10,
        fontDirection: 1,
        fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        textMatrix: [1, 0, 0, 1, 100, 692],
        x: 0,
        y: 0,
        textRise: 0,
        textHScale: 1,
        charSpacing: 0,
        wordSpacing: 0,
        textRenderingMode: 0,
      },
      stateStack: [],
      contentVisible: true,
      save() {},
      restore() {},
      transform() {},
      showText() {},
    };
    const internal = {
      gfx: null as typeof gfx | null,
      async initializeGraphics() {
        this.gfx = gfx;
      },
    };
    const renderTask = {
      _internalRenderTask: internal,
      promise: new Promise<void>((r) => (resolveRender = r)),
    };
    const reported: number[][] = [];
    const hook = attachGlyphStripper(renderTask, [1, 0, 0, -1, 0, 792], plan, (ids) => reported.push([...ids]));
    expect(hook.ok).toBe(true);
    await internal.initializeGraphics();
    (gfx as unknown as Record<number, (i: number, g: PdfGlyph[]) => void>)[STRIP_OPS.showText]!(0, [glyph("A")]);
    resolveRender();
    await renderTask.promise;
    expect(reported).toEqual([[3]]);
    expect([...hook.stripped()]).toEqual([3]);
  });

  it("collects underlines only for translated blocks in buildStripPlan", () => {
    const uA = { x: 108, y: 528.27, w: 113.76, h: 0.4 };
    const uB = { x: 108, y: 588.29, w: 125.94, h: 0.4 };
    const plan = buildStripPlan(
      [
        { ...blk(10, 107, 517, 397, 54), underlines: [uA] },
        { ...blk(11, 107, 577, 397, 54), underlines: [uB] },
      ],
      (id) => id === 10,
    );
    expect(plan.underlines).toEqual([uA]);
  });

  it("filterUnderlinePath drops matching underlines, keeps other rules, and splits mixed paths", () => {
    const vp = [1, 0, 0, -1, 0, 792];
    const M = 0, L = 1, C = 2, Z = 4;
    const rectOps = (x: number, y: number, w: number, h: number) => [M, x, y, L, x + w, y, L, x + w, y + h, L, x, y + h, Z];
    const underline = { x: 108, y: 528.27, w: 113.76, h: 0.4 };
    // Stroked line at PDF y=263.534 with lineWidth=0.398 -> page y=528.267..528.665
    const strokeBuf = new Float32Array([M, 108, 263.534, L, 221.762, 263.534]);
    expect(filterUnderlinePath(strokeBuf, STRIP_OPS.stroke, vp, 0.398, null, [underline])).toEqual({ kind: "drop" });
    // Footnote rule at PDF y=82.651 -> kept
    const footBuf = new Float32Array([M, 108, 82.651, L, 251.462, 82.651]);
    expect(filterUnderlinePath(footBuf, STRIP_OPS.stroke, vp, 0.398, null, [underline])).toEqual({ kind: "keep" });
    // Shaded box covering the area -> kept
    const boxBuf = new Float32Array(rectOps(100, 220, 400, 60));
    expect(filterUnderlinePath(boxBuf, STRIP_OPS.fill, vp, 1, null, [underline])).toEqual({ kind: "keep" });
    // Curved path -> kept
    const curveBuf = new Float32Array([M, 108, 263.5, C, 140, 263.5, 180, 263.5, 221.76, 263.5]);
    expect(filterUnderlinePath(curveBuf, STRIP_OPS.stroke, vp, 0.4, null, [underline])).toEqual({ kind: "keep" });
    // Rotated CTM -> kept
    expect(filterUnderlinePath(strokeBuf, STRIP_OPS.stroke, [0, 1, 1, 0, 0, 0], 0.4, null, [underline])).toEqual({ kind: "keep" });
    // Mixed path: underline + table rule -> only table rule remains
    const tableRule = rectOps(108, 400, 300, 0.6);
    const mixed = new Float32Array([...rectOps(108, 263.33, 113.76, 0.4), ...tableRule]);
    const partial = filterUnderlinePath(mixed, STRIP_OPS.fill, vp, 1, null, [underline]);
    expect(partial.kind).toBe("partial");
    if (partial.kind === "partial") {
      expect(Array.from(partial.data)).toEqual(Array.from(new Float32Array(tableRule)));
      expect(Array.from(partial.minMax)).toEqual(Array.from(new Float32Array([108, 400, 408, 400.6])));
    }
  });

  it("installGlyphStripper skips translated underline paths, preserves clips, shared _pathCache, annotations and other rules", () => {
    const M = 0, L = 1, Z = 4;
    const rectOps = (x: number, y: number, w: number, h: number) => [M, x, y, L, x + w, y, L, x + w, y + h, L, x, y + h, Z];
    const drawn: { opIdx: number; op: number; data: number[] | null; cacheShared: boolean }[] = [];
    const sharedCache = new Map<number, unknown>([[5, "orig-cached-path"]]);
    const gfx: {
      current: {
        font: { vertical: boolean };
        fontSize: number;
        fontDirection: number;
        fontMatrix: number[];
        textMatrix: number[] | null;
        x: number;
        y: number;
        textRise: number;
        textHScale: number;
        charSpacing: number;
        wordSpacing: number;
        textRenderingMode: number;
        lineWidth: number;
      };
      stateStack: unknown[];
      contentVisible: boolean;
      pendingClip: number | null;
      _pathCache: Map<number, unknown>;
      save(opIdx?: number): void;
      restore(opIdx?: number): void;
      transform(opIdx: number, a: number, b: number, c: number, d: number, e: number, f: number): void;
      showText(opIdx: number, g: (PdfGlyph | number)[]): void;
      clip(opIdx: number): void;
      eoClip(opIdx: number): void;
      paintFormXObjectBegin(opIdx: number, m: ArrayLike<number> | null, b: ArrayLike<number> | null): void;
      constructPath(opIdx: number, op: number, data: ArrayLike<number>[] | null, minMax: ArrayLike<number> | null): void;
      beginAnnotation(opIdx?: number): void;
      endAnnotation(opIdx?: number): void;
      [op: number]: ((...args: unknown[]) => unknown) | undefined;
    } = {
      current: {
        font: { vertical: false },
        fontSize: 10,
        fontDirection: 1,
        fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        textMatrix: [1, 0, 0, 1, 0, 0],
        x: 0,
        y: 0,
        textRise: 0,
        textHScale: 1,
        charSpacing: 0,
        wordSpacing: 0,
        textRenderingMode: 0,
        lineWidth: 0.398,
      },
      stateStack: [],
      contentVisible: true,
      pendingClip: null,
      _pathCache: sharedCache,
      save() {
        this.stateStack.push({});
      },
      restore() {
        this.stateStack.pop();
      },
      transform() {},
      showText() {},
      clip() {
        this.pendingClip = 1;
      },
      eoClip() {
        this.pendingClip = 2;
      },
      paintFormXObjectBegin(opIdx, matrix) {
        this.save(opIdx);
        if (matrix) this.transform(opIdx, matrix[0]!, matrix[1]!, matrix[2]!, matrix[3]!, matrix[4]!, matrix[5]!);
      },
      constructPath(opIdx, op, data) {
        drawn.push({ opIdx, op, data: data?.[0] ? Array.from(data[0]) : null, cacheShared: this._pathCache === sharedCache });
        this.pendingClip = null;
      },
      beginAnnotation() {},
      endAnnotation() {},
    };

    const u = { x: 108, y: 528.27, w: 113.76, h: 0.4 };
    const uClipped = { x: 108, y: 550, w: 50, h: 0.4 };
    const plan = buildStripPlan([{ ...blk(10, 107, 517, 397, 54), underlines: [u, uClipped] }], () => true);
    installGlyphStripper(gfx, [1, 0, 0, -1, 0, 792], plan);

    // 1. Stroked underline drawn under cm (like H2O): replaced with endPath
    gfx.save();
    gfx.transform(1, 1, 0, 0, 1, 108, 263.534);
    gfx[STRIP_OPS.constructPath]!(2, STRIP_OPS.stroke, [new Float32Array([M, 0, 0, L, 113.762, 0])], new Float32Array([0, 0, 113.762, 0]));
    // 2. Inside annotation at same coords: stays stroke
    gfx.beginAnnotation();
    gfx[STRIP_OPS.constructPath]!(3, STRIP_OPS.stroke, [new Float32Array([M, 0, 0, L, 113.762, 0])], new Float32Array([0, 0, 113.762, 0]));
    gfx.endAnnotation();
    gfx.restore();

    // 3. Footnote rule at PDF y=82.651: stays stroke
    gfx.save();
    gfx.transform(4, 1, 0, 0, 1, 108, 82.651);
    gfx[STRIP_OPS.constructPath]!(4, STRIP_OPS.stroke, [new Float32Array([M, 0, 0, L, 143.462, 0])], new Float32Array([0, 0, 143.462, 0]));
    gfx.restore();

    // 4. Mixed path (underline + table rule) with pending clip: applies clip via endPath, then draws only table rule without polluting sharedCache
    gfx.save();
    const tableRule = rectOps(108, 400, 300, 0.6);
    const mixed = new Float32Array([...rectOps(108, 263.33, 113.76, 0.4), ...tableRule]);
    gfx[STRIP_OPS.clip]!(5);
    gfx[STRIP_OPS.constructPath]!(5, STRIP_OPS.fill, [mixed], new Float32Array([108, 263.33, 408, 400.6]));
    gfx.restore();

    // 5. Underline clipped by Form XObject BBox to width 50: dropped
    gfx[STRIP_OPS.paintFormXObjectBegin]!(6, [1, 0, 0, 1, 108, 241.6], [0, -10, 50, 20]);
    gfx[STRIP_OPS.constructPath]!(7, STRIP_OPS.fill, [new Float32Array(rectOps(0, 0, 100, 0.4))], new Float32Array([0, 0, 100, 0.4]));
    gfx.restore();

    expect(drawn.map((d) => [d.opIdx, d.op, d.cacheShared])).toEqual([
      [2, STRIP_OPS.endPath, true],
      [3, STRIP_OPS.stroke, true],
      [4, STRIP_OPS.stroke, true],
      [5, STRIP_OPS.endPath, true],
      [5, STRIP_OPS.fill, false],
      [7, STRIP_OPS.endPath, true],
    ]);
    expect(drawn[4]!.data).toEqual(Array.from(new Float32Array(tableRule)));
    // Shared _pathCache was untouched and restored.
    expect(gfx._pathCache).toBe(sharedCache);
    expect(sharedCache.get(5)).toBe("orig-cached-path");
  });
});

describe("RedrawQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces rapid streaming marks for the same page into one redraw after debounceMs", () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const q = new RedrawQueue((pages) => batches.push(pages), { debounceMs: 180, maxWaitMs: 600 });

    q.mark([1]);
    vi.advanceTimersByTime(100);
    q.mark([1]);
    vi.advanceTimersByTime(100);
    q.mark([1, 2]);
    expect(batches).toEqual([]);

    vi.advanceTimersByTime(180);
    expect(batches).toEqual([[1, 2]]);
  });

  it("caps continuous streaming delay at maxWaitMs so pages do not starve", () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const q = new RedrawQueue((pages) => batches.push(pages), { debounceMs: 180, maxWaitMs: 500 });

    for (let i = 0; i < 6; i++) {
      q.mark([1]);
      vi.advanceTimersByTime(100);
    }
    expect(batches).toEqual([[1]]);
    vi.advanceTimersByTime(200);
    expect(batches).toEqual([[1], [1]]);
  });

  it("holds marks arriving while a page is in flight and schedules one follow-up redraw on end", () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const q = new RedrawQueue((pages) => batches.push(pages), { debounceMs: 100, maxWaitMs: 300 });

    q.begin(1);
    q.mark([1]);
    q.mark([1]);
    vi.advanceTimersByTime(500);
    expect(batches).toEqual([]);

    q.end(1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(batches).toEqual([[1]]);
  });

  it("flushNow bypasses debounce immediately for mode switches", () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const q = new RedrawQueue((pages) => batches.push(pages), { debounceMs: 200, maxWaitMs: 600 });

    q.mark([2]);
    q.flushNow([1]);
    expect(batches).toEqual([[1, 2]]);
    vi.advanceTimersByTime(500);
    expect(batches).toEqual([[1, 2]]);
  });

  it("flushNow does not wait for a redraw in flight, and a superseded redraw ending leaves the new one tracked", () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const q = new RedrawQueue((pages) => batches.push(pages), { debounceMs: 100, maxWaitMs: 300 });

    q.begin(1);
    q.flushNow([1]);
    expect(batches).toEqual([[1]]);

    // The replacement begins before the superseded redraw reports its end.
    q.begin(1);
    q.end(1);
    q.mark([1]);
    vi.advanceTimersByTime(500);
    expect(batches).toEqual([[1]]);

    q.end(1);
    vi.advanceTimersByTime(100);
    expect(batches).toEqual([[1], [1]]);
  });
});
