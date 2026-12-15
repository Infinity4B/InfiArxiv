import { describe, expect, it } from "vitest";
import {
  HIDE_DELAY_MS,
  PreviewHoverMachine,
  SHOW_DELAY_MS,
  captionFromLines,
  classifyTarget,
  computeCropBox,
  computePreviewSize,
  destKeyOf,
  detectColumns,
  extractTargetLabel,
  isInternalLink,
  placePreview,
  type PreviewBlock,
  type TimerScheduler,
} from "./linkpreview";

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  const scheduler: TimerScheduler = {
    set(fn, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clear(id) {
      tasks.delete(id);
    },
  };
  const advance = (ms: number) => {
    const end = now + ms;
    while (true) {
      let soonestId: number | null = null;
      let soonestAt = Infinity;
      for (const [id, t] of tasks) {
        if (t.at <= end && t.at < soonestAt) {
          soonestAt = t.at;
          soonestId = id;
        }
      }
      if (soonestId === null) break;
      const t = tasks.get(soonestId)!;
      tasks.delete(soonestId);
      now = t.at;
      t.fn();
    }
    now = end;
  };
  return { scheduler, advance };
}

describe("isInternalLink and destKeyOf", () => {
  it("accepts internal links with dest and rejects URLs or empty links", () => {
    expect(isInternalLink({ dest: "cite.vaswani2017" })).toBe(true);
    expect(isInternalLink({ dest: [{ num: 12, gen: 0 }, { name: "XYZ" }, 54, 700, null] })).toBe(true);
    expect(isInternalLink({ url: "https://arxiv.org" })).toBe(false);
    expect(isInternalLink({ dest: "section.1", url: "https://example.com" })).toBe(false);
    expect(isInternalLink({})).toBe(false);
    expect(isInternalLink(null)).toBe(false);
  });

  it("builds distinct keys for named and explicit destinations", () => {
    expect(destKeyOf("cite.a")).toBe("n:cite.a");
    expect(destKeyOf([0, { name: "XYZ" }, 72, 500, null])).not.toBe(destKeyOf([0, { name: "XYZ" }, 72, 400, null]));
  });
});

describe("classifyTarget and extractTargetLabel", () => {
  const link = (over: Partial<Parameters<typeof classifyTarget>[0]>) => ({
    label: "",
    text: "",
    pre: "",
    post: "",
    ...over,
  });

  it("classifies LaTeX hyperref named destinations", () => {
    expect(classifyTarget(link({ dest: "cite.vaswani2017" }))).toBe("reference");
    expect(classifyTarget(link({ dest: "figure.3" }))).toBe("figure");
    expect(classifyTarget(link({ dest: "table.2" }))).toBe("table");
    expect(classifyTarget(link({ dest: "section.4" }))).toBe("section");
    expect(classifyTarget(link({ dest: "appendix.A" }))).toBe("section");
    expect(classifyTarget(link({ dest: "equation.5" }))).toBe("equation");
    expect(classifyTarget(link({ dest: "Hfootnote.1" }))).toBe("footnote");
    expect(classifyTarget(link({ dest: "algorithm.1" }))).toBe("figure");
  });

  it("falls back to anchor context when destination is explicit", () => {
    const explicit = [{ num: 5, gen: 0 }, { name: "XYZ" }, 72, 600, null];
    expect(classifyTarget(link({ dest: explicit, pre: "see [", label: "12", post: "] for details" }))).toBe("reference");
    expect(classifyTarget(link({ dest: explicit, pre: "as shown in Fig. ", label: "3", post: "." }))).toBe("figure");
    expect(classifyTarget(link({ dest: explicit, pre: "in Table ", label: "2", post: "," }))).toBe("table");
    expect(classifyTarget(link({ dest: explicit, pre: "in Appendix ", label: "A", post: "." }))).toBe("section");
    expect(classifyTarget(link({ dest: explicit, pre: "from Eq. (", label: "5", post: ")" }))).toBe("equation");
    expect(classifyTarget(link({ dest: explicit, pre: "in Section ", label: "4.2", post: "" }))).toBe("section");
    expect(classifyTarget(link({ dest: explicit }))).toBe("other");
  });

  it("extracts target labels from anchor text or destination names", () => {
    expect(extractTargetLabel(link({ dest: "figure.3", pre: "Figure ", label: "3", post: "" }))).toBe("3");
    expect(extractTargetLabel(link({ dest: "table.caption.2" }))).toBeNull();
    expect(extractTargetLabel(link({ dest: "figure.A.1" }))).toBe("A.1");
  });
});

