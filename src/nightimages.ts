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
import { clamp, type Rect } from "./geom";
import { yieldGpu } from "./pagepixels";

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
/** How long scrolling must stay still before probing image pixels (staggered
 * slightly after Overlay's backdrop sampling so GPU readbacks do not collide). */
const SCROLL_IDLE_MS = 200;
/** Short coalesce delay when no scrolling happened recently. */
const SETTLE_MS = 50;

/** imageBoxes reads pdf.js's image coordinates (three corners of each
 * image's parallelogram, x and y as fractions of the page canvas) as the
 * boxes around them, cut to the page; those left empty are left out. */
export function imageBoxes(coords: ArrayLike<number>): Rect[] {
  const out: Rect[] = [];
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
export function worthKeeping(b: Rect): boolean {
  return b.w >= MIN_SIDE && b.h >= MIN_SIDE && b.w * b.h <= MAX_AREA;
}

/** photoLikeSlice tells whether a sub-rectangle [x0, x0+w) × [0, h) of a
 * pixel strip looks like a photo rather than a drawing on white paper. */
export function photoLikeSlice(img: Pixels, x0: number, w: number, h: number): boolean {
  const n = w * h;
  if (!n || x0 < 0 || x0 + w > img.width || h > img.height) return false;
  let paper = 0;
  for (let y = 0; y < h; y++) {
    const row = y * img.width;
    for (let x = 0; x < w; x++) {
      const i = (row + x0 + x) * 4;
      const r = img.data[i]!;
      const g = img.data[i + 1]!;
      const b = img.data[i + 2]!;
      const lo = Math.min(r, g, b);
      if (lo >= PAPER_FROM && Math.max(r, g, b) - lo <= PAPER_SPREAD) paper++;
    }
  }
  return paper / n <= MAX_PAPER;
}

/** photoLike tells, from an image's pixels, whether it is a photo, kept in
 * its colours at night, rather than a drawing on white paper. */
export function photoLike(img: Pixels): boolean {
  return photoLikeSlice(img, 0, img.width, img.height);
}

/** pixelRect is a box's rectangle in whole pixels of a canvas w × h, at
 * least one pixel each way, inside the canvas. */
export function pixelRect(b: Rect, w: number, h: number): Rect {
  const x = clamp(Math.round(b.x * w), 0, w - 1);
  const y = clamp(Math.round(b.y * h), 0, h - 1);
  const x2 = clamp(Math.round((b.x + b.w) * w), x + 1, w);
  const y2 = clamp(Math.round((b.y + b.h) * h), y + 1, h);
  return { x, y, w: x2 - x, h: y2 - y };
}

const LAYER = "night-images";

interface KeepJob {
  cancel: () => void;
  canvas: HTMLCanvasElement;
  coords: ArrayLike<number>;
  cancelled: boolean;
}

interface ScrollState {
  lastScrollAt: number;
  listeners: Set<() => void>;
}

const jobs = new WeakMap<HTMLElement, KeepJob>();
const scrollStates = new WeakMap<HTMLElement, ScrollState>();

function scrollStateOf(div: HTMLElement): ScrollState | null {
  const scroller = div.closest?.<HTMLElement>(".pdf-container");
  if (!scroller) return null;
  let st = scrollStates.get(scroller);
  if (!st) {
    const created: ScrollState = { lastScrollAt: -Infinity, listeners: new Set() };
    scroller.addEventListener(
      "scroll",
      () => {
        created.lastScrollAt = performance.now();
        for (const fn of [...created.listeners]) fn();
      },
      { passive: true },
    );
    scrollStates.set(scroller, created);
    st = created;
  }
  return st;
}

/** probePhotos downscales all candidate image boxes on a page onto a single
 * tiny GPU-backed strip canvas (no willReadFrequently), yields so the GPU
 * finishes off the main thread, and reads back that tiny strip once. */
async function probePhotos(
  src: HTMLCanvasElement,
  rects: readonly Rect[],
  signal: AbortSignal,
): Promise<boolean[] | null> {
  if (!rects.length) return [];
  const sizes = rects.map((r) => {
    const k = Math.min(1, PROBE_SIDE / Math.max(r.w, r.h));
    return { pw: Math.max(1, Math.round(r.w * k)), ph: Math.max(1, Math.round(r.h * k)) };
  });
  const totalW = sizes.reduce((sum, s) => sum + s.pw, 0);
  const maxH = Math.max(...sizes.map((s) => s.ph));
  let tmp: HTMLCanvasElement | null = null;
  try {
    tmp = document.createElement("canvas");
    tmp.width = totalW;
    tmp.height = maxH;
    // Omit willReadFrequently so drawImage from the full page canvas stays on GPU.
    const ctx = tmp.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, totalW, maxH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    let ox = 0;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i]!;
      const { pw, ph } = sizes[i]!;
      ctx.drawImage(src, r.x, r.y, r.w, r.h, ox, 0, pw, ph);
      ox += pw;
    }
    if (!(await yieldGpu(undefined, signal))) return null;
    const strip = ctx.getImageData(0, 0, totalW, maxH);
    const out: boolean[] = [];
    ox = 0;
    for (const { pw, ph } of sizes) {
      out.push(photoLikeSlice(strip, ox, pw, ph));
      ox += pw;
    }
    return out;
  } catch {
    return null;
  } finally {
    if (tmp) {
      tmp.width = 0;
      tmp.height = 0;
    }
  }
}

