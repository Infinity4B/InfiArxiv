// Zotero-style hover preview controller for internal PDF links (#156).
// Listens to both pdf.js's original .annotationLayer .linkAnnotation elements
// and the translation overlay's .tr-link elements, renders unstripped HiDPI
// crops of the target region via pdf.js page.render, and caches them per target.
import * as pdfjs from "pdfjs-dist";
import { linkPreviewEnabled } from "./appearance";
import { openLayer } from "./keys";
import { analyze, linesOf } from "./layout";
import type { PageLink } from "./links";
import {
  PreviewHoverMachine,
  captionFromLines,
  classifyTarget,
  computeCropBox,
  computePreviewSize,
  destKeyOf,
  extractTargetLabel,
  figureCaption,
  isInternalLink,
  needsFigureVisuals,
  placePreview,
  type PreviewBlock,
} from "./linkpreview";
import { night } from "./night";
import type { Overlay, TranslationDoc } from "./overlay";
import { pageText, visualBoundsOf, type VisualBox } from "./pagetext";
import type { PdfView } from "./pdfview";

/** Maximum cached rendered preview canvases kept per open PDF. */
const CACHE_MAX = 40;

interface HoverPayload {
  view: PdfView;
  anchor: HTMLElement;
  resolveLink: () => Promise<PageLink | null>;
}

interface CacheEntry {
  canvas: HTMLCanvasElement;
  w: number;
  h: number;
  page: number;
}

interface AttachedView {
  view: PdfView;
  overlay: Overlay;
  cleanup: () => void;
}

export class LinkPreviewer {
  private views: AttachedView[] = [];
  private machine: PreviewHoverMachine<HoverPayload>;
  private popup: HTMLDivElement | null = null;
  private offLayer: (() => void) | null = null;
  private shownTarget: { view: PdfView; link: PageLink } | null = null;
  private activeRender: { cancel(): void } | null = null;
  private renderSeq = 0;
  private pressed = false;
  private active = true;
  private cachedDoc: pdfjs.PDFDocumentProxy | null = null;
  private canvasCache = new Map<string, CacheEntry>();
  private layoutCache = new Map<number, Promise<PreviewBlock[]>>();
  private visualCache = new Map<number, Promise<VisualBox[]>>();
  private cleanups: (() => void)[] = [];