describe("detectColumns", () => {
  it("detects a single-column page", () => {
    const blocks: PreviewBlock[] = [
      { x: 72, y: 100, w: 468, h: 80, kind: "text" },
      { x: 72, y: 200, w: 468, h: 120, kind: "text" },
    ];
    const cols = detectColumns(blocks, 612);
    expect(cols.twoColumn).toBe(false);
    expect(cols.contentLeft).toBe(72);
    expect(cols.contentRight).toBe(540);
  });

  it("detects a two-column page with full-width header", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 50, w: 504, h: 40, kind: "heading" },
      { x: 54, y: 120, w: 240, h: 200, kind: "text" },
      { x: 318, y: 120, w: 240, h: 200, kind: "text" },
    ];
    const cols = detectColumns(blocks, 612);
    expect(cols.twoColumn).toBe(true);
    expect(cols.left).toEqual([54, 294]);
    expect(cols.right).toEqual([318, 558]);
    expect(cols.mid).toBe(306);
  });
});

describe("computeCropBox", () => {
  const pageW = 612;
  const pageH = 792;

  it("crops a single reference block when target is inside or just above it", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 100, w: 240, h: 42, size: 9, kind: "reference", text: "[11] Author A..." },
      { x: 54, y: 148, w: 240, h: 50, size: 9, kind: "reference", text: "[12] Vaswani et al..." },
      { x: 54, y: 204, w: 240, h: 38, size: 9, kind: "reference", text: "[13] Author C..." },
      { x: 318, y: 100, w: 240, h: 44, size: 9, kind: "reference", text: "[21] Right col..." },
    ];
    // Target placed right above [12] (grazing the bottom of [11] at y=142)
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 142, kind: "reference", blocks });
    expect(crop.y).toBe(140); // 148 - 8
    expect(crop.y + crop.h).toBe(206); // 198 + 8
    expect(crop.x).toBe(44); // 54 - 10
    expect(crop.x + crop.w).toBe(304); // 294 + 10

    // Target inside right column [21]
    const right = computeCropBox({ pageW, pageH, targetX: 318, targetY: 112, kind: "reference", blocks });
    expect(right.x).toBe(308);
    expect(right.y).toBe(92);
    expect(right.y + right.h).toBe(152);
  });

  it("includes margin citation label when targetX is slightly left of the reference block", () => {
    const blocks: PreviewBlock[] = [{ x: 74, y: 200, w: 220, h: 40, size: 9, kind: "reference" }];
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 202, kind: "reference", blocks });
    expect(crop.x).toBe(44); // 54 - 10
    expect(crop.x + crop.w).toBe(304); // 294 + 10
  });

  it("falls back to a matching text block on single-page lazy analysis of a references page", () => {
    const blocks: PreviewBlock[] = [
      { x: 72, y: 120, w: 468, h: 36, size: 9, kind: "text", text: "[45] Paper title..." },
      { x: 72, y: 164, w: 468, h: 44, size: 9, kind: "text", text: "[46] Another paper..." },
    ];
    const crop = computeCropBox({ pageW, pageH, targetX: 72, targetY: 162, kind: "reference", blocks });
    expect(crop.y).toBe(156);
    expect(crop.y + crop.h).toBe(216);
  });

  it("crops a figure from targetY down to its matching caption bottom", () => {
    const blocks: PreviewBlock[] = [
      // Two-column page with full-width figure at top and short centered caption
      { x: 230, y: 260, w: 152, h: 24, kind: "caption", text: "Figure 3: Architecture overview." },
      { x: 54, y: 310, w: 240, h: 200, kind: "text" },
      { x: 318, y: 310, w: 240, h: 200, kind: "text" },
    ];
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 80, kind: "figure", label: "3", blocks });
    // Spans full content width despite short centered caption
    expect(crop.x).toBe(44);
    expect(crop.x + crop.w).toBe(568);
    expect(crop.y).toBe(72); // 80 - 8
    expect(crop.y + crop.h).toBe(292); // 284 + 8
  });

  it("crops a single-column figure to its column only", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 240, w: 240, h: 30, kind: "caption", text: "Figure 2: Single-column plot." },
      { x: 54, y: 300, w: 240, h: 200, kind: "text" },
      { x: 318, y: 80, w: 240, h: 420, kind: "text" },
    ];
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 80, kind: "figure", label: "2", blocks });
    expect(crop.x).toBe(44);
    expect(crop.x + crop.w).toBe(304);
    expect(crop.y).toBe(72);
    expect(crop.y + crop.h).toBe(278);
  });

  const figure = { pageW, pageH, targetX: 147, kind: "figure" } as const;
  const caption = (y: number, h: number, x = 107, w = 398): PreviewBlock => ({ kind: "caption", x, y, w, h });

  it("includes the full image above a bottom caption (Figure 2)", () => {
    const crop = computeCropBox({
      ...figure, targetY: 191.8, blocks: [caption(195.3, 43.1)],
      visuals: [{ x: 108, y: 81.9, w: 396, h: 104 }],
    });
    expect(crop.y).toBeLessThanOrEqual(82);
    expect(crop.y + crop.h).toBeGreaterThanOrEqual(238.4);
  });

  it("keeps a full-width figure above a short left-aligned caption", () => {
    const blocks = [caption(260, 12, 108, 90), { kind: "text", x: 108, y: 300, w: 396, h: 100 }];
    expect(detectColumns(blocks, pageW).twoColumn).toBe(false);
    const crop = computeCropBox({
      ...figure, targetY: 257, blocks, visuals: [{ x: 108, y: 90, w: 396, h: 160 }],
    });
    expect(crop.x).toBeLessThanOrEqual(108);
    expect(crop.x + crop.w).toBeGreaterThanOrEqual(504);
    expect(crop.y).toBeLessThanOrEqual(90);
  });

  it("keeps both panels of a left-column figure without entering the right column", () => {
    const blocks = [
      caption(260, 12, 54, 90),
      { kind: "text", x: 54, y: 300, w: 241, h: 100 },
      { kind: "text", x: 318, y: 100, w: 240, h: 300 },
    ];
    expect(detectColumns(blocks, pageW).twoColumn).toBe(true);
    const crop = computeCropBox({
      ...figure, targetX: null, targetY: 257, blocks, visuals: [
        { x: 54, y: 120, w: 100, h: 130 }, { x: 164, y: 90, w: 131, h: 160 },
        { x: 318, y: 40, w: 240, h: 210 },
      ],
    });
    expect(crop.x).toBeLessThanOrEqual(54);
    expect(crop.x + crop.w).toBeGreaterThanOrEqual(295);
    expect(crop.x + crop.w).toBeLessThanOrEqual(318);
    expect(crop.y).toBeLessThanOrEqual(90);
    expect(crop.y).toBeGreaterThan(40);
  });

  it("widens a short wrapfigure caption up to the adjacent prose", () => {
    const blocks = [
      caption(260, 12, 344, 90),
      { kind: "text", x: 108, y: 98, w: 198, h: 146 },
      { kind: "text", x: 108, y: 300, w: 396, h: 100 },
    ];
    expect(detectColumns(blocks, pageW).twoColumn).toBe(false);
    const crop = computeCropBox({
      ...figure, targetX: 350, targetY: 257, blocks,
      visuals: [{ x: 314, y: 90, w: 190, h: 160 }],
    });
    expect(crop.x).toBeGreaterThanOrEqual(306);
    expect(crop.x).toBeLessThanOrEqual(314);
    expect(crop.x + crop.w).toBeGreaterThanOrEqual(504);
    expect(crop.y).toBeLessThanOrEqual(90);
  });

  it("ignores plot labels but respects a reference beside the caption", () => {
    const blocks = [
      caption(260, 12, 108, 90),
      { kind: "text", x: 220, y: 160, w: 60, h: 12 },
      { kind: "reference", x: 312, y: 258, w: 192, h: 42 },
    ];
    const crop = computeCropBox({
      ...figure, targetY: 257, blocks, visuals: [{ x: 108, y: 90, w: 196, h: 160 }],
    });
    expect(crop.x + crop.w).toBeGreaterThanOrEqual(304);
    expect(crop.x + crop.w).toBeLessThanOrEqual(312);
    expect(crop.y).toBeLessThanOrEqual(90);
  });

  it("excludes the left paragraph beside a right wrapfigure (Figure 5)", () => {
    const crop = computeCropBox({
      ...figure, targetX: 357, targetY: 477.8,
      blocks: [{ kind: "text", x: 107, y: 358, w: 199, h: 108 }, caption(481.3, 65, 313.3, 192.9)],
      visuals: [{ x: 313.9, y: 368.7, w: 190.1, h: 103 }],
    });
    expect(crop.x).toBeCloseTo(313.3);
    expect(crop.y).toBeLessThanOrEqual(369);
    expect(crop.y + crop.h).toBeGreaterThanOrEqual(546.3);
  });

  it("keeps plot text inside the form but stops at preceding prose (Figure 9)", () => {
    const crop = computeCropBox({
      ...figure, targetY: 496.5, blocks: [
        { kind: "text", x: 107, y: 272, w: 398, h: 43.1 },
        { kind: "text", x: 170, y: 474.7, w: 271, h: 8.2 }, caption(500, 32),
      ],
      visuals: [{ x: 108, y: 326.5, w: 396, h: 160 }],
    });
    expect(crop.y).toBeGreaterThanOrEqual(315.1);
    expect(crop.y).toBeLessThanOrEqual(327);
  });

  it("never crosses Figure 10's caption even when Figure 11 is within the panel gap", () => {
    const crop = computeCropBox({
      ...figure, targetY: 633.9, blocks: [caption(335, 32), caption(637.4, 21.2)],
      visuals: [{ x: 126, y: 82, w: 360, h: 250 }, { x: 126, y: 370, w: 360, h: 254 }],
    });
    expect(crop.y).toBeGreaterThanOrEqual(367);
    expect(crop.y).toBeLessThanOrEqual(370);
  });

  it("walks down from a top caption and across subfigure labels", () => {
    const crop = computeCropBox({
      ...figure, targetY: 90, blocks: [caption(93, 22), { kind: "text", x: 150, y: 290, w: 60, h: 10 }],
      visuals: [{ x: 108, y: 310, w: 396, h: 100 }, { x: 108, y: 120, w: 396, h: 160 }],
    });
    expect(crop.y).toBeLessThanOrEqual(93);
    expect(crop.y + crop.h).toBeGreaterThanOrEqual(410);
  });

  it("looks above an unclassified first-page teaser rather than into the abstract", () => {
    const crop = computeCropBox({
      ...figure, targetY: 320.8, blocks: [{ kind: "heading", x: 278, y: 377, w: 56, h: 11 }],
      visuals: [{ x: 108, y: 135.7, w: 396, h: 179.2 }],
    });
    expect(crop.y).toBeLessThanOrEqual(135.7);
    expect(crop.y + crop.h).toBeGreaterThanOrEqual(320.8);
    expect(crop.y + crop.h).toBeLessThan(377);
  });

  it.each(["Fig. 1", "Figure 1"])("recovers %s and continuation lines without the Abstract", (prefix) => {
    const line = (top: number, text: string) => ({ top, bottom: top + 9, size: 9, x0: 108, x1: 504, text });
    const lines = [line(325, prefix + ": teaser"), line(336, "continued"), line(347, "Abstract")];
    const cap = captionFromLines(lines, 320.8)!;
    expect(cap).toMatchObject({ y: 325, h: 20, kind: "caption" });
    expect(captionFromLines(lines, 240)).toBeNull();
    const crop = computeCropBox({ ...figure, targetY: 320.8, blocks: [cap], visuals: [{ x: 108, y: 201, w: 396, h: 114 }] });
    expect(crop.y).toBeLessThanOrEqual(201);
    expect(crop.y + crop.h).toBeGreaterThanOrEqual(345);
  });

  it("falls back upward to a heading or the default window without visuals", () => {
    const input = { ...figure, targetY: 480, blocks: [caption(484, 40)] };
    expect(computeCropBox(input).y).toBeLessThanOrEqual(484 - 0.3 * pageH);
    expect(computeCropBox({ ...input, blocks: [...input.blocks, { kind: "heading", x: 108, y: 280, w: 90, h: 20 }] }).y).toBe(300);
  });

  it("prioritizes the image over padding and long captions in either direction", () => {
    const visuals = [{ x: 108, y: 110, w: 396, h: 536 }];
    for (const cap of [caption(654, 70), caption(30, 70)]) {
      const crop = computeCropBox({ ...figure, targetY: cap.y - 3, blocks: [cap], visuals });
      expect(crop.h).toBeCloseTo(pageH * 0.68);
      expect(crop.y).toBeLessThanOrEqual(110);
      expect(crop.y + crop.h).toBeGreaterThanOrEqual(646);
    }
  });

  it("extends top-captioned tables to include their cell blocks below", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 90, w: 240, h: 24, kind: "caption", text: "Table 2: Ablation results." },
      { x: 58, y: 124, w: 80, h: 14, kind: "cell", text: "Method" },
      { x: 180, y: 124, w: 60, h: 14, kind: "cell", text: "Score" },
      { x: 58, y: 146, w: 80, h: 14, kind: "cell", text: "Ours" },
      { x: 180, y: 146, w: 60, h: 14, kind: "cell", text: "95.2" },
      { x: 54, y: 220, w: 240, h: 200, kind: "text" },
      { x: 318, y: 90, w: 240, h: 330, kind: "text" },
    ];
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 86, kind: "table", label: "2", blocks });
    expect(crop.x).toBe(44);
    expect(crop.x + crop.w).toBe(304);
    expect(crop.y).toBe(78); // 86 - 8
    expect(crop.y + crop.h).toBe(168); // 160 + 8 (bottom of last cell)
  });

  it("falls back to fixed 30% height when a figure has no caption", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 400, w: 240, h: 200, kind: "text" },
      { x: 318, y: 100, w: 240, h: 500, kind: "text" },
    ];
    const crop = computeCropBox({ pageW, pageH, targetX: 54, targetY: 100, kind: "figure", label: "9", blocks });
    expect(crop.x).toBe(44);
    expect(crop.x + crop.w).toBe(304);
    expect(crop.y).toBe(90);
    expect(crop.h).toBeCloseTo(pageH * 0.3, 1);
  });

  it("uses ~30% page height and target column width for sections, appendices, and equations", () => {
    const blocks: PreviewBlock[] = [
      { x: 54, y: 100, w: 240, h: 300, kind: "text" },
      { x: 318, y: 100, w: 240, h: 300, kind: "text" },
    ];
    const sec = computeCropBox({ pageW, pageH, targetX: 320, targetY: 200, kind: "section", blocks });
    expect(sec.x).toBe(308);
    expect(sec.x + sec.w).toBe(568);
    expect(sec.y).toBe(190);
    expect(sec.h).toBeCloseTo(pageH * 0.3, 1);

    const eq = computeCropBox({ pageW, pageH, targetX: 60, targetY: 300, kind: "equation", blocks });
    expect(eq.x).toBe(44);
    expect(eq.x + eq.w).toBe(304);
    expect(eq.y).toBe(286); // extra top pad for display math
    expect(eq.h).toBeCloseTo(pageH * 0.3, 1);
  });

  it("clamps cleanly to page bounds near the bottom and handles empty blocks", () => {
    const crop = computeCropBox({ pageW, pageH, targetX: null, targetY: 760, kind: "footnote", blocks: [] });
    expect(crop.x).toBeGreaterThanOrEqual(0);
    expect(crop.y).toBeGreaterThanOrEqual(0);
    expect(crop.x + crop.w).toBeLessThanOrEqual(pageW);
    expect(crop.y + crop.h).toBeLessThanOrEqual(pageH);
    expect(crop.h).toBeGreaterThanOrEqual(36);
  });
});

