import { describe, expect, it, vi } from "vitest";
import { MAGNIFY_BELOW, Slicer, fitAll, fitLeading, fitScale, needsMagnifier, sideSlack, type LeadFit, type Measure, type Try } from "./fit";

/** A translation as tall as height(scale) in a box 1 high, sticking out
 * sideways where wide(scale). */
const layout =
  (height: (s: number) => number, wide: (s: number) => boolean = () => false) =>
  (s: number): Measure => ({ tall: height(s) > 1, wide: wide(s) });

describe("sideSlack", () => {
  it("lets KaTeX's 2px cell at the end of a line stick out at any size", () => {
    for (const px of [4, 8, 12, 24]) expect(sideSlack(px)).toBeGreaterThan(2);
  });

  it("grows with the font", () => {
    expect(sideSlack(40)).toBe(10);
  });
});

describe("needsMagnifier", () => {
  it("is for a translation set small", () => {
    expect(needsMagnifier({ scale: 0.5, over: false })).toBe(true);
    expect(needsMagnifier({ scale: 0.79, over: false })).toBe(true);
  });

  it("is not for one at or above the limit", () => {
    expect(needsMagnifier({ scale: MAGNIFY_BELOW, over: false })).toBe(false);
    expect(needsMagnifier({ scale: 1, over: false })).toBe(false);
  });

  it("is for one cut off in its box, at any scale", () => {
    expect(needsMagnifier({ scale: 1, over: true })).toBe(true);
    expect(needsMagnifier({ scale: 0.5, over: true })).toBe(true);
  });
});

