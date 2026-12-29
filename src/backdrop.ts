// The colour a translation is set on: the page's own, under its paragraph,
// read from the pixels pdf.js drew. A theorem box, an algorithm box or a
// shaded table row is shaded in the original; a white block over it would
// be a patch. Pure logic: the pixels come in, a colour goes out.

import { clamp, type Rect } from "./geom.ts";

export type RGB = readonly [number, number, number];

/** parseHex reads a "#rrggbb" CSS colour as RGB (0 to 255), or null. */
export function parseHex(hex: string): RGB | null {
  const v = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!v) return null;
  return [parseInt(v[1]!, 16), parseInt(v[2]!, 16), parseInt(v[3]!, 16)];
}

/** plainInk reports whether a colour is the text's own ink, which the
 * translation's stands for: black or close to it (a dark grey, a very dark
 * blue), white or close to it (text on a dark box), or none known. */
export function plainInk(c: string): boolean {
  if (!/^#[0-9a-f]{6}$/i.test(c)) return true;
  const v = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const hi = Math.max(...v);
  const lo = Math.min(...v);
  return (hi <= 0x40 && hi - lo <= 0x20) || lo >= 0xf0;
}

/** Pixels as ImageData has them: RGBA bytes, row by row. */
export interface Pixels {
  data: ArrayLike<number>;
  width: number;
  height: number;
}

/** What a translation is set on, as CSS colours. */
export interface Backdrop {
  bg: string;
  fg: string;
  /** The background is dark: light ink, and links lighter than the blue
   * that reads on white. */
  dark: boolean;
}

/** The ink on a light background (the one .tr-block has by default), and
 * on a dark one. */
const DARK_INK: RGB = [0x16, 0x16, 0x16];
const WHITE: RGB = [255, 255, 255];
const LIGHT_INK: RGB = [0xf2, 0xf2, 0xf2];
/** A colour whose every channel is at least this is white: the page's
 * paper, with the white of an anti-aliased edge. */
const WHITE_FROM = 252;
/** Colours within this of each other, per channel, in 8 levels (a shift
 * by 3 bits), vote together: JPEG noise and gradients in a shading. */
const LEVELS_SHIFT = 3;
/** The share of the samples the winning colour needs to count as the
 * background: a box edge crossed by text is mostly background; a box over
 * a figure is not. */
const MIN_SHARE = 0.35;
/** The share the samples inside the box need to be believed without those
 * just outside it. */
const SURE_SHARE = 0.5;
/** The share of white the samples inside a box need for the white just
 * outside it to count (pickColor): a rounded corner of a shading the box
 * fits may show a little. */
const WHITE_INSIDE = 0.1;
/** Samples are taken at most this far apart along an edge. */
const EDGE_STEP = 6;
const EDGE_MIN = 3;
const EDGE_MAX = 24;
/** How far, in pixels, inside and outside the box's edge to sample. */
const INSET = 1.5;
const OUTSET = 2.5;

const lin = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** luminance is the relative luminance of a colour, 0 (black) to 1 (white). */
export function luminance([r, g, b]: RGB): number {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** contrast is the WCAG contrast ratio of two colours, 1 to 21. */
export function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const css = ([r, g, b]: RGB) => `rgb(${r} ${g} ${b})`;

/** isWhite tells a colour is the page's white paper. */
const isWhite = (c: RGB) => c.every((v) => v >= WHITE_FROM);

/** dominant returns the colour most samples are near, the mean of those
 * samples, and their share of all; the lighter one if two tie, as the
 * text on a page is darker than what it is set on. */
export function dominant(samples: readonly RGB[]): { color: RGB; share: number } | null {
  if (!samples.length) return null;
  const votes = new Map<number, { n: number; sum: [number, number, number] }>();
  for (const s of samples) {
    const key = ((s[0] >> LEVELS_SHIFT) << 16) | ((s[1] >> LEVELS_SHIFT) << 8) | (s[2] >> LEVELS_SHIFT);
    const v = votes.get(key) ?? { n: 0, sum: [0, 0, 0] };
    v.n++;
    v.sum[0] += s[0];
    v.sum[1] += s[1];
    v.sum[2] += s[2];
    votes.set(key, v);
  }
  let best: { n: number; sum: [number, number, number] } | undefined;
  let bestColor: RGB = [255, 255, 255];
  for (const v of votes.values()) {
    const color: RGB = [Math.round(v.sum[0] / v.n), Math.round(v.sum[1] / v.n), Math.round(v.sum[2] / v.n)];
    if (!best || v.n > best.n || (v.n === best.n && luminance(color) > luminance(bestColor))) {
      best = v;
      bestColor = color;
    }
  }
  return { color: bestColor, share: best!.n / samples.length };
}

/** pickColor finds the background of a box from pixels just inside its
 * edge, and, if those are no clear answer (text along the edge, a figure),
 * with those just outside it. It is null when there is none to be sure of.
 * The white paper just outside a box with next to no white inside it is
 * left out: the box is not on it, but fits a shading tightly, which the
 * paper is around (a title or an abstract in a shaded frame); it would
 * outvote the shading, which the text inside splits the votes of. */
export function pickColor(inside: readonly RGB[], outside: readonly RGB[] = []): RGB | null {
  const a = dominant(inside);
  if (a && a.share >= SURE_SHARE) return a.color;
  const paper = inside.filter(isWhite).length >= inside.length * WHITE_INSIDE;
  const b = dominant([...inside, ...(paper ? outside : outside.filter((c) => !isWhite(c)))]);
  return b && b.share >= MIN_SHARE ? b.color : null;
}

/** inkFor chooses the text colour with the better contrast on a background:
 * the default dark ink on a light one, a light ink on a dark one. */
export function inkFor(bg: RGB): { ink: RGB; dark: boolean } {
  const dark = contrast(bg, LIGHT_INK) > contrast(bg, DARK_INK);
  return dark ? { ink: LIGHT_INK, dark } : { ink: DARK_INK, dark };
}

/** The hue-rotate(180deg) of CSS (Filter Effects 1, feColorMatrix
 * hueRotate at cos = -1, sin = 0): rows of 2L - I, L the luminance rows
 * 0.213 0.715 0.072. It keeps greys grey and turns hues half way round. */
const HUE_180: readonly RGB[] = [
  [-0.574, 1.43, 0.144],
  [0.426, 0.43, 0.144],
  [0.426, 1.43, -0.856],
];

/** nightColor is what a colour of the page looks like in night reading
 * (#81), under the page canvas's filter: invert(1) hue-rotate(180deg),
 * which CSS applies in sRGB, clamping after the matrix. White paper turns
 * black, black ink white, and hues stay what they were: a blue box turns
 * dark blue, not orange. */
export function nightColor([r, g, b]: RGB): RGB {
  const inv = [255 - r, 255 - g, 255 - b] as const;
  const row = (m: RGB) => Math.round(clamp(m[0] * inv[0] + m[1] * inv[1] + m[2] * inv[2], 0, 255));
  return [row(HUE_180[0]!), row(HUE_180[1]!), row(HUE_180[2]!)];
}

/** The least luminance a coloured word of a translation has at night: a
 * dark green or blue inverted on a page drawn dark reads poorly, and a
 * translation is to be read. Against black, it is a contrast of 7. */
const NIGHT_INK_LUMINANCE = 0.3;

/** nightInk is the colour a coloured word of a translation is set in at
 * night: as the page's canvas draws it (nightColor), its hue kept, and
 * lightened towards white as far as it takes to read on the dark page
 * (NIGHT_INK_LUMINANCE). */
export function nightInk(c: RGB): RGB {
  const n = nightColor(c);
  if (luminance(n) >= NIGHT_INK_LUMINANCE) return n;
  const mix = (t: number): RGB => [0, 1, 2].map((i) => Math.round(n[i]! + t * (255 - n[i]!))) as unknown as RGB;
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 16; k++) {
    const t = (lo + hi) / 2;
    if (luminance(mix(t)) >= NIGHT_INK_LUMINANCE) hi = t;
    else lo = t;
  }
  return mix(hi);
}

/** backdropFor is what a translation is set on over a colour of the page
 * (null: white paper, or none to be sure of). By day white paper gives
 * null, which the style already has; in night reading the page is drawn
 * inverted (nightColor), and so is the colour: white paper turns black,
 * with light ink, and never null. */
export function backdropFor(c: RGB | null, night = false): Backdrop | null {
  if (!c || isWhite(c)) {
    if (!night) return null;
    c = WHITE;
  }
  const bg = night ? nightColor(c) : c;
  const { ink, dark } = inkFor(bg);
  return { bg: css(bg), fg: css(ink), dark };
}

/** backdropOf is what a translation is set on over the given pixels, or,
 * by day, null for white paper, which the style already has. */
export function backdropOf(inside: readonly RGB[], outside: readonly RGB[] = [], night = false): Backdrop | null {
  return backdropFor(pickColor(inside, outside), night);
}

/** edgePoints lists points along the rectangle that is box grown by d on
 * each side (inward if d < 0), at most EDGE_STEP apart, corners included. */
function edgePoints(box: Rect, d: number): [number, number][] {
  const x0 = box.x - d;
  const y0 = box.y - d;
  const w = box.w + 2 * d;
  const h = box.h + 2 * d;
  if (w <= 0 || h <= 0) return [];
  const along = (len: number) => Math.min(EDGE_MAX, Math.max(EDGE_MIN, Math.ceil(len / EDGE_STEP)));
  const pts: [number, number][] = [];
  const nx = along(w);
  for (let i = 0; i <= nx; i++) {
    const x = x0 + (w * i) / nx;
    pts.push([x, y0], [x, y0 + h]);
  }
  const ny = along(h);
  for (let i = 1; i < ny; i++) {
    const y = y0 + (h * i) / ny;
    pts.push([x0, y], [x0 + w, y]);
  }
  return pts;
}

/** sampleBox reads the pixels just inside and just outside the edge of a
 * box, in the pixels' own units; points off the image are left out. */
export function sampleBox(img: Pixels, box: Rect): { inside: RGB[]; outside: RGB[] } {
  const read = (pts: [number, number][]) => {
    const out: RGB[] = [];
    for (const [px, py] of pts) {
      const x = Math.floor(px);
      const y = Math.floor(py);
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const i = (y * img.width + x) * 4;
      const a = img.data[i + 3]! / 255;
      // Over white paper, as pdf.js draws it.
      const over = (v: number) => Math.round(v * a + 255 * (1 - a));
      out.push([over(img.data[i]!), over(img.data[i + 1]!), over(img.data[i + 2]!)]);
    }
    return out;
  };
  // A box too small to be inset by the full amount is sampled at its middle.
  const inset = Math.min(INSET, Math.max(0, Math.min(box.w, box.h) / 2 - 0.01));
  return { inside: read(edgePoints(box, -inset)), outside: read(edgePoints(box, OUTSET)) };
}

/** colorAt is the colour of the page under a box, from its pixels as
 * pdf.js drew them (before any filter), or null for white paper or none to
 * be sure of. */
export function colorAt(img: Pixels, box: Rect): RGB | null {
  const { inside, outside } = sampleBox(img, box);
  const c = pickColor(inside, outside);
  return c && !isWhite(c) ? c : null;
}

/** backdropAt is the backdrop of a box over a page's pixels, or null. */
export function backdropAt(img: Pixels, box: Rect, night = false): Backdrop | null {
  return backdropFor(colorAt(img, box), night);
}