describe("computePreviewSize and placePreview", () => {
  it("preserves aspect ratio and caps at viewport-safe maximums", () => {
    const small = computePreviewSize({ w: 240, h: 60 }, 1.4, { w: 1200, h: 800 });
    expect(small).toEqual({ w: 336, h: 84 });

    const huge = computePreviewSize({ w: 540, h: 540 }, 1.5, { w: 1200, h: 800 });
    expect(huge.w).toBeLessThanOrEqual(540);
    expect(huge.h).toBeLessThanOrEqual(440);
    expect(Math.abs(huge.w - huge.h)).toBeLessThanOrEqual(1);
  });

  it("places below by default, flips above when near bottom, and clamps horizontally", () => {
    const vp = { w: 1000, h: 700 };
    const size = { w: 360, h: 200 };

    const below = placePreview({ left: 400, top: 100, right: 440, bottom: 116 }, size, vp);
    expect(below.placement).toBe("below");
    expect(below.top).toBe(122);
    expect(below.left).toBe(240);

    const above = placePreview({ left: 400, top: 600, right: 440, bottom: 616 }, size, vp);
    expect(above.placement).toBe("above");
    expect(above.top).toBe(394);

    // Near left and right edges stay inside margin (8px)
    const atLeft = placePreview({ left: 10, top: 100, right: 30, bottom: 116 }, size, vp);
    expect(atLeft.left).toBe(8);
    const atRight = placePreview({ left: 960, top: 100, right: 990, bottom: 116 }, size, vp);
    expect(atRight.left).toBe(1000 - 360 - 8);
  });
});

