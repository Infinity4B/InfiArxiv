// Interactive region capture (snip) overlay over a Reader stage:
// lets the user drag a rectangle on any visible PDF page (original or
// translated view) and renders that region at high resolution as a PNG.

import type * as pdfjs from "pdfjs-dist";
import { openLayer } from "./keys";
import { NotesService } from "./mygo";
import { h } from "./ui";

export interface SnipResult {
  filename: string;
  page: number;
}

export interface SnipOptions {
  paperId: string;
  stage: HTMLElement;
  /** Returns the pdf.js document for high-DPI original rendering. */
  getDoc: () => pdfjs.PDFDocumentProxy | null;
  /** Reports whether a given page element is currently showing the translated overlay. */
  isTranslatedPage: (pageEl: HTMLElement) => boolean;
}

/** bytesToBase64 encodes bytes to base64 in chunks without blowing the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function nextFrames(n = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left <= 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(n);
  });
}

/** renderPdfRegion renders normalized rect [x0,y0,x1,y1] (0..1) of pageNum at
 * high resolution using pdf.js and returns PNG bytes. */
export async function renderPdfRegionPNG(
  doc: pdfjs.PDFDocumentProxy,
  pageNum: number,
  norm: { x0: number; y0: number; x1: number; y1: number },
): Promise<Uint8Array> {
  const page = await doc.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const w1 = Math.max(1, (norm.x1 - norm.x0) * vp1.width);
  const h1 = Math.max(1, (norm.y1 - norm.y0) * vp1.height);
  const maxDim = 2400;
  const scale = Math.max(1.5, Math.min(3, maxDim / Math.max(w1, h1)));
  const vp = page.getViewport({ scale });
  const cw = Math.max(1, Math.round(w1 * scale));
  const ch = Math.max(1, Math.round(h1 * scale));

  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建绘图上下文");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cw, ch);
  ctx.save();
  ctx.translate(-Math.round(norm.x0 * vp.width), -Math.round(norm.y0 * vp.height));
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
  ctx.restore();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("无法生成 PNG 图片"))), "image/png");
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** captureStageRegion captures a region on pageEl defined by client viewport rect
 * (clamped to pageEl). Original views render directly at high DPI via pdf.js;
 * translated views capture the native Retina WebView snapshot so KaTeX and
 * translated typography are preserved pixel-for-pixel. */
export async function capturePageClientRect(
  opts: SnipOptions,
  pageEl: HTMLElement,
  clientRect: { left: number; top: number; right: number; bottom: number },
): Promise<SnipResult> {
  const pageNum = Number(pageEl.dataset.pageNumber);
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw new Error("无法识别页码");
  }
  const pr = pageEl.getBoundingClientRect();
  const left = Math.max(pr.left, clientRect.left);
  const top = Math.max(pr.top, clientRect.top);
  const right = Math.min(pr.right, clientRect.right);
  const bottom = Math.min(pr.bottom, clientRect.bottom);
  const w = right - left;
  const hPx = bottom - top;
  if (w < 4 || hPx < 4 || pr.width <= 0 || pr.height <= 0) {
    throw new Error("框选区域过小");
  }

  const translated = opts.isTranslatedPage(pageEl);
  if (translated) {
    try {
      await nextFrames(2);
      const filename = await NotesService.captureRegion(
        opts.paperId,
        left,
        top,
        w,
        hPx,
        window.innerWidth,
        window.innerHeight,
      );
      return { filename, page: pageNum };
    } catch {
      // Fall back to high-res pdf.js render if native snapshot is unavailable.
    }
  }

  const doc = opts.getDoc();
  if (!doc) throw new Error("PDF 文档尚未加载");
  const norm = {
    x0: Math.max(0, Math.min(1, (left - pr.left) / pr.width)),
    y0: Math.max(0, Math.min(1, (top - pr.top) / pr.height)),
    x1: Math.max(0, Math.min(1, (right - pr.left) / pr.width)),
    y1: Math.max(0, Math.min(1, (bottom - pr.top) / pr.height)),
  };
  const png = await renderPdfRegionPNG(doc, pageNum, norm);
  const filename = await NotesService.addImage(opts.paperId, bytesToBase64(png), "image/png");
  return { filename, page: pageNum };
}

/** startRegionSnip enters interactive crosshair drag-selection mode over opts.stage.
 * Resolves with { filename, page } or null if cancelled (Esc or cancel button). */
