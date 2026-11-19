import { describe, expect, it } from "vitest";
import { backdropAt, backdropOf, contrast, dominant, inkFor, pickColor, sampleBox, type Pixels, type RGB } from "./backdrop";

const WHITE: RGB = [255, 255, 255];
const BLACK: RGB = [0, 0, 0];
const BLUE: RGB = [221, 232, 250];
const NAVY: RGB = [20, 30, 60];

const many = (c: RGB, n: number) => Array.from({ length: n }, () => c);

/** A page of w×h pixels, white, with fill painted over rectangles. */
function page(w: number, h: number, fill: [number, number, number, number, RGB][] = []): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([255, 255, 255, 255], i * 4);
  for (const [x, y, rw, rh, c] of fill)
    for (let j = y; j < y + rh; j++) for (let i = x; i < x + rw; i++) data.set([...c, 255], (j * w + i) * 4);
  return { data, width: w, height: h };
}

describe("dominant", () => {
  it("is null without samples", () => {
    expect(dominant([])).toBeNull();
  });

  it("takes the colour most samples are near, and the mean of those", () => {
    const d = dominant([[200, 200, 250], [202, 201, 251], [204, 203, 252], BLACK])!;
    expect(d.color).toEqual([202, 201, 251]);
    expect(d.share).toBe(0.75);
  });

  it("prefers the lighter of two ties", () => {
    expect(dominant([BLACK, WHITE])!.color).toEqual(WHITE);
  });
});

describe("pickColor", () => {
  it("ignores the dark text along an edge", () => {
    const inside = [...many(BLUE, 14), ...many(BLACK, 6)];
    expect(pickColor(inside)).toEqual(BLUE);
  });

  it("looks outside the box when the inside has no clear colour", () => {
    // Text over a third of the edge, the rest in three near colours.
    const inside = [...many(BLACK, 8), ...many([100, 100, 100], 6), ...many(BLUE, 6)];
    const outside = many(BLUE, 20);
    expect(pickColor(inside, outside)).toEqual(BLUE);
  });

  it("gives none when nothing is in the majority", () => {
    const noisy: RGB[] = Array.from({ length: 20 }, (_, i) => [i * 12, 255 - i * 12, (i * 50) % 256]);
    expect(pickColor(noisy, noisy)).toBeNull();
  });
});

describe("inkFor", () => {
  it("is dark on light backgrounds", () => {
    expect(inkFor(WHITE).dark).toBe(false);
    expect(inkFor(BLUE).dark).toBe(false);
    expect(inkFor([255, 244, 200]).dark).toBe(false);
    expect(inkFor([180, 180, 180]).dark).toBe(false);
  });

  it("is light on dark ones", () => {
    expect(inkFor(NAVY).dark).toBe(true);
    expect(inkFor(BLACK).dark).toBe(true);
    expect(inkFor([60, 60, 60]).dark).toBe(true);
  });

  it("always reads at 4.5:1 or better on the colours it is meant for", () => {
    for (const bg of [WHITE, BLUE, NAVY, BLACK, [250, 235, 215] as RGB, [40, 40, 40] as RGB]) {
      const { ink } = inkFor(bg);
      expect(contrast(bg, ink)).toBeGreaterThan(4.5);
    }
  });
});

describe("backdropOf", () => {
  it("is null on white paper, so that it looks as it does", () => {
    expect(backdropOf(many(WHITE, 20))).toBeNull();
    expect(backdropOf([...many(WHITE, 15), ...many(BLACK, 5)])).toBeNull();
    expect(backdropOf(many([254, 254, 253], 20))).toBeNull();
  });

  it("is null when there is nothing to read", () => {
    expect(backdropOf([])).toBeNull();
  });

  it("gives a shading and the ink for it", () => {
    expect(backdropOf(many(BLUE, 20))).toEqual({ bg: "rgb(221 232 250)", fg: "rgb(22 22 22)", dark: false });
    expect(backdropOf(many(NAVY, 20))).toEqual({ bg: "rgb(20 30 60)", fg: "rgb(242 242 242)", dark: true });
  });
});

describe("sampleBox", () => {
  it("reads inside and outside a box, and leaves out points off the page", () => {
    const img = page(40, 30);
    const { inside, outside } = sampleBox(img, { x: 0, y: 0, w: 20, h: 10 });
    expect(inside.length).toBeGreaterThan(8);
    expect(outside.length).toBeGreaterThan(0);
    // Outside the top left corner lies off the page: fewer than inside.
    expect(outside.length).toBeLessThan(inside.length + 8);
    for (const c of [...inside, ...outside]) expect(c).toEqual(WHITE);
  });

  it("composes transparent pixels over white", () => {
    const img: Pixels = { data: new Uint8ClampedArray([0, 0, 0, 0]), width: 1, height: 1 };
    expect(sampleBox(img, { x: 0, y: 0, w: 1, h: 1 }).inside[0]).toEqual(WHITE);
  });

  it("does not fail on an empty box", () => {
    expect(() => sampleBox(page(10, 10), { x: 5, y: 5, w: 0, h: 0 })).not.toThrow();
  });
});

describe("backdropAt", () => {
  it("finds the shading of a box on a shaded theorem box, with text along its edge", () => {
    // A shaded area from 10,10 to 90,60, black glyphs along the top rows of
    // the paragraph box inside it.
    const img = page(100, 80, [
      [10, 10, 80, 50, BLUE],
      [20, 20, 30, 2, BLACK],
      [20, 20, 2, 20, BLACK],
    ]);
    expect(backdropAt(img, { x: 20, y: 20, w: 60, h: 30 })?.bg).toBe("rgb(221 232 250)");
  });

  it("finds a shading that fits the paragraph box tightly", () => {
    const img = page(100, 80, [[20, 20, 60, 30, BLUE]]);
    expect(backdropAt(img, { x: 20, y: 20, w: 60, h: 30 })?.bg).toBe("rgb(221 232 250)");
  });

  it("is null for a paragraph on white paper", () => {
    const img = page(100, 80, [[20, 20, 30, 2, BLACK]]);
    expect(backdropAt(img, { x: 20, y: 20, w: 60, h: 30 })).toBeNull();
  });

  it("is dark with light ink on a dark box", () => {
    const img = page(100, 80, [[0, 0, 100, 80, NAVY]]);
    const b = backdropAt(img, { x: 10, y: 10, w: 80, h: 40 });
    expect(b).toMatchObject({ dark: true, fg: "rgb(242 242 242)" });
  });
});