  constructor(private getTranslationDoc: () => TranslationDoc | null) {
    this.machine = new PreviewHoverMachine<HoverPayload>({
      onShow: (payload) => void this.show(payload),
      onHide: () => this.hidePopup(),
    });

    const onDown = (e: MouseEvent) => {
      if (this.popup?.contains(e.target as Node)) return;
      this.pressed = true;
      this.dismiss();
    };
    const onUp = () => {
      this.pressed = false;
    };
    const onDismiss = () => this.dismiss();
    const onDocOver = (e: MouseEvent) => {
      if (!this.active || !linkPreviewEnabled.value || this.pressed || e.buttons !== 0) return;
      const t = e.target;
      if (!(t instanceof Element)) return;
      const tr = t.closest<HTMLElement>(".tr-pop .tr-link");
      if (!tr) return;
      for (const { view, overlay } of this.views) {
        const link = overlay.linkFor(tr);
        if (!isInternalLink(link)) continue;
        this.machine.enterLink(linkKeyForEl(tr), {
          view,
          anchor: tr,
          resolveLink: () => Promise.resolve(link!),
        });
        return;
      }
    };
    const onDocOut = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      const tr = t.closest<HTMLElement>(".tr-pop .tr-link");
      if (!tr) return;
      const rel = e.relatedTarget;
      if (rel instanceof Node && tr.contains(rel)) return;
      this.machine.leaveLink(linkKeyForEl(tr));
    };

    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("mouseup", onUp, true);
    document.addEventListener("mouseover", onDocOver);
    document.addEventListener("mouseout", onDocOut);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);

    const offNight = night.on(({ on }) => {
      this.popup?.classList.toggle("night", on);
    });
    const offSetting = linkPreviewEnabled.on((on) => {
      if (!on) this.dismiss();
    });

    this.cleanups.push(
      () => document.removeEventListener("mousedown", onDown, true),
      () => document.removeEventListener("mouseup", onUp, true),
      () => document.removeEventListener("mouseover", onDocOver),
      () => document.removeEventListener("mouseout", onDocOut),
      () => window.removeEventListener("resize", onDismiss),
      () => window.removeEventListener("blur", onDismiss),
      offNight,
      offSetting,
    );
  }

  /** attach binds hover preview tracking to one PdfView and its translation Overlay. */
  attach(view: PdfView, overlay: Overlay) {
    const onOver = (e: MouseEvent) => {
      if (!this.active || !linkPreviewEnabled.value || this.pressed || e.buttons !== 0) return;
      const hit = this.hitLink(e.target, view, overlay);
      if (!hit) return;
      this.machine.enterLink(hit.key, hit.payload);
    };
    const onOut = (e: MouseEvent) => {
      const anchor = findLinkAnchor(e.target);
      if (!anchor) return;
      const rel = e.relatedTarget;
      if (rel instanceof Node && anchor.contains(rel)) return;
      this.machine.leaveLink(linkKeyForEl(anchor));
    };
    const onScroll = () => this.dismiss();
    const onClick = (e: MouseEvent) => {
      if (findLinkAnchor(e.target)) this.dismiss();
    };

    view.el.addEventListener("mouseover", onOver);
    view.el.addEventListener("mouseout", onOut);
    view.el.addEventListener("scroll", onScroll, { passive: true });
    view.el.addEventListener("click", onClick, true);

    this.views.push({
      view,
      overlay,
      cleanup: () => {
        view.el.removeEventListener("mouseover", onOver);
        view.el.removeEventListener("mouseout", onOut);
        view.el.removeEventListener("scroll", onScroll);
        view.el.removeEventListener("click", onClick, true);
      },
    });
  }

  /** setActive enables or disables hover previews (disabled while this tab is hidden). */
  setActive(on: boolean) {
    if (this.active === on) return;
    this.active = on;
    if (!on) this.dismiss();
  }

  /** dismiss immediately hides any visible preview and cancels pending timers or renders. */
  dismiss() {
    this.renderSeq++;
    this.cancelRender();
    this.machine.dismiss();
  }

  /** clearCache drops all cached preview canvases and lazy page layouts. */
  clearCache() {
    this.dismiss();
    for (const entry of this.canvasCache.values()) {
      entry.canvas.width = entry.canvas.height = 0;
    }
    this.canvasCache.clear();
    this.layoutCache.clear();
    this.visualCache.clear();
    this.cachedDoc = null;
  }

  dispose() {
    this.clearCache();
    for (const v of this.views) v.cleanup();
    this.views = [];
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
  }

  private hitLink(target: EventTarget | null, view: PdfView, overlay: Overlay): { key: string; payload: HoverPayload } | null {
    const anchor = findLinkAnchor(target);
    if (!anchor) return null;

    if (anchor.classList.contains("tr-link")) {
      const link = overlay.linkFor(anchor);
      if (!isInternalLink(link)) return null;
      return {
        key: linkKeyForEl(anchor),
        payload: { view, anchor, resolveLink: () => Promise.resolve(link!) },
      };
    }

    // Original PDF annotation link (.annotationLayer .linkAnnotation[data-internal-link])
    if (anchor.classList.contains("tr-bleed")) return null;
    if (anchor.classList.contains("tr-covered") && !anchor.closest(".peek-original") && !document.body.classList.contains("peek-original")) return null;
    const pageEl = anchor.closest<HTMLElement>(".page[data-page-number]");
    const page = Number(pageEl?.dataset.pageNumber);
    if (!pageEl || !(page >= 1)) return null;
    const annotId = anchor.dataset.annotationId ?? anchor.querySelector<HTMLElement>("a[data-element-id]")?.dataset.elementId;
    return {
      key: linkKeyForEl(anchor),
      payload: {
        view,
        anchor,
        resolveLink: () => resolveOriginalLink(view, page, pageEl, anchor, annotId),
      },
    };
  }

  private async show(payload: HoverPayload) {
    const seq = ++this.renderSeq;
    this.cancelRender();
    const stale = () => seq !== this.renderSeq || !linkPreviewEnabled.value || this.pressed || !payload.anchor.isConnected;

    const doc = payload.view.document;
    if (!doc || stale()) return;
    if (doc !== this.cachedDoc) {
      this.clearCacheKeepingActive(doc);
    }

    const link = await payload.resolveLink();
    if (!isInternalLink(link) || stale() || payload.view.document !== doc) return;

    const target = await payload.view.resolveDest(link!.dest!);
    if (!target || stale() || payload.view.document !== doc) return;

    const blocks = await this.pageBlocks(doc, target.page);
    if (stale() || payload.view.document !== doc) return;

    const kind = classifyTarget(link!);
    const label = extractTargetLabel(link!);
    const input = {
      pageW: target.pageW,
      pageH: target.pageH,
      targetX: target.x,
      targetY: target.y,
      kind,
      label,
      blocks,
    };
    let visuals: VisualBox[] | undefined;
    if (kind === "figure") {
      const cap = figureCaption(input);
      if (needsFigureVisuals(cap, target.y)) {
        const [boxes, fallback] = await Promise.all([
          this.pageVisuals(doc, target.page),
          cap ? null : this.rawCaption(doc, target.page, target.y).catch(() => null),
        ]);
        if (stale() || payload.view.document !== doc) return;
        visuals = boxes;
        if (fallback) input.blocks = [...blocks, fallback];
      }
    }
    const crop = computeCropBox({ ...input, visuals });
    const cssSize = computePreviewSize(crop, payload.view.scale, { w: window.innerWidth, h: window.innerHeight });
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    const cacheKey = `${destKeyOf(link!.dest!)}|${cssSize.w}x${cssSize.h}@${dpr}`;

    let entry = this.canvasCache.get(cacheKey);
    if (entry) {
      // Touch for LRU ordering.
      this.canvasCache.delete(cacheKey);
      this.canvasCache.set(cacheKey, entry);
    } else {
      const rendered = await this.renderCrop(doc, target.page, crop, cssSize, dpr, stale);
      if (!rendered || stale() || payload.view.document !== doc) {
        if (rendered) rendered.width = rendered.height = 0;
        return;
      }
      entry = { canvas: rendered, w: cssSize.w, h: cssSize.h, page: target.page };
      this.putCache(cacheKey, entry);
    }

    if (stale()) return;
    this.present(entry, payload.anchor, payload.view, link!);
  }

  private clearCacheKeepingActive(nextDoc: pdfjs.PDFDocumentProxy) {
    for (const entry of this.canvasCache.values()) {
      if (this.popup && this.popup.contains(entry.canvas)) continue;
      entry.canvas.width = entry.canvas.height = 0;
    }
    this.canvasCache.clear();
    this.layoutCache.clear();
    this.visualCache.clear();
    this.cachedDoc = nextDoc;
  }

  private putCache(key: string, entry: CacheEntry) {
    this.canvasCache.delete(key);
    this.canvasCache.set(key, entry);
    while (this.canvasCache.size > CACHE_MAX) {
      const oldestKey = this.canvasCache.keys().next().value!;
      const oldest = this.canvasCache.get(oldestKey)!;
      this.canvasCache.delete(oldestKey);
      if (!this.popup?.contains(oldest.canvas)) {
        oldest.canvas.width = oldest.canvas.height = 0;
      }
    }
  }

  private async pageBlocks(doc: pdfjs.PDFDocumentProxy, page: number): Promise<PreviewBlock[]> {
    const trDoc = this.getTranslationDoc();
    if (trDoc) {
      const fromDoc = trDoc.byPage.get(page);
      if (fromDoc) return fromDoc;
    }
    let p = this.layoutCache.get(page);
    if (!p) {
      p = doc
        .getPage(page)
        .then((pdfPage) => pageText(pdfPage))
        .then((pt) => analyze([pt]).blocks)
        .catch(() => []);
      this.layoutCache.set(page, p);
    }
    return p;
  }

  private pageVisuals(doc: pdfjs.PDFDocumentProxy, page: number): Promise<VisualBox[]> {
    let pending = this.visualCache.get(page);
    if (!pending) {
      pending = doc.getPage(page).then(async (pdfPage) => {
        const vp = pdfPage.getViewport({ scale: 1 });
        const ops = await pdfPage.getOperatorList({ annotationMode: pdfjs.AnnotationMode?.DISABLE ?? 0 });
        return visualBoundsOf(ops.fnArray, ops.argsArray, vp.transform, vp.width, vp.height);
      }).catch(() => []);
      this.visualCache.set(page, pending);
    }
    return pending;
  }

  private async rawCaption(doc: pdfjs.PDFDocumentProxy, page: number, targetY: number) {
    const pdfPage = await doc.getPage(page);
    const vp = pdfPage.getViewport({ scale: 1 });
    const tc = await pdfPage.getTextContent();
    const lines = linesOf({
      width: vp.width, height: vp.height, viewportTransform: vp.transform,
      items: tc.items.filter((item) => "str" in item), styles: tc.styles,
    });
    return captionFromLines(lines, targetY);
  }

  private async renderCrop(
    doc: pdfjs.PDFDocumentProxy,
    page: number,
    crop: { x: number; y: number; w: number; h: number },
    cssSize: { w: number; h: number },
    dpr: number,
    stale: () => boolean,
  ): Promise<HTMLCanvasElement | null> {
    const pdfPage = await doc.getPage(page);
    if (stale()) return null;
    const baseVp = pdfPage.getViewport({ scale: 1 });
    const pixelW = Math.max(1, Math.round(cssSize.w * dpr));
    const pixelH = Math.max(1, Math.round(cssSize.h * dpr));
    const canvas = document.createElement("canvas");
    canvas.className = "link-preview-canvas";
    canvas.width = pixelW;
    canvas.height = pixelH;
    canvas.style.width = `${cssSize.w}px`;
    canvas.style.height = `${cssSize.h}px`;

    const sx = pixelW / Math.max(1e-3, crop.w);
    const sy = pixelH / Math.max(1e-3, crop.h);
    const transform = [sx, 0, 0, sy, -crop.x * sx, -crop.y * sy];
    const task = pdfPage.render({
      canvas,
      viewport: baseVp,
      transform,
      background: "#ffffff",
      annotationMode: pdfjs.AnnotationMode.DISABLE,
    });
    this.activeRender = task;
    try {
      await task.promise;
      return canvas;
    } catch {
      canvas.width = canvas.height = 0;
      return null;
    } finally {
      if (this.activeRender === task) this.activeRender = null;
    }
  }

  private present(entry: CacheEntry, anchor: HTMLElement, view: PdfView, link: PageLink) {
    this.hidePopup();
    const pop = document.createElement("div");
    pop.className = "link-preview";
    pop.classList.toggle("night", night.value.on);
    pop.setAttribute("role", "tooltip");
    pop.setAttribute("aria-label", `第 ${entry.page} 页预览，点击跳转`);

    const body = document.createElement("div");
    body.className = "link-preview-body";
    body.appendChild(entry.canvas);

    const foot = document.createElement("div");
    foot.className = "link-preview-foot";
    const pageSpan = document.createElement("span");
    pageSpan.textContent = `第 ${entry.page} 页`;
    const hintSpan = document.createElement("span");
    hintSpan.className = "link-preview-hint";
    hintSpan.textContent = "点击跳转";
    foot.append(pageSpan, hintSpan);

    pop.append(body, foot);
    pop.addEventListener("mouseenter", () => this.machine.enterPopup());
    pop.addEventListener("mouseleave", () => this.machine.leavePopup());
    pop.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = this.shownTarget;
      this.dismiss();
      if (target) target.view.links.follow(target.link);
    });

    document.body.appendChild(pop);
    const box = anchor.getBoundingClientRect();
    const pos = placePreview(
      { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
      { w: pop.offsetWidth, h: pop.offsetHeight },
      { w: window.innerWidth, h: window.innerHeight },
    );
    pop.style.left = `${pos.left}px`;
    pop.style.top = `${pos.top}px`;
    pop.dataset.placement = pos.placement;

    this.popup = pop;
    this.shownTarget = { view, link };
    this.offLayer = openLayer(pop, () => this.dismiss());
  }

  private hidePopup() {
    this.cancelRender();
    const off = this.offLayer;
    this.offLayer = null;
    off?.();
    if (this.popup) {
      this.popup.remove();
      this.popup = null;
    }
    this.shownTarget = null;
  }

  private cancelRender() {
    if (this.activeRender) {
      this.activeRender.cancel();
      this.activeRender = null;
    }
  }
}

