import { describe, expect, it } from "vitest";
import { backdropAt, backdropFor, backdropOf, colorAt, contrast, dominant, inkFor, luminance, nightColor, nightInk, pickColor, sampleBox, type Pixels, type RGB } from "./backdrop";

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

  it("leaves out the white paper just outside a box that fits a shading tightly", () => {
    // The shading is the most of the inside, short of half; the white all
    // round the box would outvote it.
    const inside = [...many(BLUE, 8), ...many(BLACK, 6), ...many([120, 120, 120], 3), ...many([180, 180, 180], 3)];
    expect(pickColor(inside, many(WHITE, 20))).toEqual(BLUE);
  });

  it("keeps the white just outside a box on white paper", () => {
    const inside = [...many(WHITE, 6), ...many(BLACK, 8), ...many([120, 120, 120], 6)];
    expect(pickColor(inside, many(WHITE, 20))).toEqual(WHITE);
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

describe("nightColor", () => {
  it("turns white paper black and black ink white", () => {
    expect(nightColor(WHITE)).toEqual([0, 0, 0]);
    expect(nightColor(BLACK)).toEqual([255, 255, 255]);
  });

  it("keeps greys grey, inverted", () => {
    expect(nightColor([200, 200, 200])).toEqual([55, 55, 55]);
    expect(nightColor([128, 128, 128])).toEqual([127, 127, 127]);
  });

  it("is invert(1) then hue-rotate(180deg), as CSS draws them, clamped", () => {
    // invert: (34 23 5); the matrix: R -0.574*34+1.43*23+0.144*5 = 14.12,
    // G 0.426*34+0.43*23+0.144*5 = 25.09, B 0.426*34+1.43*23-0.856*5 = 43.09.
    expect(nightColor(BLUE)).toEqual([14, 25, 43]);
    // Pure red: invert (0 255 255); R 1.574 and B 0.574 of 255, clamped.
    expect(nightColor([255, 0, 0])).toEqual([255, 146, 146]);
  });

  it("keeps the hue of a shading: a light blue box turns dark blue", () => {
    const [r, g, b] = nightColor(BLUE);
    expect(b).toBeGreaterThan(r);
    expect(b).toBeGreaterThan(g);
    expect(luminance(nightColor(BLUE))).toBeLessThan(0.05);
  });

  it("undoes itself, where nothing is clamped", () => {
    for (const c of [BLUE, [128, 128, 128], [90, 110, 100]] as RGB[]) {
      const back = nightColor(nightColor(c));
      for (let i = 0; i < 3; i++) expect(Math.abs(back[i]! - c[i]!)).toBeLessThanOrEqual(1);
    }
  });
});

describe("backdropFor", () => {
  it("is null by day on white paper, or on none to be sure of", () => {
    expect(backdropFor(null)).toBeNull();
    expect(backdropFor(WHITE)).toBeNull();
    expect(backdropFor([253, 254, 252])).toBeNull();
  });

  it("is black with light ink in night reading on white paper", () => {
    for (const c of [null, WHITE, [253, 254, 252] as RGB]) {
      expect(backdropFor(c, true)).toEqual({ bg: "rgb(0 0 0)", fg: "rgb(242 242 242)", dark: true });
    }
  });

  it("gives the inverted shading in night reading, with ink that reads on it", () => {
    expect(backdropFor(BLUE, true)).toEqual({ bg: "rgb(14 25 43)", fg: "rgb(242 242 242)", dark: true });
    // A dark box of the original turns light, with dark ink.
    const navy = backdropFor(NAVY, true)!;
    expect(navy.dark).toBe(false);
    expect(navy.fg).toBe("rgb(22 22 22)");
  });

  it("is as backdropOf by day", () => {
    expect(backdropFor(BLUE)).toEqual(backdropOf(many(BLUE, 20)));
    expect(backdropOf(many(BLUE, 20), [], true)).toEqual(backdropFor(BLUE, true));
  });
});

describe("colorAt", () => {
  it("is the page's colour under a box, before any filter, and null on white", () => {
    expect(colorAt(page(100, 80, [[20, 20, 60, 30, BLUE]]), { x: 20, y: 20, w: 60, h: 30 })).toEqual(BLUE);
    expect(colorAt(page(100, 80), { x: 20, y: 20, w: 60, h: 30 })).toBeNull();
  });

  it("gives backdropAt its colour, inverted in night reading", () => {
    const img = page(100, 80, [[20, 20, 60, 30, BLUE]]);
    expect(backdropAt(img, { x: 20, y: 20, w: 60, h: 30 }, true)?.bg).toBe("rgb(14 25 43)");
    expect(backdropAt(page(100, 80), { x: 20, y: 20, w: 60, h: 30 }, true)?.bg).toBe("rgb(0 0 0)");
  });
});

/** The shaded frame round the title and abstract of a paper's first page
 * (Guava, arXiv 2606.18363), and lines of text set in it (#136). */
const FRAME: RGB = [243, 246, 244];
/** Grey edges of glyphs, as anti-aliasing draws them, which split the votes. */
const EDGES: RGB[] = [[90, 90, 90], [150, 152, 151], [200, 202, 201]];

/** text paints n lines of glyphs from x,y across w: each an ink stem with
 * an anti-aliased column on each side, every other one as tall as the line
 * (capitals, ascenders), the rest from 0.3 of it down (x-height). The first
 * glyph starts at x, and the last ends near x + w: justified. */
function text(x: number, y: number, w: number, n: number, size: number, lead: number, stem: number, gap: number): [number, number, number, number, RGB][] {
  const out: [number, number, number, number, RGB][] = [];
  for (let l = 0; l < n; l++)
    for (let gx = x, k = 0; gx + stem + 2 <= x + w; gx += stem + 2 + gap, k++) {
      const tall = k % 2 === 0;
      const top = y + l * lead + (tall ? 0 : Math.round(size * 0.3));
      const h = Math.round(size * (tall ? 1 : 0.7));
      out.push([gx, top, 1, h, EDGES[k % 3]!], [gx + 1, top, stem, h, BLACK], [gx + 1 + stem, top, 1, h, EDGES[(k + 1) % 3]!]);
    }
  return out;
}

describe("colorAt in a shaded frame", () => {
  it("finds the frame under a large title, two lines of bold glyphs", () => {
    const box = { x: 40, y: 30, w: 200, h: 40 };
    const img = page(300, 120, [[20, 10, 260, 100, FRAME], ...text(40, 30, 200, 2, 18, 22, 3, 4)]);
    expect(colorAt(img, box)).toEqual(FRAME);
    // At night, the frame as the page's filter draws it, with light ink.
    expect(backdropAt(img, box, true)).toEqual(backdropFor(FRAME, true));
    expect(backdropAt(img, box, true)?.dark).toBe(true);
  });

  it("finds the frame under a justified paragraph, glyphs at both ends of every line", () => {
    const box = { x: 40, y: 30, w: 200, h: 58 };
    const img = page(300, 120, [[20, 10, 260, 100, FRAME], ...text(40, 30, 200, 5, 10, 12, 1, 2)]);
    expect(colorAt(img, box)).toEqual(FRAME);
  });

  it("finds the frame under a box that fits it tightly, white paper just outside", () => {
    // The frame one pixel round the box: the samples outside are all white,
    // and the frame is the most of those inside, short of half.
    const box = { x: 40, y: 40, w: 120, h: 58 };
    const img = page(200, 140, [[39, 39, 122, 60, FRAME], ...text(40, 40, 120, 5, 10, 12, 1, 1)]);
    const { inside, outside } = sampleBox(img, box);
    expect(dominant(inside)).toMatchObject({ color: FRAME });
    expect(dominant(inside)!.share).toBeLessThan(0.5);
    expect(outside.every((c) => c.every((v) => v === 255))).toBe(true);
    expect(colorAt(img, box)).toEqual(FRAME);
  });

  it("finds the frame under a large title that fits it tightly", () => {
    const box = { x: 40, y: 40, w: 120, h: 40 };
    const img = page(200, 120, [[39, 39, 122, 42, FRAME], ...text(40, 40, 120, 2, 18, 22, 3, 1)]);
    expect(colorAt(img, box)).toEqual(FRAME);
  });

  it("keeps a paragraph on white paper just below the frame white", () => {
    // The frame ends a pixel above the box: the samples above it are in it.
    const box = { x: 40, y: 60, w: 200, h: 58 };
    const img = page(300, 140, [[20, 10, 260, 49, FRAME], ...text(40, 60, 200, 5, 10, 12, 1, 1)]);
    expect(colorAt(img, box)).toBeNull();
    expect(backdropAt(img, box, true)?.bg).toBe("rgb(0 0 0)");
  });

  it("keeps a dense paragraph on white paper white", () => {
    const box = { x: 40, y: 40, w: 120, h: 58 };
    expect(colorAt(page(200, 140, text(40, 40, 120, 5, 10, 12, 1, 1)), box)).toBeNull();
  });
});

describe("nightInk", () => {
  it("keeps a light colour as the inverted page has it, and lightens a dark one to read, its hue kept", () => {
    expect(nightInk([0xc0, 0, 0])).toEqual(nightColor([0xc0, 0, 0]));
    const g = nightInk([0x7a, 0xa0, 0x44]);
    expect(luminance(g)).toBeGreaterThanOrEqual(0.3);
    expect(luminance(g)).toBeLessThan(0.32);
    expect(g[1]).toBeGreaterThan(g[0]);
    expect(g[0]).toBeGreaterThan(g[2]);
  });
});
