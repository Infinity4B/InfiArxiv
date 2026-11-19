// The pixels of a page pdf.js drew, read once, at the page's own units.

/** The most pixels read: a poster-sized page is read smaller. */
const MAX_PIXELS = 1_500_000;

export interface PagePixels {
  img: ImageData;
  /** Pixels per unit of the page. */
  k: number;
}

let scratch: HTMLCanvasElement | null = null;

/** pagePixels reads a page's canvas, scaled to one pixel per unit of the
 * page (w × h units, as the blocks are placed in), by one copy and one
 * read, not one read for each place looked at. It is null if the canvas is
 * not drawn yet, or cannot be read (tainted, or out of memory). */
export function pagePixels(canvas: HTMLCanvasElement, w: number, h: number): PagePixels | null {
  if (!(w > 0 && h > 0) || !canvas.width || !canvas.height) return null;
  const k = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
  const pw = Math.max(1, Math.round(w * k));
  const ph = Math.max(1, Math.round(h * k));
  try {
    scratch ??= document.createElement("canvas");
    // Setting a size clears the canvas and drops its pixels: only when it changes.
    if (scratch.width !== pw) scratch.width = pw;
    if (scratch.height !== ph) scratch.height = ph;
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    // The canvas is opaque white where nothing is drawn; this is for the
    // moments it is not.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, pw, ph);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, pw, ph);
    return { img: ctx.getImageData(0, 0, pw, ph), k: pw / w };
  } catch {
    return null;
  }
}