/** keepImages lays the photos of a page, in their own colours, over its
 * inverted canvas, from the canvas as just drawn; or takes them away, when
 * on is false or the page's images are not known. Probing is deferred until
 * scrolling settles and runs via a tiny GPU intermediate strip so it never
 * blocks the main thread on a full-canvas readback. */
export function keepImages(div: HTMLElement, coords: ArrayLike<number> | null, on: boolean) {
  const wrapper = div.querySelector<HTMLElement>(":scope > .canvasWrapper");
  const prev = jobs.get(div);
  if (!on || !coords?.length || !wrapper) {
    prev?.cancel();
    jobs.delete(div);
    const old = wrapper?.querySelector<HTMLElement>(`:scope > .${LAYER}`);
    old?.querySelectorAll<HTMLCanvasElement>("canvas").forEach((c) => (c.width = c.height = 0));
    old?.remove();
    return;
  }
  const src = wrapper.querySelector<HTMLCanvasElement>(":scope > canvas:not(.detailView):not(.peek-canvas):not(.peek-detail-canvas)");
  if (!src?.width || !src.height) {
    prev?.cancel();
    jobs.delete(div);
    const old = wrapper.querySelector<HTMLElement>(`:scope > .${LAYER}`);
    old?.querySelectorAll<HTMLCanvasElement>("canvas").forEach((c) => (c.width = c.height = 0));
    old?.remove();
    return;
  }
  if (prev && !prev.cancelled && prev.canvas === src && prev.coords === coords) return;
  prev?.cancel();
  const old = wrapper.querySelector<HTMLElement>(`:scope > .${LAYER}`);
  old?.querySelectorAll<HTMLCanvasElement>("canvas").forEach((c) => (c.width = c.height = 0));
  old?.remove();

  const W = src.width;
  const H = src.height;
  const rects = imageBoxes(coords).filter(worthKeeping).map((b) => pixelRect(b, W, H));
  if (!rects.length) {
    jobs.delete(div);
    return;
  }

  const scroll = scrollStateOf(div);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ac: AbortController | null = null;
  const job: KeepJob = {
    canvas: src,
    coords,
    cancelled: false,
    cancel: () => {
      job.cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      ac?.abort();
      ac = null;
      scroll?.listeners.delete(onScroll);
    },
  };
  jobs.set(div, job);

  const schedule = () => {
    if (job.cancelled) return;
    if (timer !== undefined) clearTimeout(timer);
    const since = scroll ? performance.now() - scroll.lastScrollAt : Infinity;
    const delay = since < SCROLL_IDLE_MS ? Math.max(0, SCROLL_IDLE_MS - since) : SETTLE_MS;
    timer = setTimeout(() => {
      timer = undefined;
      if (job.cancelled) return;
      if (scroll && performance.now() - scroll.lastScrollAt < SCROLL_IDLE_MS) {
        schedule();
        return;
      }
      void runProbe();
    }, delay);
  };

  const onScroll = () => {
    if (job.cancelled) return;
    if (ac) {
      ac.abort();
      ac = null;
    }
    schedule();
  };

  const runProbe = async () => {
    if (job.cancelled || !wrapper.isConnected || !src.isConnected || src.width !== W || src.height !== H) {
      scroll?.listeners.delete(onScroll);
      return;
    }
    const cur = new AbortController();
    ac = cur;
    const kept = await probePhotos(src, rects, cur.signal);
    if (ac === cur) ac = null;
    if (job.cancelled) return;
    if (cur.signal.aborted) {
      // Scroll resumed mid-yield: reschedule once scrolling settles.
      schedule();
      return;
    }
    scroll?.listeners.delete(onScroll);
    if (!kept || !wrapper.isConnected || !src.isConnected || src.width !== W || src.height !== H) return;
    const old = wrapper.querySelector<HTMLElement>(`:scope > .${LAYER}`);
    old?.querySelectorAll<HTMLCanvasElement>("canvas").forEach((c) => (c.width = c.height = 0));
    old?.remove();
    const layer = document.createElement("div");
    layer.className = LAYER;
    layer.setAttribute("aria-hidden", "true");
    const pc = (v: number, of: number) => `${(v / of) * 100}%`;
    for (let i = 0; i < rects.length; i++) {
      if (!kept[i]) continue;
      const r = rects[i]!;
      const c = document.createElement("canvas");
      c.width = r.w;
      c.height = r.h;
      const ctx = c.getContext("2d");
      if (!ctx) {
        c.width = c.height = 0;
        continue;
      }
      ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      Object.assign(c.style, { left: pc(r.x, W), top: pc(r.y, H), width: pc(r.w, W), height: pc(r.h, H) });
      layer.appendChild(c);
    }
    if (layer.childElementCount) wrapper.appendChild(layer);
  };

  scroll?.listeners.add(onScroll);
  schedule();
}
