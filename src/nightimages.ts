// Photos in their own colours at night (#81, "图片保持原色"). The page's
// canvas is inverted as a whole by CSS (.night in style.css); pdf.js can't
// draw an image apart from the rest, but it tells where it drew each one
// (imageCoordinates, recorded on a page's first render). The photos among
// them are copied from the canvas, which holds the colours as drawn, before
// the filter, onto small canvases laid over the inverted one, under the
// text layer: selection, find highlights, links and the translations stay
// on top. Which images are photos is a guess from their pixels: a figure,
// a plot or a formula set on white paper is mostly white, and is inverted
// with the page; a scanned page covers most of it, and is too.
import type { Pixels } from "./backdrop";

/** An image's box, in fractions of the page as shown (0 to 1). */
export interface ImageBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An image covering more of the page than this is the page, scanned. */
const MAX_AREA = 0.6;
/** An image smaller than this, in fractions of the page, either way, is a
 * mark (a bullet, a rule), not worth a canvas. */
const MIN_SIDE = 0.02;
/** A pixel is the paper an image is set on when every channel is at least
 * this, and the channels are this close. */
const PAPER_FROM = 228;
const PAPER_SPREAD = 24;
/** An image more of whose pixels than this are paper is a drawing on white
 * paper, inverted with the page. */
const MAX_PAPER = 0.4;
/** Images are judged from a copy at most this many pixels a side. */
const PROBE_SIDE = 48;

/** imageBoxes reads pdf.js's image coordinates (three corners of each
 * image's parallelogram, x and y as fractions of the page canvas) as the
 * boxes around them, cut to the page; those left empty are left out. */
export function imageBoxes(coords: ArrayLike<number>): ImageBox[] {
  const out: ImageBox[] = [];
  for (let i = 0; i + 5 < coords.length; i += 6) {
    const at = (k: number) => coords[i + k]!;
    const [x1, y1, x2, y2, x3, y3] = [at(0), at(1), at(2), at(3), at(4), at(5)];
    // The fourth corner is opposite the first.
    const xs = [x1, x2, x3, x2 + x3 - x1];
    const ys = [y1, y2, y3, y2 + y3 - y1];
    if (![...xs, ...ys].every(Number.isFinite)) continue;
    const x0 = Math.max(0, Math.min(...xs));
    const y0 = Math.max(0, Math.min(...ys));
    const w = Math.min(1, Math.max(...xs)) - x0;
    const h = Math.min(1, Math.max(...ys)) - y0;
    if (w > 0 && h > 0) out.push({ x: x0, y: y0, w, h });
  }
  return out;
}

/** worthKeeping tells whether an image's box may hold a photo: neither a
 * mark too small to matter nor most of the page (a scan). */
export function worthKeeping(b: ImageBox): boolean {
  return b.w >= MIN_SIDE && b.h >= MIN_SIDE && b.w * b.h <= MAX_AREA;
}

/** photoLike tells, from an image's pixels, whether it is a photo, kept in
 * its colours at night, rather than a drawing on white paper. */
export function photoLike(img: Pixels): boolean {
  const n = img.width * img.height;
  if (!n) return false;
  let paper = 0;
  for (let i = 0; i < n; i++) {
    const r = img.data[i * 4]!;
    const g = img.data[i * 4 + 1]!;
    const b = img.data[i * 4 + 2]!;
    const lo = Math.min(r, g, b);
    if (lo >= PAPER_FROM && Math.max(r, g, b) - lo <= PAPER_SPREAD) paper++;
  }
  return paper / n <= MAX_PAPER;
}

/** pixelRect is a box's rectangle in whole pixels of a canvas w × h, at
 * least one pixel each way, inside the canvas. */
export function pixelRect(b: ImageBox, w: number, h: number): { x: number; y: number; w: number; h: number } {
  const x = Math.min(w - 1, Math.max(0, Math.round(b.x * w)));
  const y = Math.min(h - 1, Math.max(0, Math.round(b.y * h)));
  const x2 = Math.min(w, Math.max(x + 1, Math.round((b.x + b.w) * w)));
  const y2 = Math.min(h, Math.max(y + 1, Math.round((b.y + b.h) * h)));
  return { x, y, w: x2 - x, h: y2 - y };
}

const LAYER = "night-images";
let probe: HTMLCanvasElement | null = null;

/** judge reads a small copy of a rectangle of the canvas, to tell whether
 * it is a photo; one that cannot be read is not kept. */
function judge(src: HTMLCanvasElement, r: { x: number; y: number; w: number; h: number }): boolean {
  try {
    const k = Math.min(1, PROBE_SIDE / Math.max(r.w, r.h));
    const pw = Math.max(1, Math.round(r.w * k));
    const ph = Math.max(1, Math.round(r.h * k));
    probe ??= document.createElement("canvas");
    if (probe.width !== pw) probe.width = pw;
    if (probe.height !== ph) probe.height = ph;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (!ctx) return false;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, pw, ph);
    ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, pw, ph);
    return photoLike(ctx.getImageData(0, 0, pw, ph));
  } catch {
    return false;
  }
}

/** keepImages lays the photos of a page, in their own colours, over its
 * inverted canvas, from the canvas as just drawn; or takes them away, when
 * on is false or the page's images are not known. It runs again whenever
 * the canvas is drawn again. */
export function keepImages(div: HTMLElement, coords: ArrayLike<number> | null, on: boolean) {
  const wrapper = div.querySelector<HTMLElement>(":scope > .canvasWrapper");
  wrapper?.querySelector(`:scope > .${LAYER}`)?.remove();
  if (!on || !coords?.length || !wrapper) return;
  const src = wrapper.querySelector<HTMLCanvasElement>(":scope > canvas:not(.detailView):not(.peek-canvas):not(.peek-detail-canvas)");
  if (!src?.width || !src.height) return;
  const W = src.width;
  const H = src.height;
  const layer = document.createElement("div");
  layer.className = LAYER;
  layer.setAttribute("aria-hidden", "true");
  for (const b of imageBoxes(coords)) {
    if (!worthKeeping(b)) continue;
    const r = pixelRect(b, W, H);
    if (!judge(src, r)) continue;
    const c = document.createElement("canvas");
    c.width = r.w;
    c.height = r.h;
    const ctx = c.getContext("2d");
    if (!ctx) continue;
    ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    const pc = (v: number, of: number) => `${(v / of) * 100}%`;
    Object.assign(c.style, { left: pc(r.x, W), top: pc(r.y, H), width: pc(r.w, W), height: pc(r.h, H) });
    layer.appendChild(c);
  }
  if (layer.childElementCount) wrapper.appendChild(layer);
}