let elIds = 0;
const elKeys = new WeakMap<Element, string>();

function linkKeyForEl(el: Element): string {
  if (el instanceof HTMLElement && el.classList.contains("tr-link")) {
    const block = el.closest<HTMLElement>(".tr-block");
    if (block?.dataset.id !== undefined && el.dataset.link !== undefined) {
      return `tr:${block.dataset.id}:${el.dataset.link}`;
    }
  }
  let k = elKeys.get(el);
  if (!k) {
    k = `lk-${++elIds}`;
    elKeys.set(el, k);
  }
  return k;
}

function findLinkAnchor(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const tr = target.closest<HTMLElement>(".tr-link");
  if (tr) return tr;
  return target.closest<HTMLElement>(".annotationLayer .linkAnnotation[data-internal-link]");
}

async function resolveOriginalLink(
  view: PdfView,
  page: number,
  pageEl: HTMLElement,
  anchor: HTMLElement,
  annotId: string | undefined,
): Promise<PageLink | null> {
  if (anchor.classList.contains("tr-bleed")) return null;
  const [links, dropped] = await Promise.all([
    view.links.of(page),
    view.links.dropped ? view.links.dropped(page) : Promise.resolve([]),
  ]);
  if (annotId && dropped.some((l) => l.id === annotId)) return null;
  if (!links.length) return null;
  if (annotId) {
    const byId = links.find((l) => l.id === annotId);
    if (byId) return isInternalLink(byId) ? byId : null;
    if (links.some((l) => l.id !== undefined)) return null;
  }
  // Fallback: match by geometric center on the page.
  const pr = pageEl.getBoundingClientRect();
  const doc = view.document;
  if (!doc || !(pr.width > 0 && pr.height > 0)) return null;
  const vp = (await doc.getPage(page)).getViewport({ scale: 1 });
  const ar = anchor.getBoundingClientRect();
  const cx = ((ar.left + ar.width / 2 - pr.left) / pr.width) * vp.width;
  const cy = ((ar.top + ar.height / 2 - pr.top) / pr.height) * vp.height;
  if (dropped.some((l) => cx >= l.rect.x - 2 && cx <= l.rect.x + l.rect.w + 2 && cy >= l.rect.y - 2 && cy <= l.rect.y + l.rect.h + 2)) {
    return null;
  }
  const hit = links.find(
    (l) => isInternalLink(l) && cx >= l.rect.x - 2 && cx <= l.rect.x + l.rect.w + 2 && cy >= l.rect.y - 2 && cy <= l.rect.y + l.rect.h + 2,
  );
  return hit ?? null;
}