describe("fitScale", () => {
  it("keeps the full size when the translation fits", () => {
    expect(fitScale(layout(() => 0.6), 0.5)).toEqual({ scale: 1, over: false });
  });

  it("shrinks a tall translation to about the largest size that fits", () => {
    // Height goes with the square of the scale: it fits up to 1/√1.4.
    const { scale, over } = fitScale(layout((s) => 1.4 * s * s), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeLessThanOrEqual(1 / Math.sqrt(1.4));
    expect(scale).toBeGreaterThan(1 / Math.sqrt(1.4) - 0.5 / 64);
  });

  it("does not shrink for what sticks out sideways at every size", () => {
    // A sub- or superscript at the end of a line, past the slack at any size.
    const { scale, over } = fitScale(layout(() => 0.5, () => true), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeGreaterThan(0.99);
  });

  it("takes the largest short size when no size is narrow enough", () => {
    const { scale, over } = fitScale(layout((s) => 1.4 * s * s, () => true), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeGreaterThan(1 / Math.sqrt(1.4) - 0.5 / 64);
    expect(scale).toBeLessThanOrEqual(1 / Math.sqrt(1.4));
  });

  it("still shrinks a translation that is too wide until it is not", () => {
    // A long formula that cannot break, narrow enough from 0.7 down.
    const { scale, over } = fitScale(layout(() => 0.5, (s) => s > 0.7), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeLessThanOrEqual(0.7);
    expect(scale).toBeGreaterThan(0.69);
  });

  it("lets a translation too tall at the smallest size grow below its box", () => {
    expect(fitScale(layout((s) => 3 * s), 0.5)).toEqual({ scale: 0.5, over: true });
  });
});

describe("fitLeading", () => {
  /** Lines of a translation, each 1.32 high, or 1.15 tight, in a box 1 high. */
  const lines =
    (n: (s: number) => number, wide: (s: number) => boolean = () => false) =>
    (s: number, tight: boolean): Measure => ({ tall: n(s) * s * (tight ? 1.15 : 1.32) > 1, wide: wide(s) });

  it("keeps the normal line height when the translation fits", () => {
    expect(fitLeading(lines(() => 0.7), 0.5)).toEqual({ scale: 1, over: false, tight: false });
  });

  it("sets lines closer before it shrinks them", () => {
    // Too tall at 1.32, short enough at 1.15.
    expect(fitLeading(lines(() => 0.8), 0.5)).toEqual({ scale: 1, over: false, tight: true });
  });

  it("shrinks in the tighter line height when that is too tall too", () => {
    const { scale, tight, over } = fitLeading(lines(() => 1), 0.5);
    expect(tight).toBe(true);
    expect(over).toBe(false);
    expect(scale).toBeLessThanOrEqual(1 / 1.15);
    expect(scale).toBeGreaterThan(1 / 1.15 - 0.5 / 64);
  });

  it("does not tighten for what only sticks out sideways", () => {
    const { scale, tight } = fitLeading(lines(() => 0.5, () => true), 0.5);
    expect(tight).toBe(false);
    expect(scale).toBeGreaterThan(0.99);
  });
});

// fitLeading as it was before the searches went in step (#67), measuring
// one size at a time: what fitAll must still find.
function oldFitScale(measure: (scale: number) => Measure, min: number, steps = 6) {
  const fits = (m: Measure) => !m.tall && !m.wide;
  if (fits(measure(1))) return { scale: 1, over: false };
  const low = measure(min);
  if (low.tall) return { scale: min, over: true };
  const ok = fits(low) ? fits : (m: Measure) => !m.tall;
  let lo = min;
  let hi = 1;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (ok(measure(mid))) lo = mid;
    else hi = mid;
  }
  return { scale: lo, over: false };
}
function oldFitLeading(measure: (scale: number, tight: boolean) => Measure, min: number, steps = 6): LeadFit {
  const tight = measure(1, false).tall;
  return { ...oldFitScale((s) => measure(s, tight), min, steps), tight };
}

/** A small seeded random number generator, for the same cases each run. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

/** Translations of all kinds, each laid out by its own rule: lines that
 * grow with the size, some that stick out sideways above a size, at every
 * size, or in a size range, as a formula may where its line breaks. */
function translations(n: number, seed: number) {
  const r = rng(seed);
  return Array.from({ length: n }, () => {
    const len = 0.3 + 3 * r();
    const pow = 1 + r();
    const wideAbove = r() < 0.3 ? 0.4 + 0.6 * r() : r() < 0.1 ? 0 : 2;
    const band = r() < 0.15 ? [0.5 + 0.2 * r(), 0.7 + 0.3 * r()] : null;
    return (s: number, tight: boolean): Measure => ({
      tall: len * s ** pow * (tight ? 1.15 : 1.32) > 1,
      wide: s > wideAbove || (band !== null && s > band[0]! && s < band[1]!),
    });
  });
}

/** A page of blocks in a stand-in for the DOM, counting the layouts that
 * reading a measure after setting a size forces. */
class Page {
  layouts = 0;
  private dirty = true;
  private sizes: Try[];
  constructor(readonly blocks: ((s: number, tight: boolean) => Measure)[]) {
    this.sizes = blocks.map(() => ({ scale: 1, tight: false }));
  }
  set(i: number, t: Try) {
    this.sizes[i] = t;
    this.dirty = true;
  }
  measure(i: number): Measure {
    if (this.dirty) this.layouts++;
    this.dirty = false;
    return this.blocks[i]!(this.sizes[i]!.scale, this.sizes[i]!.tight);
  }
}

describe("fitAll", () => {
  it("finds what fitLeading found one translation at a time", () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const blocks = translations(50, seed);
      const page = new Page(blocks);
      const got = fitAll(blocks.length, (i, t) => page.set(i, t), (i) => page.measure(i), 0.5);
      const want = blocks.map((m) => oldFitLeading(m, 0.5));
      expect(got).toEqual(want);
      want.forEach((f, i) => {
        seen.add(f.over ? "over" : f.scale === 1 ? (f.tight ? "tight" : "full") : "shrunk");
        // Short enough at the smallest size but wide at every size it tried.
        if (!f.over && f.scale < 1 && blocks[i]!(f.scale, f.tight).wide) seen.add("wide");
      });
    }
    expect([...seen].sort()).toEqual(["full", "over", "shrunk", "tight", "wide"]);
  });

  it("lays a page out once a round, not once a measure", () => {
    const blocks = translations(40, 7);
    const before = new Page(blocks);
    for (let i = 0; i < blocks.length; i++) {
      oldFitLeading((s, tight) => {
        before.set(i, { scale: s, tight });
        return before.measure(i);
      }, 0.5);
    }
    const after = new Page(blocks);
    fitAll(blocks.length, (i, t) => after.set(i, t), (i) => after.measure(i), 0.5);
    // At most the nine sizes one translation tries, for the whole page.
    expect(after.layouts).toBeLessThanOrEqual(9);
    expect(before.layouts).toBeGreaterThan(10 * after.layouts);
    console.info(`40 blocks: ${before.layouts} layouts one at a time, ${after.layouts} in step`);
  });

  it("fits nothing when there is nothing", () => {
    expect(fitAll(0, () => {}, () => ({ tall: false, wide: false }), 0.5)).toEqual([]);
  });
});

describe("Slicer", () => {
  /** A clock that work moves on by ms an item. */
  const clocked = (ms: number) => {
    let now = 0;
    return { now: () => now, work: (g: number[]) => void (now += ms * g.length) };
  };
  const items = Array.from({ length: 100 }, (_, i) => i);

  it("stops at the first group past the budget", () => {
    const c = clocked(0.2);
    const s = new Slicer(8, 4, 2, 32, c.now);
    const groups: number[] = [];
    const done = s.run(items, (g) => (groups.push(g.length), c.work(g)));
    // 12 items take 2.4ms, so 20 take 4ms: at 6.4ms one more goes, to 10.4.
    expect(groups).toEqual([12, 20, 20]);
    expect(done).toBe(52);
    expect(c.now()).toBeCloseTo(10.4);
  });

  it("does one group, however long it takes, and smaller ones after", () => {
    const c = clocked(2);
    const s = new Slicer(8, 4, 2, 32, c.now);
    expect(s.run(items, c.work)).toBe(12);
    expect(s.group).toBe(2);
    // The next frame: two groups of 4ms, the second ending at the budget.
    expect(s.run(items.slice(12), c.work)).toBe(4);
  });

  it("counts the budget from when the frame's work started", () => {
    const c = clocked(0.1);
    const s = new Slicer(8, 4, 2, 32, c.now);
    expect(s.run(items, c.work, -7)).toBe(12);
  });

  it("keeps its group size on a clock too coarse to see a group", () => {
    const s = new Slicer(8, 4, 2, 32, () => 0);
    expect(s.run(items, () => {})).toBe(100);
    expect(s.group).toBe(12);
  });

  it("does all there is when it is less than the budget", () => {
    const c = clocked(0.01);
    expect(new Slicer(8, 4, 2, 32, c.now).run(items, c.work)).toBe(100);
  });

  it("does nothing for nothing", () => {
    const work = vi.fn();
    expect(new Slicer(8, 4, 2, 32, () => 0).run([], work)).toBe(0);
    expect(work).not.toHaveBeenCalled();
  });
});