export function startRegionSnip(opts: SnipOptions): { promise: Promise<SnipResult | null>; cancel: () => void } {
  let done = false;
  let resolvePromise!: (v: SnipResult | null) => void;
  let rejectPromise!: (err: unknown) => void;
  const promise = new Promise<SnipResult | null>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });

  const box = h("div.snip-box", { hidden: true });
  const sizeBadge = h("span.snip-size");
  box.appendChild(sizeBadge);

  const cancelBtn = h("button.snip-cancel", { type: "button", onclick: () => finish(null) }, "取消");
  const hint = h("div.snip-hint", h("span", "拖动框选论文区域，按 Esc 取消"), cancelBtn);
  const overlay = h("div.snip-overlay", hint, box);

  const cleanup = () => {
    offLayer();
    overlay.remove();
  };

  const finish = (res: SnipResult | null, err?: unknown) => {
    if (done) return;
    done = true;
    cleanup();
    if (err !== undefined) rejectPromise(err);
    else resolvePromise(res);
  };

  const offLayer = openLayer(overlay, () => finish(null));

  const findPageAt = (clientX: number, clientY: number): HTMLElement | null => {
    const pages = opts.stage.querySelectorAll<HTMLElement>(".page[data-page-number]");
    for (const p of pages) {
      const r = p.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        return p;
      }
    }
    return null;
  };

  let activePage: HTMLElement | null = null;
  let pageRect: DOMRect | null = null;
  let stageRect: DOMRect | null = null;
  let startX = 0;
  let startY = 0;
  let curX = 0;
  let curY = 0;

  const updateBox = () => {
    if (!stageRect) return;
    const l = Math.min(startX, curX);
    const t = Math.min(startY, curY);
    const r = Math.max(startX, curX);
    const b = Math.max(startY, curY);
    box.hidden = false;
    box.style.left = `${l - stageRect.left}px`;
    box.style.top = `${t - stageRect.top}px`;
    box.style.width = `${r - l}px`;
    box.style.height = `${b - t}px`;
    sizeBadge.textContent = `${Math.round(r - l)} × ${Math.round(b - t)}`;
  };

  overlay.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".snip-hint")) return;
    const pageEl = findPageAt(e.clientX, e.clientY);
    if (!pageEl) return;
    e.preventDefault();
    activePage = pageEl;
    pageRect = pageEl.getBoundingClientRect();
    stageRect = opts.stage.getBoundingClientRect();
    // Clamp to intersection of page and visible stage.
    const minX = Math.max(pageRect.left, stageRect.left);
    const maxX = Math.min(pageRect.right, stageRect.right);
    const minY = Math.max(pageRect.top, stageRect.top);
    const maxY = Math.min(pageRect.bottom, stageRect.bottom);
    startX = curX = Math.max(minX, Math.min(maxX, e.clientX));
    startY = curY = Math.max(minY, Math.min(maxY, e.clientY));
    overlay.setPointerCapture(e.pointerId);
    updateBox();
  });

  overlay.addEventListener("pointermove", (e) => {
    if (!activePage || !pageRect || !stageRect) return;
    const minX = Math.max(pageRect.left, stageRect.left);
    const maxX = Math.min(pageRect.right, stageRect.right);
    const minY = Math.max(pageRect.top, stageRect.top);
    const maxY = Math.min(pageRect.bottom, stageRect.bottom);
    curX = Math.max(minX, Math.min(maxX, e.clientX));
    curY = Math.max(minY, Math.min(maxY, e.clientY));
    updateBox();
  });

  overlay.addEventListener("pointerup", (e) => {
    if (!activePage || !pageRect || !stageRect) return;
    if (overlay.hasPointerCapture(e.pointerId)) overlay.releasePointerCapture(e.pointerId);
    const pageEl = activePage;
    const rect = {
      left: Math.min(startX, curX),
      top: Math.min(startY, curY),
      right: Math.max(startX, curX),
      bottom: Math.max(startY, curY),
    };
    activePage = null;
    if (rect.right - rect.left < 8 || rect.bottom - rect.top < 8) {
      box.hidden = true;
      return;
    }
    // Remove overlay before capturing so native snapshot does not include selection chrome.
    cleanup();
    void capturePageClientRect(opts, pageEl, rect).then(
      (res) => {
        if (!done) {
          done = true;
          resolvePromise(res);
        }
      },
      (err) => {
        if (!done) {
          done = true;
          rejectPromise(err);
        }
      },
    );
  });

  opts.stage.appendChild(overlay);
  return { promise, cancel: () => finish(null) };
}
