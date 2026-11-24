// Pure 2D geometry, affine matrix, and range-clamping primitives shared by
// layout, stripping, export, backdrop sampling, and reader views.

/** A box in top-left units. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Axis-aligned bounds [x0, x1] × [y0, y1]. */
interface Bounds {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** clamp restricts v to [lo, hi]; when hi < lo it returns lo. */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** inRect reports whether (x, y) lies inside r grown by pad on each side. */
export function inRect(r: Rect, x: number, y: number, pad = 0): boolean {
  return x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
}

/** mul multiplies two 6-element PDF/CSS 2D affine transforms (m ∘ n). */
export function mul(m: readonly number[], n: readonly number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
}

/** apply transforms point (x, y) by a 6-element affine matrix m. */
export function apply(m: readonly number[], x: number, y: number): [number, number] {
  return [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!];
}

/** boxOf transforms the axis-aligned box [x0, x1] × [y0, y1] by m and returns
 * its transformed axis-aligned bounds. */
export function boxOf(m: readonly number[], x0: number, y0: number, x1: number, y1: number): Bounds {
  const [ax, ay] = apply(m, x0, y0);
  const [bx, by] = apply(m, x1, y0);
  const [cx, cy] = apply(m, x0, y1);
  const [dx, dy] = apply(m, x1, y1);
  return {
    x0: Math.min(ax, bx, cx, dx),
    x1: Math.max(ax, bx, cx, dx),
    y0: Math.min(ay, by, cy, dy),
    y1: Math.max(ay, by, cy, dy),
  };
}

/** intersectClip narrows clip c to b, or returns b when c is null. */
export function intersectClip(c: Bounds | null, b: Bounds): Bounds {
  return c
    ? { x0: Math.max(c.x0, b.x0), x1: Math.min(c.x1, b.x1), y0: Math.max(c.y0, b.y0), y1: Math.min(c.y1, b.y1) }
    : b;
}

/** DrawOPS tags in pdf.js's constructPath data buffer. */
const DRAW_MOVE = 0;
const DRAW_LINE = 1;
const DRAW_CURVE = 2;
const DRAW_QUAD = 3;
const DRAW_CLOSE = 4;

/** pathBounds gives the bounds [x0, y0, x1, y1] of a pdf.js constructPath
 * data buffer (curves by their control points), or null if it has no points. */
export function pathBounds(d: ArrayLike<number>): [number, number, number, number] | null {
  let b: [number, number, number, number] | null = null;
  const pt = (x: number, y: number) => {
    if (!b) b = [x, y, x, y];
    else {
      b[0] = Math.min(b[0], x);
      b[1] = Math.min(b[1], y);
      b[2] = Math.max(b[2], x);
      b[3] = Math.max(b[3], y);
    }
  };
  for (let k = 0; k < d.length; ) {
    const tag = d[k++]!;
    const pts =
      tag === DRAW_MOVE || tag === DRAW_LINE
        ? 1
        : tag === DRAW_CURVE
          ? 3
          : tag === DRAW_QUAD
            ? 2
            : tag === DRAW_CLOSE
              ? 0
              : -1;
    if (pts < 0) break;
    for (let j = 0; j < pts; j++, k += 2) pt(d[k]!, d[k + 1]!);
  }
  return b;
}
