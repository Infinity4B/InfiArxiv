// The pixels of a page pdf.js drew, downscaled on a GPU intermediate canvas
// and read back asynchronously so the main thread never stalls on a full-size
// GPU-to-CPU readback.

/** The most pixels read: a poster-sized page is read smaller. */
const MAX_PIXELS = 1_500_000;

/** How long to let the GPU process finish a queued downscale blit before
 * reading back the small intermediate canvas. */
export const GPU_SETTLE_MS = 50;

export interface PagePixels {
  img: ImageData;
  /** Pixels per unit of the page. */
  k: number;
}

/** A box on the screen, as getBoundingClientRect gives it. */
export interface ScreenBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** coversPage tells whether a canvas, at box c on the screen, is drawn over
 * the whole of a page, at box page: pdf.js's own canvas of the page is; a
 * detail view, which it draws over the part of a page zoomed far in that
 * shows, is not, unless that part is all of it. Off by a pixel, or a
 * hundredth of the page's width, is still over it: the boxes are rounded. */
export function coversPage(c: ScreenBox, page: ScreenBox): boolean {
  const slack = Math.max(1, (page.right - page.left) * 0.01);
  const near = (a: number, b: number) => Math.abs(a - b) <= slack;
  return near(c.left, page.left) && near(c.top, page.top) && near(c.right, page.right) && near(c.bottom, page.bottom);
}

/** pixelSize computes the target pixel dimensions for reading a page of size
 * w × h (in page units), capped at MAX_PIXELS. */
export function pixelSize(w: number, h: number): { width: number; height: number; k: number } | null {
  if (!(w > 0 && h > 0)) return null;
  const k = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
  const width = Math.max(1, Math.round(w * k));
  const height = Math.max(1, Math.round(h * k));
  return { width, height, k: width / w };
}

/** yieldGpu yields across an animation frame (when available) and a short
 * timer so the GPU process can finish queued 2D canvas blits off the main
 * thread before a small getImageData readback. Returns false if aborted. */
export function yieldGpu(ms = GPU_SETTLE_MS, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rafId = 0;
    const finish = (ok: boolean) => {
      if (timer !== undefined) clearTimeout(timer);
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    const startTimer = () => {
      if (signal?.aborted) return finish(false);
      if (ms <= 0) return finish(true);
      timer = setTimeout(() => finish(!signal?.aborted), ms);
    };
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        startTimer();
      });
    } else {
      startTimer();
    }
  });
}

/** readPagePixels downscales a page's GPU canvas onto a fresh small GPU-backed
 * intermediate canvas (without willReadFrequently), yields so the GPU finishes
 * the blit off the main thread, and then reads back only the small surface.
 * Releasing the temporary canvas immediately avoids WebKit demoting a reused
 * canvas to CPU after getImageData. Returns null if aborted, empty, or tainted. */
export async function readPagePixels(
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  opts?: { signal?: AbortSignal; settleMs?: number },
): Promise<PagePixels | null> {
  const signal = opts?.signal;
  if (signal?.aborted || !canvas.width || !canvas.height) return null;
  const size = pixelSize(w, h);
  if (!size) return null;
  let tmp: HTMLCanvasElement | null = null;
  try {
    tmp = document.createElement("canvas");
    tmp.width = size.width;
    tmp.height = size.height;
    // Omit willReadFrequently so drawImage stays a fast GPU-to-GPU blit.
    const ctx = tmp.getContext("2d");
    if (!ctx) return null;
    // The canvas is opaque white where nothing is drawn; this is for the
    // moments it is not.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, size.width, size.height);
    if (!(await yieldGpu(opts?.settleMs, signal))) return null;
    return { img: ctx.getImageData(0, 0, size.width, size.height), k: size.k };
  } catch {
    return null;
  } finally {
    if (tmp) {
      tmp.width = 0;
      tmp.height = 0;
    }
  }
}
