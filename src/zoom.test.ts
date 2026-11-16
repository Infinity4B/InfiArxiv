import { describe, expect, it } from "vitest";
import { Burst, MAX_SCALE, MIN_SCALE, PinchInput, ZOOM_STEP, anchoredScroll, clampScale, pagePoint, wheelZoomFactor, type Point } from "./zoom";

describe("clampScale", () => {
  it("keeps scales between the limits", () => {
    expect(clampScale(0.1)).toBe(MIN_SCALE);
    expect(clampScale(9)).toBe(MAX_SCALE);
    expect(clampScale(1.5)).toBe(1.5);
  });
});

describe("wheelZoomFactor", () => {
  it("zooms in for a pinch out (negative delta), and out for a pinch in", () => {
    expect(wheelZoomFactor(-3)).toBeGreaterThan(1);
    expect(wheelZoomFactor(3)).toBeLessThan(1);
  });

  it("zooms a pinch's small steps smoothly, and back again", () => {
    expect(wheelZoomFactor(-2)).toBeCloseTo(Math.exp(0.02));
    expect(wheelZoomFactor(-5) * wheelZoomFactor(5)).toBeCloseTo(1);
  });

  it("zooms a mouse wheel's notch by at most a toolbar step", () => {
    expect(wheelZoomFactor(-120)).toBe(ZOOM_STEP);
    expect(wheelZoomFactor(120)).toBe(1 / ZOOM_STEP);
    expect(wheelZoomFactor(-3, 1)).toBe(ZOOM_STEP);
    expect(wheelZoomFactor(1, 2)).toBe(1 / ZOOM_STEP);
  });
});

describe("anchoredScroll", () => {
  /** A page's box at a scale: pages 600 × 800 at scale 1, 14 apart,
   * with 12 above the first, centred in a view 1000 wide. */
  const page = (n: number, scale: number, viewWidth = 1000) => {
    const w = 600 * scale;
    const h = 800 * scale;
    return { left: Math.max(0, (viewWidth - w) / 2), top: 12 + (n - 1) * (h + 14), width: w, height: h };
  };
  const max = { x: 1e6, y: 1e6 };

  it("keeps the point under the pointer where it is", () => {
    const offset = { x: 400, y: 300 };
    const scroll = { x: 0, y: 2000 };
    const at = { x: scroll.x + offset.x, y: scroll.y + offset.y };
    // The pointer is over the third page, centred in a view 800 wide,
    // which it is wider than once zoomed.
    const before = page(3, 1, 800);
    expect(at.y).toBeGreaterThan(before.top);
    const f = pagePoint(before, at);
    const after = page(3, 1.5, 800);
    expect(after.left).toBe(0);
    const to = anchoredScroll(f, after, offset, max);
    // The same point of the page is under the pointer again.
    expect(to.x + offset.x).toBeCloseTo(after.left + f.x * after.width);
    expect(to.y + offset.y).toBeCloseTo(after.top + f.y * after.height);
    expect(pagePoint(after, { x: to.x + offset.x, y: to.y + offset.y })).toEqual({ x: f.x, y: f.y });
  });

  it("does not scale the gaps between pages as the pages", () => {
    const offset = { x: 500, y: 100 };
    const at = { x: 500, y: 5000 };
    const before = page(7, 1);
    const f = pagePoint(before, at);
    const after = page(7, 2);
    const exact = anchoredScroll(f, after, offset, max);
    // Scaling the whole content by 2 would miss by the gaps above the page.
    const proportional = at.y * 2 - offset.y;
    expect(Math.abs(proportional - exact.y)).toBeGreaterThan(50);
    expect(exact.y + offset.y - after.top).toBeCloseTo((at.y - before.top) * 2);
  });

  it("stays within what the view can scroll to", () => {
    const f = { x: 0.1, y: 0.01 };
    expect(anchoredScroll(f, page(1, 1), { x: 500, y: 500 }, max)).toEqual({ x: 0, y: 0 });
    expect(anchoredScroll({ x: 0.9, y: 0.9 }, page(1, 3), { x: 0, y: 0 }, { x: 100, y: 200 })).toEqual({ x: 100, y: 200 });
    expect(anchoredScroll({ x: 0.9, y: 0.9 }, page(1, 1), { x: 0, y: 0 }, { x: -5, y: 0 })).toEqual({ x: 0, y: 0 });
  });
});