describe("PreviewHoverMachine", () => {
  it("waits 300ms to show and cancels if pointer leaves early", () => {
    const clock = fakeClock();
    const log: string[] = [];
    const m = new PreviewHoverMachine<string>(
      { onShow: (v) => log.push(`show:${v}`), onHide: () => log.push("hide") },
      SHOW_DELAY_MS,
      HIDE_DELAY_MS,
      clock.scheduler,
    );

    m.enterLink("a", "A");
    expect(m.state).toBe("pending");
    clock.advance(299);
    expect(log).toEqual([]);
    m.leaveLink("a");
    expect(m.state).toBe("idle");
    clock.advance(500);
    expect(log).toEqual([]);

    m.enterLink("a", "A");
    clock.advance(300);
    expect(m.state).toBe("visible");
    expect(m.current).toBe("A");
    expect(log).toEqual(["show:A"]);
  });

  it("stays visible when pointer enters popup and hides 200ms after leaving", () => {
    const clock = fakeClock();
    const log: string[] = [];
    const m = new PreviewHoverMachine<string>(
      { onShow: (v) => log.push(`show:${v}`), onHide: () => log.push("hide") },
      SHOW_DELAY_MS,
      HIDE_DELAY_MS,
      clock.scheduler,
    );

    m.enterLink("a", "A");
    clock.advance(300);
    m.leaveLink("a");
    expect(m.state).toBe("hiding");
    clock.advance(100);
    // Pointer arrives inside popup before 200ms elapses
    m.enterPopup();
    expect(m.state).toBe("visible");
    clock.advance(500);
    expect(log).toEqual(["show:A"]);

    // Leaving popup starts 200ms hide timer
    m.leavePopup();
    expect(m.state).toBe("hiding");
    clock.advance(199);
    expect(log).toEqual(["show:A"]);
    clock.advance(1);
    expect(m.state).toBe("idle");
    expect(log).toEqual(["show:A", "hide"]);
  });

  it("keeps current preview when brushing another link on the way to the popup, and switches if lingering on another link", () => {
    const clock = fakeClock();
    const log: string[] = [];
    const m = new PreviewHoverMachine<string>(
      { onShow: (v) => log.push(`show:${v}`), onHide: () => log.push("hide") },
      SHOW_DELAY_MS,
      HIDE_DELAY_MS,
      clock.scheduler,
    );

    m.enterLink("a", "A");
    clock.advance(300);
    m.leaveLink("a");
    // Briefly brush link B on the way to popup A
    m.enterLink("b", "B");
    clock.advance(40);
    m.leaveLink("b");
    m.enterPopup();
    clock.advance(500);
    expect(m.current).toBe("A");
    expect(log).toEqual(["show:A"]);

    // Now intentionally hover link B for 300ms
    m.leavePopup();
    m.enterLink("b", "B");
    clock.advance(300);
    expect(m.current).toBe("B");
    expect(log).toEqual(["show:A", "show:B"]);
  });

  it("dismisses immediately on Esc/scroll/click and cancels pending timers", () => {
    const clock = fakeClock();
    const log: string[] = [];
    const m = new PreviewHoverMachine<string>(
      { onShow: (v) => log.push(`show:${v}`), onHide: () => log.push("hide") },
      SHOW_DELAY_MS,
      HIDE_DELAY_MS,
      clock.scheduler,
    );

    // Dismiss while pending
    m.enterLink("a", "A");
    clock.advance(150);
    m.dismiss();
    expect(m.state).toBe("idle");
    clock.advance(500);
    expect(log).toEqual([]);

    // Dismiss while visible
    m.enterLink("a", "A");
    clock.advance(300);
    m.dismiss();
    expect(m.state).toBe("idle");
    expect(m.current).toBeNull();
    expect(log).toEqual(["show:A", "hide"]);
  });
});