describe("PinchInput", () => {
  /** A pinch input over a view at a scale, with frames and timers the
   * test runs. */
  function setup(scale = 1) {
    const view = { scale };
    const applied: { scale: number; at: Point }[] = [];
    let frames: (() => void)[] = [];
    let timers: { fn: () => void; id: number }[] = [];
    let ids = 0;
    const input = new PinchInput(() => view.scale, (s, at) => {
      applied.push({ scale: s, at });
      // pdf.js rounds the scale to hundredths.
      view.scale = Math.round(s * 100) / 100;
    }, {
      frame: (fn) => frames.push(fn),
      timer: (fn) => {
        const id = ++ids;
        timers.push({ fn, id });
        return id;
      },
      clear: (id) => (timers = timers.filter((t) => t.id !== id)),
    });
    const frame = () => {
      const run = frames;
      frames = [];
      for (const fn of run) fn();
    };
    const rest = () => {
      const run = timers;
      timers = [];
      for (const t of run) t.fn();
    };
    return { view, input, applied, frame, rest };
  }
  const wheel = (deltaY: number, x = 10, y = 20, mod: { ctrlKey?: boolean; metaKey?: boolean } = { ctrlKey: true }) => ({
    deltaY, deltaMode: 0, ctrlKey: !!mod.ctrlKey, metaKey: !!mod.metaKey, clientX: x, clientY: y,
  });

  it("leaves a plain wheel to scroll", () => {
    const { input, applied, frame } = setup();
    expect(input.wheel(wheel(-10, 0, 0, {}))).toBe(false);
    frame();
    expect(applied).toEqual([]);
  });

  it("zooms with ⌘ held as with ctrl", () => {
    const { input, applied, frame } = setup();
    expect(input.wheel(wheel(-10, 0, 0, { metaKey: true }))).toBe(true);
    frame();
    expect(applied).toHaveLength(1);
    expect(applied[0]!.scale).toBeGreaterThan(1);
  });

  it("zooms once a frame, towards the scale of all the events, about the latest pointer", () => {
    const { input, applied, frame } = setup();
    input.wheel(wheel(-2, 10, 20));
    input.wheel(wheel(-2, 11, 21));
    input.wheel(wheel(-2, 12, 22));
    expect(applied).toEqual([]);
    frame();
    expect(applied).toHaveLength(1);
    expect(applied[0]!.scale).toBeCloseTo(Math.exp(0.06));
    expect(applied[0]!.at).toEqual({ x: 12, y: 22 });
  });

  it("adds up steps too small for pdf.js's rounding", () => {
    const { view, input, frame } = setup();
    // Each step alone would round back to 1.
    for (let i = 0; i < 10; i++) {
      input.wheel(wheel(-0.2));
      frame();
    }
    expect(view.scale).toBe(1.02);
  });

  it("takes a gesture's scale, which counts from its start", () => {
    const { view, input, applied, frame } = setup(2);
    input.gestureStart();
    input.gestureChange(1.1, { x: 5, y: 6 });
    input.gestureChange(1.25, { x: 7, y: 8 });
    frame();
    expect(applied).toHaveLength(1);
    expect(applied[0]!.scale).toBeCloseTo(2.5);
    expect(applied[0]!.at).toEqual({ x: 7, y: 8 });
    input.gestureChange(1, { x: 7, y: 8 });
    frame();
    expect(view.scale).toBe(2);
    input.gestureEnd();
    // After its end, it takes no more changes.
    input.gestureChange(3, { x: 0, y: 0 });
    frame();
    expect(view.scale).toBe(2);
  });

  it("takes no wheel events during a gesture, which may send both for one pinch", () => {
    const { input, applied, frame } = setup();
    input.gestureStart();
    expect(input.wheel(wheel(-50))).toBe(true);
    input.gestureChange(1.2, { x: 0, y: 0 });
    frame();
    expect(applied.map((a) => a.scale)).toEqual([1.2]);
    input.gestureEnd();
  });

  it("stays within the scale limits however far the pinch goes", () => {
    const { input, applied, frame } = setup();
    input.gestureStart();
    input.gestureChange(100, { x: 0, y: 0 });
    frame();
    input.gestureChange(0.0001, { x: 0, y: 0 });
    frame();
    expect(applied.map((a) => a.scale)).toEqual([MAX_SCALE, MIN_SCALE]);
  });

  it("starts the next pinch from the view's own scale, once this one rests", () => {
    const { view, input, applied, frame, rest } = setup();
    input.wheel(wheel(-0.4));
    frame();
    rest();
    // A button zoomed the view meanwhile.
    view.scale = 3;
    input.wheel(wheel(-1));
    frame();
    expect(applied[1]!.scale).toBeCloseTo(3 * Math.exp(0.01));
  });
});

describe("Burst", () => {
  it("tells the first change of a run, and settles once after the last", () => {
    let timers: { fn: () => void; id: number }[] = [];
    let ids = 0;
    let settled = 0;
    const b = new Burst(150, () => settled++, {
      timer: (fn) => {
        const id = ++ids;
        timers.push({ fn, id });
        return id;
      },
      clear: (id) => (timers = timers.filter((t) => t.id !== id)),
    });
    expect(b.hit()).toBe(true);
    expect(b.hit()).toBe(false);
    expect(b.hit()).toBe(false);
    expect(timers).toHaveLength(1);
    timers.splice(0).forEach((t) => t.fn());
    expect(settled).toBe(1);
    expect(b.hit()).toBe(true);
    b.stop();
    expect(timers).toHaveLength(0);
    expect(settled).toBe(1);
    expect(b.hit()).toBe(true);
  });
});
