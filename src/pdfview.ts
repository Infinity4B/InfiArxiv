// PdfView wraps pdf.js's viewer: lazy page rendering, a selectable text
// layer, zoom, and text extraction for the assistant.
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { EventBus, FindState, PDFFindController, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import "pdfjs-dist/web/pdf_viewer.css";
import { unwrapLines } from "./copytext";
import { FloatBoundsStore, resolveOriginalLink } from "./floatbounds";
import { classifyFloatJumpTarget, excludedDestination } from "./linkpreview";
import { computeCenteredScroll, type FloatTarget } from "./splitsync";
import { clamp } from "./geom";
import type { BleedFilterResult, PageLink } from "./links";
import { LibraryService } from "./mygo";
import type { Links } from "./overlay";
import { pageLinksResult } from "./pagetext";
import { h } from "./ui";
import { joinChunks, type LoadProgress } from "./loading";
import { destPoint, flattenOutline, type OutlineEntry, type PagePlace } from "./outline";
import { RedrawQueue, attachGlyphStripper, type StripPagePlan } from "./stripcanvas";
import { findPageMetric, wheelScrollDelta, type PageMetric, type ScrollLayout } from "./splitsync";
import { Burst, PinchInput, anchoredScroll, clampScale, pagePoint, type Box, type Point } from "./zoom";

const FLOAT_SOLVE_TIMEOUT_MS = 500;

interface ClickContext {
  page: number;
  pageEl: HTMLElement;
  anchor: HTMLElement;
  annotId?: string;
}

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface SelectionInfo {
  text: string;
  page: number;
  before: string;
  after: string;
  rect: DOMRect;
  /** The selection is in the translation layer. */
  translated: boolean;
}

/** How long a zoom shows the pages pdf.js drew, stretched, before it
 * draws them again at the new scale: a run of zoom steps, or a pinch,
 * draws once, as it comes to rest. */
const ZOOM_REDRAW_MS = 250;
/** How long a run of resizes waits after its last before it fits the
 * width exactly and draws the pages; meanwhile they are stretched. */
const RESIZE_SETTLE_MS = 150;
/** Maximum pixel area of a full-page base canvas before pdf.js switches to a
 * lighter base canvas plus a full-DPR detail canvas over the visible crop.
 * 6 MP keeps 100% zoom (~3.5 MP) and split panes (~2.5 MP) at full native DPR
 * directly while preventing 10–16 MP single-column / 200%+ pages from stalling
 * main-thread rasterization and inflating memory (#166). */
const MAX_CANVAS_PIXELS = 6_000_000;
/** How long after the last scroll event before deferred detail canvases, text
 * and annotation layers, and streaming redraws resume (#166). */
const SCROLL_SETTLE_MS = 120;
/** Rendered pages to keep cached on each side of the visible page range; pages
 * further away are reset to free their canvas backing stores (#166). */
const CACHE_PAGE_MARGIN = 1;

/** Coordinates main-canvas draws across simultaneous PdfViews (split mode) so
 * two synced views do not rasterize new pages in the exact same frame (#166). */
let activeCanvasDraws = 0;
const staggeredViews = new Set<() => void>();
function scheduleStaggeredDraw() {
  if (activeCanvasDraws > 0 || staggeredViews.size === 0) return;
  const next = staggeredViews.values().next().value;
  if (!next) return;
  staggeredViews.delete(next);
  requestAnimationFrame(() => next());
}

/** WebKit's gesture events, which a trackpad's pinch sends while the web
 * view does not magnify itself (mygo leaves allowsMagnification off). */
interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

/** How far a search of the view's text has got (PdfView.find): the
 * match shown, of how many found so far, and whether pdf.js is still
 * reading pages. */
export interface FindProgress {
  current: number;
  total: number;
  pending: boolean;
}

/** A box on a page, in the page's units, as the paragraphs are found (the
 * page at scale 1, top left at 0). */
interface PageBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a view shows: its zoom and the place it is scrolled to, in terms
 * that another view of the same PDF can show too. */
export interface ViewState {
  scale: number;
  /** The scale fits the page width, and refits as the view resizes. */
  fit: boolean;
  /** The page at the view's top edge, and the fraction of it above the edge. */
  page: number;
  top: number;
  /** The fraction of that page's width left of the view's horizontal centre. */
  x: number;
}

export class PdfView {
  readonly el: HTMLDivElement;
  private viewerEl: HTMLDivElement;
  private eventBus = new EventBus();
  private linkService: PDFLinkService;
  /** Finds text in the document, and has pdf.js mark it on the pages. */
  private finder: PDFFindController;
  private viewer: PDFViewer;
  private doc: pdfjs.PDFDocumentProxy | null = null;
  private loadingTask: pdfjs.PDFDocumentLoadingTask | null = null;
  /** Settles once pdf.js has laid out the pages of the loading document. */
  private pagesReady: Promise<void> = Promise.resolve();
  private settlePages = () => {};
  /** True once `pagesinit` has run for the current document. */
  private pagesSettled = false;
  /** Cached page geometry and container scroll bounds; invalidated on scale,
   * resize, document change, or page dimension change (#164). */
  private layoutCache: ScrollLayout | null = null;
  /** Counts setViewState calls, so that only the latest one scrolls. */
  private stateSeq = 0;
  /** Counts loads and closes, so that only the latest load shows its document. */
  private loadSeq = 0;
  /** The links of the open document's pages, as they are read. */
  private linkCache = new Map<number, Promise<BleedFilterResult>>();
  onPage: ((page: number, total: number) => void) | null = null;
  onScale: ((scale: number) => void) | null = null;
  /** Called when pdf.js has drawn a page (again), e.g. to add a layer.
   * drawn: the page's canvas has been drawn, not just stretched to a new
   * zoom or overlaid by a detail view, and a text layer is not the canvas. */
  onPageRendered: ((page: number, div: HTMLElement, drawn: boolean) => void) | null = null;
  /** Called once a page's main canvas finishes drawing, with the block IDs
   * whose original glyphs were actually stripped from that canvas. */
  onPageStripped: ((page: number, stripped: ReadonlySet<number>) => void) | null = null;
  /** Called once pdf.js has laid out a page's text layer or its annotation
   * layer (links). */
  onLayerRendered: ((page: number, div: HTMLElement) => void) | null = null;
  /** Called when the user scrolls this view: wheel, keys, touch, scroll bar. */
  onUserInput: (() => void) | null = null;
  /** Called on a non-zoom wheel event with pixel deltas; return true when
   * handled synchronously (calls preventDefault, e.g. split scroll sync). */
  onWheelScroll: ((dx: number, dy: number, e: WheelEvent) => boolean) | null = null;
  /** Called when the user zooms this view with a pinch or ⌘-wheel. */
  onUserZoom: (() => void) | null = null;
  /** The pages are stretched to a new scale, and pdf.js draws them at it
   * in ms, unless another stretch comes first. */
  onStretch: ((ms: number) => void) | null = null;
  /** Told how far a search of the view's text has got (find). */
  onFind: ((p: FindProgress) => void) | null = null;
  /** Told the place a jump is about to leave, as a link, an outline entry
   * or a page number takes the view elsewhere (goToDest, goToPage). */
  onJump: ((from: ViewState) => void) | null = null;
  /** Told that a link of the PDF asks to go back or forward (its named
   * actions GoBack and GoForward). */
  onHistory: ((dir: "back" | "forward") => void) | null = null;
  /** The outline of the open document, read once (outline). */
  private outlineOf: pdfjs.PDFDocumentProxy | null = null;
  private outlineRead: Promise<OutlineEntry[]> = Promise.resolve([]);
  /** The query the view last searched for, and in which document. */
  private findQuery = "";
  private findDoc: pdfjs.PDFDocumentProxy | null = null;
  private findProgress: FindProgress = { current: 0, total: 0, pending: false };
  /** The width the view last fitted the page to. */
  private lastWidth = 0;
  /** A resize came while a panel was being dragged: the view fits once
   * the drag ends. */
  private resizeDeferred = false;
  /** The view fits the width, shown for now by stretching the pages at
   * the scale nearest it that pdf.js takes; the exact fit comes when the
   * run of resizes settles. */
  private fitPending = false;
  private resizes = new Burst(RESIZE_SETTLE_MS, () => this.settleFit());
  /** Returns the blocks whose original glyphs should be stripped on a page,
   * or null when this view draws the unstripped original (#138). */
  private stripper: ((page: number) => StripPagePlan | null) | null = null;
  /** The plan key each page's current main canvas was drawn with ("" = unstripped). */
  private renderedKey = new Map<number, string>();
  /** The plan key of a page render currently running in pdf.js. */
  private inFlightKey = new Map<number, string>();
  /** Scale-1 viewport transforms per page, cached for glyph stripping. */
  private pageTransforms = new Map<number, number[]>();
  /** PDFPageView / PDFPageDetailView instances already hooked for stripping. */
  private hookedViews = new WeakSet<object>();
  /** Active in-place canvas redraw tasks, keyed by 1-based page number. */
  private redrawTasks = new Map<number, { task: { cancel(): void }; key: string }>();
  /** Coalesces and throttles page redraws as translations stream in. */
  private redrawQueue = new RedrawQueue((pages) => {
    if (this.scrollActive) {
      for (const p of pages) this.deferredStripPages.add(p);
      return;
    }
    for (const p of pages) this.redrawVisiblePage(p);
  });
  /** ⌥ peek-original state: renders and displays unstripped canvases on demand. */
  private peeking = false;
  private peekCanvases = new Map<number, PeekEntry>();
  private peekTasks = new Map<number, { cancel(): void }[]>();
  /** True during continuous scrolling; defers detail canvases, text/annotation
   * layer DOM construction, and non-immediate strip redraws until settled (#166). */
  private scrollActive = false;
  private scrollTimer: ReturnType<typeof setTimeout> | undefined;
  private lastScrollEventAt = -Infinity;
  /** Pages that have started or finished rendering, for O(cached) eviction (#166). */
  private renderedPages = new Set<number>();
  /** Deferred text/annotation layer builds waiting for scrolling to settle. */
  private deferredLayers = new Map<number, DeferredPageLayers>();
  /** Dirty visible pages whose strip redraw was deferred during scrolling. */
  private deferredStripPages = new Set<number>();
  private readonly wakeStaggered = () => {
    if (this.doc) this.viewer.update?.();
  };
  private resizeObs: ResizeObserver;
  private bodyObs: MutationObserver;
  private resizeFrame = 0;

  private jumpSeq = 0;
  private pendingClickCtx?: ClickContext;
  private nativeDest: PDFLinkService["goToDestination"];
  onFloatJump?: (target: FloatTarget, pdf: pdfjs.PDFPageProxy) => void;

  constructor(private bounds = new FloatBoundsStore()) {
    // pdf.js sizes its invisible text layer by measuring text on a canvas,
    // where generic families such as sans-serif resolve as for English;
    // under the app's lang="zh-CN" the page would resolve them to a wider
    // Chinese font, and selections would drift from the printed glyphs.
    // (On the container: pdf.js resets the viewer's own lang.)
    this.viewerEl = h("div.pdfViewer");
    this.el = h("div.pdf-container", { lang: "en" }, this.viewerEl);
    this.linkService = new PDFLinkService({ eventBus: this.eventBus });
    this.finder = new PDFFindController({ linkService: this.linkService, eventBus: this.eventBus, updateMatchesCountOnProgress: true });
    this.viewer = new PDFViewer({
      container: this.el,
      viewer: this.viewerEl,
      eventBus: this.eventBus,
      linkService: this.linkService,
      findController: this.finder,
      // The page CSS has no border; pdf.js must not offset by one.
      removePageBorders: true,
      textLayerMode: 1,
      // pdf.js would draw the selection itself, offset from the text; the
      // text layer's own selection follows the glyphs.
      enableSelectionRendering: false,
      annotationMode: pdfjs.AnnotationMode.ENABLE,
      // Where each page drew its images, recorded as it is first drawn,
      // for night reading to keep photos in their colours (nightimages.ts).
      // pdf.js would also lay a placeholder for right-clicking over each
      // image this big or bigger: none is.
      imagesRightClickMinSize: Number.MAX_SAFE_INTEGER,
      maxCanvasPixels: MAX_CANVAS_PIXELS,
      enableDetailCanvas: true,
    });
    this.hookRenderingQueue();
    this.linkService.setViewer(this.viewer);
    this.nativeDest = this.linkService.goToDestination.bind(this.linkService);
    // A native click can run a microtask checkpoint between capture and
    // pdf.js's onclick. Keep that context only on the dispatching event.
    const clicks = new WeakMap<Event, ClickContext>();
    this.linkService.goToDestination = async dest => {
      const event = globalThis.window?.event;
      const ctx = this.pendingClickCtx ?? (event && clicks.get(event));
      if (event) clicks.delete(event);
      this.pendingClickCtx = undefined;
      await this.goToDest(dest, undefined, ctx);
    };
    // pdf.js tells its history the place a jump leaves, once it knows the
    // destination is good and just before it scrolls there: the reader
    // keeps its own (navigation.ts).
    this.linkService.setHistory({
      pushCurrentPosition: () => {
        if (this.doc) this.onJump?.(this.viewState);
      },
      push: () => {},
      pushPage: () => {},
      back: () => this.onHistory?.("back"),
      forward: () => this.onHistory?.("forward"),
    });
    this.eventBus.on("pagesinit", () => {
      this.hookPageViews();
      this.viewer.currentScaleValue = "page-width";
      this.pagesSettled = true;
      this.invalidateLayout();
      this.settlePages();
    });
    this.eventBus.on("pagesloaded", () => this.invalidateLayout());
    // Pages scrolled into view while ⌥ is held show the original too, and pages
    // far outside the viewport release their canvases (#166).
    this.eventBus.on("updateviewarea", () => {
      this.evictOffscreenPages();
      this.peekVisible();
    });
    this.eventBus.on("pagechanging", (e: { pageNumber: number }) => {
      this.onPage?.(e.pageNumber, this.viewer.pagesCount);
    });
    this.eventBus.on("scalechanging", (e: { scale: number }) => {
      this.invalidateLayout();
      this.deferredLayers.clear();
      this.clearPeek();
      this.onScale?.(e.scale);
    });
    this.eventBus.on("pagerendered", (e: { pageNumber: number; source: { div: HTMLElement }; cssTransform?: boolean; isDetailView?: boolean; error?: unknown }) => {
      const cached = this.layoutCache?.page(e.pageNumber);
      if (cached && (Math.abs(e.source.div.offsetHeight - cached.height) > 0.5 || Math.abs(e.source.div.offsetWidth - cached.width) > 0.5)) {
        this.invalidateLayout();
      }
      this.onPageRendered?.(e.pageNumber, e.source.div, !e.cssTransform && !e.isDetailView && !e.error);
    });
    this.eventBus.on("textlayerrendered", (e: { pageNumber: number; source: { div: HTMLElement } }) => {
      this.onPageRendered?.(e.pageNumber, e.source.div, false);
      this.onLayerRendered?.(e.pageNumber, e.source.div);
    });
    this.eventBus.on("annotationlayerrendered", (e: { pageNumber: number; source: { div: HTMLElement } }) =>
      this.onLayerRendered?.(e.pageNumber, e.source.div),
    );
    // The matches found so far, as pdf.js reads the pages, and the one shown.
    this.eventBus.on("updatefindmatchescount", (e: { matchesCount: { current: number; total: number } }) => {
      this.tellFind({ ...this.findProgress, current: e.matchesCount.current, total: e.matchesCount.total });
    });
    this.eventBus.on("updatefindcontrolstate", (e: { state: number; matchesCount: { current: number; total: number } }) => {
      const { current, total } = e.matchesCount;
      this.tellFind({ current, total, pending: e.state === FindState.PENDING });
    });
    const input = () => {
      this.cancelJump();
      this.onUserInput?.();
    };
    for (const ev of ["wheel", "pointerdown", "touchstart", "keydown"]) this.el.addEventListener(ev, input, { passive: true });
    // A pinch, or the wheel with ⌘ or ctrl held, zooms about the pointer:
    // once a frame, the pages stretched until the pinch rests.
    const pinch = new PinchInput(() => this.scale, (scale, at) => {
      if (!this.doc) return;
      this.zoomTo(scale, at);
      this.onUserZoom?.();
    });
    this.el.addEventListener("wheel", (e) => {
      if (!this.doc) return;
      if (pinch.wheel(e)) {
        e.preventDefault();
        return;
      }
      this.markScrollActivity(true);
      if (!e.defaultPrevented && this.onWheelScroll) {
        const { dx, dy } = e.deltaMode === 2
          ? wheelScrollDelta(e, this.el.clientWidth, this.el.clientHeight)
          : wheelScrollDelta(e, 0, 0);
        if (this.onWheelScroll(dx, dy, e)) e.preventDefault();
      }
    }, { passive: false });
    this.el.addEventListener("scroll", () => {
      if (this.doc) this.markScrollActivity(false);
    }, { passive: true });
    this.el.addEventListener("gesturestart", (e) => {
      e.preventDefault();
      pinch.gestureStart();
      input();
    });
    this.el.addEventListener("gesturechange", (e) => {
      e.preventDefault();
      const g = e as GestureEvent;
      if (this.doc) pinch.gestureChange(g.scale, { x: g.clientX, y: g.clientY });
    });
    this.el.addEventListener("gestureend", (e) => {
      e.preventDefault();
      pinch.gestureEnd();
    });
    // Keep "fit width" fitting when the panels around the view change size.
    this.resizeObs = new ResizeObserver(() => {
      this.invalidateLayout();
      // Refit in the next frame, not inside the observer's own callback.
      if (this.resizeFrame) return;
      this.resizeFrame = requestAnimationFrame(() => {
        this.resizeFrame = 0;
        this.resized();
      });
    });
    this.resizeObs.observe(this.el);
    // Dragging a panel's edge resizes the view every frame: it fits once,
    // as the drag ends (main.ts marks the drag on the body).
    this.bodyObs = new MutationObserver(() => {
      if (this.resizeDeferred && !dragging()) {
        this.resizeDeferred = false;
        this.resized();
      }
    });
    this.bodyObs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    // External links open in the browser, not in the app's window.
    this.el.addEventListener("click", (e) => {
      const anchor = (e.target as HTMLElement).closest<HTMLElement>(".annotationLayer .linkAnnotation[data-internal-link]");
      if (anchor && !anchor.classList.contains("tr-bleed") && window.getSelection()?.isCollapsed !== false) {
        const pageEl = anchor.closest<HTMLElement>(".page[data-page-number]");
        const page = Number(pageEl?.dataset.pageNumber);
        if (pageEl && page >= 1) {
          const annotId = anchor.dataset.annotationId ?? anchor.querySelector<HTMLElement>("a[data-element-id]")?.dataset.elementId;
          const ctx = this.pendingClickCtx = { page, pageEl, anchor, annotId };
          clicks.set(e, ctx);
          queueMicrotask(() => {
            if (this.pendingClickCtx === ctx) this.pendingClickCtx = undefined;
          });
        }
      }
      const a = (e.target as HTMLElement).closest("a") as HTMLAnchorElement | null;
      if (a && /^https?:/.test(a.href)) {
        e.preventDefault();
        e.stopPropagation();
        void LibraryService.openExternal(a.href);
      }
    }, true);
    // ⌘C over the page's text copies it as running text, not the PDF's
    // lines. Capturing, as pdf.js's own handler on the text layer stops
    // the event; a selection elsewhere, the translation's among them,
    // copies as it would.
    this.el.addEventListener("copy", (e) => {
      const sel = window.getSelection();
      if (!e.clipboardData || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      const start = elementOf(range.startContainer);
      const end = elementOf(range.endContainer);
      if (!start?.closest(".textLayer") || !end || !this.el.contains(end) || end.closest(".tr-layer")) return;
      e.clipboardData.setData("text/plain", clipboardText(sel.toString(), false));
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }

  /** resized fits the width again after the view changed size. The first
   * resize of a run fits at once; the rest stretch the pages to the width,
   * which costs no drawing, and the run fits exactly, and draws, once it
   * settles. While a panel is dragged, it waits for the drag to end. */
  private resized() {
    const w = this.el.clientWidth;
    if (!this.doc || w === 0 || Math.abs(w - this.lastWidth) < 2) return;
    if (!this.fitsWidth) {
      this.lastWidth = w;
      return;
    }
    if (dragging()) {
      this.resizeDeferred = true;
      return;
    }
    this.lastWidth = w;
    this.invalidateLayout();
    if (this.resizes.hit()) {
      this.fitPending = false;
      this.viewer.currentScaleValue = "page-width";
      return;
    }
    const s = this.pageWidthScale();
    if (!s) return;
    this.fitPending = true;
    // pdf.js draws after a delay, should the run outlast it.
    this.viewer.updateScale({ scaleFactor: s / this.viewer.currentScale, drawingDelay: 4 * RESIZE_SETTLE_MS });
    this.onStretch?.(4 * RESIZE_SETTLE_MS);
  }

  /** settleFit fits the width exactly at the end of a run of resizes. */
  private settleFit() {
    if (!this.fitPending) return;
    this.fitPending = false;
    if (this.doc) {
      this.viewer.currentScaleValue = "page-width";
      this.invalidateLayout();
    }
  }

  /** endFit drops the fit a run of resizes would settle, for a zoom. */
  private endFit() {
    this.fitPending = false;
    this.resizes.stop();
  }

  /** The scale that fits the current page's width, as pdf.js finds it
   * for "page-width" (the pages have no borders). */
  private pageWidthScale(): number {
    const pv = this.viewer.getPageView(this.viewer.currentPageNumber - 1) as { width: number; scale: number } | undefined;
    return pv?.width ? (this.el.clientWidth / pv.width) * pv.scale : 0;
  }

  /** load opens a PDF, at a page, telling how far it has read it. It
   * resolves to null if another load, a share or a close came after it:
   * that one's document is shown, and this one is dropped without ever
   * reaching the viewer. */
  async load(url: string, page = 1, onProgress?: (p: LoadProgress) => void): Promise<pdfjs.PDFDocumentProxy | null> {
    const seq = ++this.loadSeq;
    const stale = () => seq !== this.loadSeq;
    await this.teardown();
    if (stale()) return null;
    let task: pdfjs.PDFDocumentLoadingTask;
    try {
      // The PDF is read in the page and handed to pdf.js as bytes, so the
      // worker never has to reach the custom scheme itself.
      const resp = await fetch(url);
      if (stale()) return null;
      if (!resp.ok) throw new Error(`PDF 无法读取（HTTP ${resp.status}）`);
      const data = await readBody(resp, stale, onProgress);
      if (!data) return null;
      onProgress?.({ loaded: data.length, total: data.length, parsing: true });
      const assets = new URL("pdfjs/", document.baseURI).href;
      task = pdfjs.getDocument({
        data,
        cMapUrl: assets + "cmaps/",
        standardFontDataUrl: assets + "standard_fonts/",
        wasmUrl: assets + "wasm/",
        iccUrl: assets + "iccs/",
        enableXfa: false,
        // Fonts keep their real names, which tell bold text apart (see pageText).
        fontExtraProperties: true,
        // Pages are drawn on this thread, where the translated paragraphs'
        // glyphs can be left out (stripcanvas.ts); a renderer worker would
        // only leave the sampled covers. pdf.js uses one only when given its
        // script, which this app does not, so this just keeps it that way.
        disableWorkerRendering: true,
      });
    } catch (err) {
      if (stale()) return null;
      throw err;
    }
    // A close or load from now on destroys this task, and its document.
    this.loadingTask = task;
    let doc: pdfjs.PDFDocumentProxy;
    try {
      doc = await task.promise;
    } catch (err) {
      if (stale()) return null;
      throw err;
    }
    if (stale()) {
      // Whatever came after has let go of the task already, or will.
      if (this.loadingTask === task) this.loadingTask = null;
      await task.destroy().catch(() => {});
      return null;
    }
    this.attach(doc, page);
    return doc;
  }

  /** share shows a document another view opened, at a page, without
   * reading or parsing the PDF again: pdf.js draws one document in several
   * viewers, as its own thumbnails do. The view does not own it: letting
   * go of it leaves it open, and it must let go before its owner closes
   * it. Resolves to null as load does. */
  async share(doc: pdfjs.PDFDocumentProxy, page = 1): Promise<pdfjs.PDFDocumentProxy | null> {
    const seq = ++this.loadSeq;
    await this.teardown();
    // Its owner may have let go of it meanwhile.
    if (seq !== this.loadSeq || doc.loadingTask?.destroyed) return null;
    this.attach(doc, page);
    return doc;
  }

  /** attach puts a document in the viewer. */
  private attach(doc: pdfjs.PDFDocumentProxy, page: number) {
    this.doc = doc;
    this.endFit();
    this.linkCache.clear();
    this.pagesSettled = false;
    this.invalidateLayout();
    this.pagesReady = new Promise((resolve) => (this.settlePages = resolve));
    this.viewer.setDocument(doc);
    this.linkService.setDocument(doc);
    if (page > 1) {
      this.eventBus.on("pagesinit", () => {
        if (this.doc === doc) this.viewer.currentPageNumber = Math.min(page, doc.numPages);
      }, { once: true });
    }
  }

  /** close lets go of the open document, and of one still loading. */
  async close() {
    ++this.loadSeq;
    staggeredViews.delete(this.wakeStaggered);
    await this.teardown();
  }

  /** dispose permanently tears down the view, releasing its document, timers,
   * and DOM observers so closed or evicted tabs can be garbage-collected. */
  async dispose() {
    this.resizeObs.disconnect();
    this.bodyObs.disconnect();
    cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = 0;
    if (this.scrollTimer !== undefined) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = undefined;
    }
    this.scrollActive = false;
    this.endFit();
    await this.close();
  }

  /** teardown takes the document out of the viewer at once, then destroys
   * it and any loading task, unless another view owns it (see share). */
  private async teardown() {
    this.cancelJump();
    // Nothing waits for the pages of a document that is going away.
    this.pagesSettled = false;
    this.invalidateLayout();
    this.settlePages();
    this.resetStripState();
    if (this.doc) {
      this.viewer.setDocument(null as unknown as pdfjs.PDFDocumentProxy);
      this.linkService.setDocument(null);
      this.doc = null;
    }
    this.linkCache.clear();
    this.outlineOf = null;
    this.outlineRead = Promise.resolve([]);
    const task = this.loadingTask;
    this.loadingTask = null;
    if (task) await task.destroy().catch(() => {});
  }

  /** The links of the open document, for a translation over it: read once
   * a page, and followed as pdf.js follows its own. */
  readonly links: Links = {
    of: (n) => this.readLinks(n).then((r) => r.links),
    dropped: (n) => this.readLinks(n).then((r) => r.dropped),
    follow: (l) => {
      if (l.url) void LibraryService.openExternal(l.url).catch(() => {});
      else if (l.dest && this.doc) void this.goToDest(l.dest, l);
    },
  };

  private readLinks(n: number): Promise<BleedFilterResult> {
    const doc = this.doc;
    if (!doc || n < 1 || n > doc.numPages) return Promise.resolve({ links: [], dropped: [] });
    let p = this.linkCache.get(n);
    if (!p) {
      p = doc.getPage(n).then(pageLinksResult).catch(() => ({ links: [], dropped: [] }));
      this.linkCache.set(n, p);
    }
    return p;
  }

  get document() {
    return this.doc;
  }

  /** goToPage scrolls to the top of page n, as a link to it would: the
   * place it leaves is told to onJump. A page the document lacks is
   * ignored. */
  goToPage(n: number) {
    this.cancelJump();
    if (this.doc) this.linkService.goToPage(n);
  }

  cancelJump() {
    this.jumpSeq++;
  }

  /** Bind the real page before measuring heterogeneous placeholder pages. */
  prepareFloatPage(page: number, pdf: pdfjs.PDFPageProxy) {
    const pv = this.viewer.getPageView(page - 1);
    if (pv && !pv.pdfPage) pv.setPdfPage?.(pdf);
    this.invalidateLayout();
  }

  /** Returns true when the companion pane has already been handled. */
  async goToDest(dest: string | unknown[], hint?: PageLink, ctx?: ClickContext): Promise<boolean> {
    const seq = ++this.jumpSeq;
    const doc = this.doc;
    if (!doc) return false;
    const fallback = () => this.nativeDest(dest).then(() => false, () => false);
    const link = hint ?? { dest, rect: { x: 0, y: 0, w: 0, h: 0 }, text: "", label: "", pre: "", post: "" };
    if (excludedDestination(dest) || (!ctx && !classifyFloatJumpTarget(link))) return fallback();

    const from = this.viewState;
    const current = () => seq === this.jumpSeq && this.doc === doc;
    const solve = async () => {
      const source = ctx ? await resolveOriginalLink(this, ctx.page, ctx.pageEl, ctx.anchor, ctx.annotId) : link;
      if (!source || !current() || !classifyFloatJumpTarget(source)) return null;
      const target = await this.bounds.resolveTarget(doc, this, dest);
      if (!target || !current()) return null;
      return this.bounds.resolveFloatBox(doc, source, target);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), FLOAT_SOLVE_TIMEOUT_MS);
    });
    const region = await Promise.race([solve(), timeout]).catch(() => null);
    clearTimeout(timer);
    if (!current()) return true;
    if (!region?.box) {
      this.cancelJump();
      return fallback();
    }
    const { target, box, page } = region;
    this.stateSeq++;
    this.prepareFloatPage(target.page, page);
    const layout = this.scrollLayout();
    const m = layout?.page(target.page);
    if (!layout || !m || !m.width || !m.height) return fallback();
    const pos = computeCenteredScroll(box, target, m, layout);
    this.onJump?.(from);
    this.el.scrollTop = pos.scrollTop;
    this.el.scrollLeft = pos.scrollLeft;
    this.viewer.update();
    this.onFloatJump?.({ ...target, box }, page);
    return true;
  }

  /** resolveDest resolves a named or explicit PDF destination into its
   * 1-based page number, top-left scale-1 coordinates, and page dimensions. */
  async resolveDest(dest: string | unknown[]): Promise<DestTarget | null> {
    if (!this.doc) return null;
    return resolveDestination(this.doc, dest).catch(() => null);
  }

  /** outline lists the open document's outline, each entry with the
   * place it goes to once that is read; none for a document without. */
  outline(): Promise<OutlineEntry[]> {
    const doc = this.doc;
    if (!doc) return Promise.resolve([]);
    if (this.outlineOf !== doc) {
      this.outlineOf = doc;
      this.outlineRead = readOutline(doc);
    }
    return this.outlineRead;
  }
  get page() {
    return this.viewer.currentPageNumber;
  }
  set page(n: number) {
    this.cancelJump();
    if (this.doc) this.viewer.currentPageNumber = Math.max(1, Math.min(n, this.doc.numPages));
  }
  get pages() {
    return this.doc?.numPages ?? 0;
  }
  get scale() {
    return this.viewer.currentScale;
  }
  /** Zooms at once, and draws the pages at the new scale right away. */
  set scale(s: number) {
    this.cancelJump();
    this.endFit();
    this.viewer.currentScale = clampScale(s);
    this.invalidateLayout();
  }
  get fitsWidth() {
    return this.fitPending || this.viewer.currentScaleValue === "page-width";
  }
  fitWidth() {
    this.cancelJump();
    this.endFit();
    this.viewer.currentScaleValue = "page-width";
    this.invalidateLayout();
  }
  zoom(factor: number) {
    this.zoomTo(this.scale * factor);
  }

  /** zoomTo zooms as the user does: the pages are stretched at once and
   * drawn again once the zooming stops (ZOOM_REDRAW_MS), and the point
   * `at` (in the window; the view's centre if none) stays where it is. */
  zoomTo(scale: number, at?: Point) {
    this.cancelJump();
    if (!this.doc) return;
    const c = this.el;
    const r = c.getBoundingClientRect();
    const offset = at ? { x: at.x - r.left - c.clientLeft, y: at.y - r.top - c.clientTop } : { x: c.clientWidth / 2, y: c.clientHeight / 2 };
    const point = { x: c.scrollLeft + offset.x, y: c.scrollTop + offset.y };
    const metric = this.pageMetricAt(point.y);
    const page = metric?.div ?? null;
    const f = metric && pagePoint({ left: metric.left, top: metric.top, width: metric.width, height: metric.height }, point);
    this.rescale(scale);
    if (!page || !f || !c.clientWidth) return;
    const to = anchoredScroll(f, boxOf(page), offset, { x: c.scrollWidth - c.clientWidth, y: c.scrollHeight - c.clientHeight });
    if (Math.abs(c.scrollLeft - to.x) >= 1) c.scrollLeft = to.x;
    if (Math.abs(c.scrollTop - to.y) >= 1) c.scrollTop = to.y;
  }

  /** rescale takes a scale, stretching the pages until ZOOM_REDRAW_MS
   * after the last call, when pdf.js draws them. pdf.js rounds the scale
   * to hundredths. */
  private rescale(scale: number) {
    this.endFit();
    this.viewer.updateScale({ scaleFactor: clampScale(scale) / this.viewer.currentScale, drawingDelay: ZOOM_REDRAW_MS });
    this.invalidateLayout();
    this.onStretch?.(ZOOM_REDRAW_MS);
  }

  private invalidateLayout() {
    this.layoutCache = null;
  }

  /** scrollLayout returns cached page positions and container scroll bounds,
   * building them once per scale/size/document change so scrolling never
   * forces per-frame DOM queries or offsetTop reads (#164). */
  scrollLayout(): ScrollLayout | null {
    const c = this.el;
    if (this.layoutCache && c.isConnected !== false) return this.layoutCache;
    const pages: PageMetric[] = [];
    const byPage = new Map<number, PageMetric>();
    const count = this.viewer.pagesCount;
    if (count > 0) {
      for (let i = 0; i < count; i++) {
        const pv = this.viewer.getPageView(i) as { id?: number; div?: HTMLElement } | undefined;
        const div = pv?.div;
        if (!div) continue;
        const page = pv.id ?? (Number(div.dataset?.pageNumber) || i + 1);
        const m: PageMetric = {
          page,
          div,
          top: div.offsetTop,
          height: div.offsetHeight,
          left: div.offsetLeft,
          width: div.offsetWidth,
        };
        pages.push(m);
        byPage.set(page, m);
      }
    }
    if (pages.length === 0) {
      for (const div of this.viewerEl.querySelectorAll<HTMLElement>(".page")) {
        const page = Number(div.dataset?.pageNumber) || pages.length + 1;
        const m: PageMetric = {
          page,
          div,
          top: div.offsetTop,
          height: div.offsetHeight,
          left: div.offsetLeft,
          width: div.offsetWidth,
        };
        pages.push(m);
        byPage.set(page, m);
      }
    }
    if (pages.length === 0) return null;
    const clientWidth = c.clientWidth || 0;
    const clientHeight = c.clientHeight || 0;
    const scrollHeight = c.scrollHeight || 0;
    const scrollWidth = c.scrollWidth || 0;
    const layout: ScrollLayout = {
      pages,
      page: (n) => byPage.get(n),
      clientWidth,
      clientHeight,
      maxScrollTop: Math.max(0, scrollHeight - clientHeight),
      maxScrollLeft: Math.max(0, scrollWidth - clientWidth),
    };
    if (this.pagesSettled && c.isConnected !== false && pages[0]!.height > 0) {
      this.layoutCache = layout;
    }
    return layout;
  }

  private pageMetricAt(y: number): PageMetric | null {
    const layout = this.scrollLayout();
    return layout ? findPageMetric(layout.pages, y) : null;
  }

  /** find searches the document's text for a query, as pdf.js's own find
   * bar does: all matches marked on the pages, the one shown scrolled to.
   * A new query, or the same in another document, starts from the page
   * shown, going on or back; the same again steps to the next or previous
   * match. How far it gets is told to onFind. */
  find(query: string, previous = false) {
    this.cancelJump();
    const again = query === this.findQuery && this.findDoc === this.doc && !!this.doc;
    this.findQuery = query;
    this.findDoc = this.doc;
    if (this.deferredLayers.size > 0) this.flushDeferredLayers();
    this.eventBus.dispatch("find", {
      source: this,
      type: again ? "again" : "",
      query,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious: previous,
      matchDiacritics: false,
    });
  }

  /** endFind takes the marks of the search off the pages. The next find
   * starts afresh, from the page shown then. */
  endFind() {
    if (!this.findQuery) return;
    this.findQuery = "";
    this.findDoc = null;
    this.findProgress = { current: 0, total: 0, pending: false };
    this.eventBus.dispatch("findbarclose", { source: this });
  }

  private tellFind(p: FindProgress) {
    // What comes after the search ended, as pdf.js closes it, is not news.
    if (!this.findQuery) return;
    this.findProgress = p;
    this.onFind?.(p);
  }

  /** The scale of a page's units in its div: the --total-scale-factor its
   * layers are laid out in. */
  private unitScale(n: number): number {
    const vp = (this.viewer.getPageView(n - 1) as { viewport?: { scale: number; userUnit?: number } } | undefined)?.viewport;
    return vp ? vp.scale * (vp.userUnit || 1) : 0;
  }

  /** pageUnitScale returns the scale mapping scale-1 page units to CSS px. */
  pageUnitScale(n: number): number {
    return this.unitScale(n);
  }

  /** pageSize returns page n's dimensions in scale-1 top-left page units. */
  pageSize(n: number): { w: number; h: number } | null {
    const pv = n >= 1 ? (this.viewer.getPageView(n - 1) as PageViewLike | undefined) : undefined;
    if (pv?.pdfPage) {
      const vp = pv.pdfPage.getViewport({ scale: 1 });
      return { w: vp.width, h: vp.height };
    }
    const vp = pv?.viewport;
    const f = vp ? vp.scale * (vp.userUnit || 1) : 0;
    if (vp && f > 0) return { w: vp.width / f, h: vp.height / f };
    return null;
  }

  /** top is the place at the view's top edge: the page, and how far down
   * it, in its units. */
  get top(): { page: number; y: number } {
    const c = this.el;
    const m = this.pageMetricAt(c.scrollTop);
    const page = m?.page ?? this.page;
    const f = this.unitScale(page);
    return { page, y: m && f ? Math.max(0, (c.scrollTop - m.top) / f) : 0 };
  }

  /** placeAt is the place dy pixels below the view's top edge: the page
   * there, and the fraction of it above that line. */
  placeAt(dy: number): PagePlace {
    const y = this.el.scrollTop + dy;
    const m = this.pageMetricAt(y);
    if (!m || !m.height) return { page: this.page, y: 0 };
    return { page: m.page, y: Math.max(0, Math.min(1, (y - m.top) / m.height)) };
  }

  /** revealRect scrolls the view, if it must, to show a box given in the
   * window's coordinates, a third of the way down and, if it is cut off
   * at a side, across in the middle; one that shows, away from the edges,
   * stays where it is. */
  revealRect(r: { left: number; top: number; width: number; height: number }) {
    this.cancelJump();
    const c = this.el;
    const box = c.getBoundingClientRect();
    const top = box.top + c.clientTop;
    const left = box.left + c.clientLeft;
    const margin = Math.min(48, c.clientHeight / 6);
    if (r.top < top + margin || r.top + r.height > top + c.clientHeight - margin) {
      const to = c.scrollTop + r.top - top - Math.max(margin, c.clientHeight / 3 - r.height / 2);
      c.scrollTop = Math.max(0, Math.min(to, c.scrollHeight - c.clientHeight));
    }
    if (r.left < left || r.left + r.width > left + c.clientWidth) {
      const to = c.scrollLeft + r.left - left - (c.clientWidth - r.width) / 2;
      c.scrollLeft = Math.max(0, Math.min(to, c.scrollWidth - c.clientWidth));
    }
  }

  /** revealBox scrolls the view, if it must, to show a box of page n, as
   * revealRect does, whether or not pdf.js has drawn the page. */
  revealBox(n: number, b: PageBox) {
    const p = this.pageDiv(n);
    const f = this.unitScale(n);
    if (!p || !f) return;
    const c = this.el;
    const box = c.getBoundingClientRect();
    this.revealRect({
      left: box.left + c.clientLeft + p.offsetLeft + b.x * f - c.scrollLeft,
      top: box.top + c.clientTop + p.offsetTop + b.y * f - c.scrollTop,
      width: b.w * f,
      height: b.h * f,
    });
  }

  /** ready settles once the pages of the open document are laid out. */
  get ready(): Promise<void> {
    return this.pagesReady;
  }

  /** True once `pagesinit` has completed for the currently attached document. */
  get isReady(): boolean {
    return this.pagesSettled && !!this.doc;
  }

  get viewState(): ViewState {
    const c = this.el;
    const state: ViewState = { scale: this.scale, fit: this.fitsWidth, page: 1, top: 0, x: 0.5 };
    const layout = this.scrollLayout();
    const m = layout ? findPageMetric(layout.pages, c.scrollTop) : null;
    if (m && layout) {
      state.page = m.page;
      state.top = m.height > 0 ? Math.max(0, (c.scrollTop - m.top) / m.height) : 0;
      state.x = m.width > 0 ? (c.scrollLeft + layout.clientWidth / 2 - m.left) / m.width : 0.5;
    }
    return state;
  }

  /** setViewState shows what another view shows. When pages are already laid
   * out and scale does not change, it writes scrollTop/scrollLeft synchronously
   * without yielding to microtasks or rAF (#164). Otherwise it waits for pages
   * and/or one frame after rescaling; only the latest call scrolls. */
  setViewState(s: ViewState, live = true): Promise<void> {
    this.cancelJump();
    const seq = ++this.stateSeq;
    if (this.pagesSettled && this.doc) {
      if (!this.takeScale(s, live)) {
        this.applyStateScroll(s);
        return Promise.resolve();
      }
      return this.finishSetViewState(seq, s, true, live);
    }
    return this.finishSetViewState(seq, s, false, live);
  }

  private async finishSetViewState(seq: number, s: ViewState, scaled: boolean, live: boolean): Promise<void> {
    if (!scaled) {
      await this.pagesReady;
      if (seq !== this.stateSeq || !this.doc) return;
      scaled = this.takeScale(s, live);
    }
    if (scaled) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (seq !== this.stateSeq || !this.doc) return;
      this.invalidateLayout();
    }
    this.applyStateScroll(s);
  }

  private applyStateScroll(s: ViewState) {
    const c = this.el;
    const layout = this.scrollLayout();
    const m = layout?.page(s.page);
    if (m && layout) {
      const top = clamp(m.top + s.top * m.height, 0, layout.maxScrollTop);
      const left = clamp(m.left + s.x * m.width - layout.clientWidth / 2, 0, layout.maxScrollLeft);
      const curTop = c.scrollTop;
      const curLeft = c.scrollLeft;
      if (Math.abs(curTop - top) >= 0.5) c.scrollTop = top;
      if (Math.abs(curLeft - left) >= 0.5) c.scrollLeft = left;
      return;
    }
    const p = this.pageDiv(s.page);
    if (!p) return;
    const top = clamp(p.offsetTop + s.top * p.offsetHeight, 0, (c.scrollHeight || 0) - c.clientHeight);
    const left = clamp(p.offsetLeft + s.x * p.offsetWidth - c.clientWidth / 2, 0, (c.scrollWidth || 0) - c.clientWidth);
    const curTop = c.scrollTop;
    const curLeft = c.scrollLeft;
    if (Math.abs(curTop - top) >= 0.5) c.scrollTop = top;
    if (Math.abs(curLeft - left) >= 0.5) c.scrollLeft = left;
  }

  /** restore shows a state again after the view was out of the document,
   * which reset its scroll position without a scroll event, and draws the
   * pages it then shows: pdf.js draws pages only as it sees the view scroll. */
  async restore(s: ViewState): Promise<void> {
    this.invalidateLayout();
    await this.setViewState(s, false);
    if (this.doc) this.viewer.update();
  }

  /** takeScale takes the scale of a state, and tells whether it changed. */
  private takeScale(s: ViewState, live: boolean): boolean {
    const before = this.scale;
    if (s.fit) {
      if (!this.fitsWidth) this.fitWidth();
    } else if (this.fitsWidth || Math.abs(before - s.scale) > before * 1e-3) {
      if (live) this.rescale(s.scale);
      else this.scale = s.scale;
    }
    return this.scale !== before;
  }

  /** setStripper sets the callback that provides each page's glyph-strip plan
   * (#138), or null to always render the unstripped original. */
  setStripper(fn: ((page: number) => StripPagePlan | null) | null) {
    this.stripper = fn;
  }

  /** syncStripped ensures rendered pages reflect the current strip plan.
   * Off-screen cached pages are reset cheaply so pdf.js draws them lazily if
   * scrolled back into view; visible pages redraw in place, immediately on a
   * mode switch or coalesced/throttled as streaming translations arrive. */
  syncStripped(pages: Iterable<number> | null = null, immediate = false) {
    if (!this.doc) return;
    const total = this.viewer.pagesCount;
    if (!total) return;
    const list: number[] = [];
    if (pages) {
      for (const p of pages) if (p >= 1 && p <= total) list.push(p);
    } else {
      for (let p = 1; p <= total; p++) list.push(p);
    }
    const vis = this.visiblePages();
    const visibleDirty: number[] = [];
    for (const p of list) {
      const pv = this.pageView(p);
      if (!pv || pv.renderingState === 0) continue;
      const wantKey = this.stripper?.(p)?.key ?? "";
      const curKey = this.renderedKey.get(p) ?? "";
      const activeRedraw = this.redrawTasks.get(p);
      const flight = this.inFlightKey.get(p);
      const upToDate =
        pv.renderingState === 3
          ? (activeRedraw ? activeRedraw.key === wantKey : curKey === wantKey)
          : flight === wantKey;
      if (upToDate) continue;
      if (vis.has(p)) {
        visibleDirty.push(p);
      } else {
        this.cancelRedraw(p);
        this.redrawQueue.clear([p]);
        this.renderedPages.delete(p);
        this.renderedKey.delete(p);
        this.inFlightKey.delete(p);
        this.deferredLayers.delete(p);
        this.deferredStripPages.delete(p);
        this.clearPeek(p);
        pv.reset?.();
      }
    }
    if (!visibleDirty.length) return;
    if (immediate) {
      for (const p of visibleDirty) this.deferredStripPages.delete(p);
      this.redrawQueue.flushNow(visibleDirty);
    } else if (this.scrollActive) {
      for (const p of visibleDirty) this.deferredStripPages.add(p);
    } else {
      this.redrawQueue.mark(visibleDirty);
    }
  }

  /** setPeeking toggles temporary unstripped canvases for visible stripped
   * pages while ⌥ is held (peek-original). */
  setPeeking(on: boolean) {
    if (this.peeking === on) return;
    this.peeking = on;
    if (!on) {
      for (const tasks of this.peekTasks.values()) for (const t of tasks) t.cancel();
      this.peekTasks.clear();
      for (const [page, entry] of this.peekCanvases) {
        // A draw cut short is of no use for the next press.
        if (!entry.ready) {
          this.clearPeek(page);
          continue;
        }
        entry.canvas.hidden = true;
        if (entry.detail) {
          entry.detail.remove();
          entry.detail.width = entry.detail.height = 0;
          entry.detail = undefined;
        }
      }
      // Keep at most two recently peeked pages hidden for instant repeat ⌥ taps.
      while (this.peekCanvases.size > PEEK_CACHE_MAX) {
        const oldest = this.peekCanvases.keys().next().value!;
        this.clearPeek(oldest);
      }
      return;
    }
    this.peekVisible();
  }

  /** peekVisible shows the unstripped original on the visible pages drawn
   * stripped that do not show it yet: on ⌥, and as pages scroll into view or
   * are drawn again while ⌥ is held. */
  private peekVisible() {
    if (!this.peeking || !this.doc || !this.stripper) return;
    for (const p of this.visiblePages()) {
      if ((this.renderedKey.get(p) ?? "") === "" || this.peekTasks.has(p)) continue;
      const entry = this.peekCanvases.get(p);
      if (entry && !entry.canvas.hidden) continue;
      this.showPeekForPage(p);
    }
  }

  private pageView(n: number): PageViewLike | undefined {
    return this.viewer.getPageView(n - 1) as PageViewLike | undefined;
  }

  private pageTransform(page: number, pdfPage: pdfjs.PDFPageProxy): number[] {
    let t = this.pageTransforms.get(page);
    if (!t) {
      t = pdfPage.getViewport({ scale: 1 }).transform;
      this.pageTransforms.set(page, t);
    }
    return t;
  }

  private hookPageViews() {
    const total = this.viewer.pagesCount;
    for (let i = 1; i <= total; i++) {
      const pv = this.pageView(i);
      if (pv) this.hookPageView(pv);
    }
  }

  private hookRenderingQueue() {
    const rq = (this.viewer as unknown as { renderingQueue?: RenderingQueueLike }).renderingQueue;
    if (!rq || typeof rq.renderView !== "function") return;
    const origRenderView = rq.renderView.bind(rq);
    rq.renderView = (view: { renderingState?: number }) => {
      if (this.scrollActive && view.renderingState === 0 && activeCanvasDraws > 0) {
        staggeredViews.add(this.wakeStaggered);
        return true;
      }
      return origRenderView(view);
    };
  }

  /** markScrollActivity tracks continuous scrolling. Wheel events enter active
   * scroll immediately; plain scroll events require two events within
   * SCROLL_SETTLE_MS so a single programmatic jump (goToPage) renders sharp
   * detail canvases and text/annotation layers without delay (#166). */
  private markScrollActivity(immediate: boolean) {
    const now = performance.now();
    if (immediate || this.scrollActive || now - this.lastScrollEventAt <= SCROLL_SETTLE_MS) {
      this.scrollActive = true;
      if (this.scrollTimer !== undefined) clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => this.onScrollSettled(), SCROLL_SETTLE_MS);
    }
    this.lastScrollEventAt = now;
  }

  private onScrollSettled() {
    this.scrollTimer = undefined;
    if (!this.scrollActive) return;
    this.scrollActive = false;
    if (!this.doc) return;
    this.flushDeferredLayers();
    this.viewer.update?.();
    if (this.deferredStripPages.size > 0) {
      const pages = [...this.deferredStripPages];
      this.deferredStripPages.clear();
      this.syncStripped(pages, false);
    }
  }

  private flushDeferredLayers() {
    if (this.deferredLayers.size === 0) return;
    if (!this.doc) {
      this.deferredLayers.clear();
      return;
    }
    const entries = [...this.deferredLayers.entries()];
    this.deferredLayers.clear();
    const layout = this.scrollLayout();
    const viewTop = this.el.scrollTop;
    const viewBottom = viewTop + (layout?.clientHeight ?? this.el.clientHeight ?? 0);
    const firstVis = layout ? findPageMetric(layout.pages, viewTop)?.page ?? 0 : 0;
    const lastVis = layout ? findPageMetric(layout.pages, Math.max(viewTop, viewBottom - 1))?.page ?? firstVis : firstVis;
    // Build visible pages first, then cached neighbours on the next animation frame.
    const visible: [number, DeferredPageLayers][] = [];
    const rest: [number, DeferredPageLayers][] = [];
    for (const pair of entries) {
      if (pair[0] >= firstVis && pair[0] <= lastVis) visible.push(pair);
      else rest.push(pair);
    }
    for (const [page, entry] of visible) void this.runDeferredLayers(page, entry);
    if (rest.length > 0) {
      requestAnimationFrame(() => {
        if (!this.doc) return;
        if (this.scrollActive) {
          for (const [page, entry] of rest) {
            if (!this.deferredLayers.has(page)) this.deferredLayers.set(page, entry);
          }
          return;
        }
        for (const [page, entry] of rest) void this.runDeferredLayers(page, entry);
      });
    }
  }

  private async runDeferredLayers(page: number, entry: DeferredPageLayers) {
    const pv = this.pageView(page);
    if (!this.doc || !pv || pv.renderingState !== 3) return;
    if (entry.tl && pv.textLayer === entry.tl && entry.origTLRender) {
      const opts = entry.tlOpts && pv.viewport ? { ...entry.tlOpts, viewport: pv.viewport } : entry.tlOpts;
      await entry.origTLRender.call(entry.tl, opts).catch(() => {});
      if (this.doc && pv.renderingState === 3 && pv.textLayer === entry.tl) {
        this.eventBus.dispatch("textlayerrendered", { source: pv, pageNumber: page, error: null });
      }
    }
    if (!this.doc || pv.renderingState !== 3) return;
    if (entry.al && pv.annotationLayer === entry.al && entry.origALRender) {
      const opts = entry.alOpts && pv.viewport ? { ...entry.alOpts, viewport: pv.viewport } : entry.alOpts;
      await entry.origALRender.call(entry.al, opts).catch(() => {});
      if (this.doc && pv.renderingState === 3 && pv.annotationLayer === entry.al) {
        this.eventBus.dispatch("annotationlayerrendered", { source: pv, pageNumber: page, error: null });
      }
    }
  }

  /** evictOffscreenPages resets rendered pages further than CACHE_PAGE_MARGIN
   * from the visible range so pdf.js's 10-page default cache does not accumulate
   * huge off-screen canvas backing stores (#166). */
  private evictOffscreenPages() {
    if (!this.doc || this.renderedPages.size === 0) return;
    const layout = this.scrollLayout();
    if (!layout || layout.clientHeight <= 0) return;
    const viewTop = this.el.scrollTop;
    const viewBottom = viewTop + layout.clientHeight;
    const first = findPageMetric(layout.pages, viewTop)?.page;
    const last = findPageMetric(layout.pages, Math.max(viewTop, viewBottom - 1))?.page;
    if (!first || !last) return;
    const lo = first - CACHE_PAGE_MARGIN;
    const hi = last + CACHE_PAGE_MARGIN;
    const current = this.viewer.currentPageNumber;
    for (const p of [...this.renderedPages]) {
      if ((p >= lo && p <= hi) || p === current) continue;
      this.renderedPages.delete(p);
      this.cancelRedraw(p);
      this.redrawQueue.clear([p]);
      this.renderedKey.delete(p);
      this.inFlightKey.delete(p);
      this.deferredLayers.delete(p);
      this.deferredStripPages.delete(p);
      this.clearPeek(p);
      const pv = this.pageView(p);
      if (pv && pv.renderingState !== 0) pv.reset?.();
    }
  }

  private hookPageView(pv: PageViewLike) {
    if (typeof pv._drawCanvas !== "function" || this.hookedViews.has(pv)) return;
    this.hookedViews.add(pv);
    const self = this;
    const origDrawCanvas = pv._drawCanvas;
    pv._drawCanvas = function (options: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) {
      const page = this.id;
      self.renderedPages.add(page);
      self.cancelRedraw(page);
      self.redrawQueue.clear([page]);
      self.deferredLayers.delete(page);
      self.deferredStripPages.delete(page);
      self.clearPeek(page);
      const plan = self.stripper?.(page) ?? null;
      const key = plan?.key ?? "";
      self.inFlightKey.set(page, key);
      let getStripped: () => Set<number> = () => EMPTY_SET;
      const wrappedFinish = (rt: unknown) => {
        if (self.inFlightKey.get(page) === key) self.inFlightKey.delete(page);
        self.renderedKey.set(page, key);
        self.onPageStripped?.(page, getStripped());
        onFinish(rt);
        // Drawn again while ⌥ is held: the original shows on it too.
        if (key) self.peekVisible();
      };
      const wrappedCancel = () => {
        if (self.inFlightKey.get(page) === key) self.inFlightKey.delete(page);
        onCancel();
      };
      activeCanvasDraws++;
      let done = false;
      const releaseDraw = () => {
        if (done) return;
        done = true;
        activeCanvasDraws = Math.max(0, activeCanvasDraws - 1);
        scheduleStaggeredDraw();
      };
      let p: Promise<void>;
      try {
        p = origDrawCanvas.call(this, options, wrappedCancel, wrappedFinish);
      } catch (err) {
        releaseDraw();
        throw err;
      }
      if (plan && plan.zones.length > 0 && this.renderTask && this.pdfPage) {
        const hook = attachGlyphStripper(this.renderTask, self.pageTransform(page, this.pdfPage), plan);
        if (hook.ok) getStripped = hook.stripped;
      }
      if (p && typeof p.finally === "function") {
        void p.finally(releaseDraw);
      } else {
        releaseDraw();
      }
      return p;
    };
    if (typeof pv.updateVisibleArea === "function") {
      const origUpdate = pv.updateVisibleArea;
      pv.updateVisibleArea = function (visibleArea: unknown, ...rest: unknown[]) {
        // Defer detailView creation/updates during active scrolling so detail
        // canvases do not thrash; still pass null to drop off-screen detail views.
        if (self.scrollActive && visibleArea != null) return;
        const r = origUpdate.call(this, visibleArea, ...rest);
        if (this.detailView) self.hookDetailView(this.detailView);
        return r;
      };
    }
    if (typeof pv.draw === "function") {
      const origDraw = pv.draw;
      pv.draw = function (...args: unknown[]) {
        const pr = origDraw.apply(this, args);
        self.hookPageLayers(this);
        return pr;
      };
    }
    if (typeof pv.reset === "function") {
      const origReset = pv.reset;
      pv.reset = function (opts) {
        self.deferredLayers.delete(this.id);
        return origReset.call(this, opts);
      };
    }
  }

  private hookPageLayers(pv: PageViewLike) {
    const self = this;
    const page = pv.id;
    const tl = pv.textLayer;
    if (tl && typeof tl.render === "function" && !this.hookedViews.has(tl)) {
      this.hookedViews.add(tl);
      const origTLRender = tl.render;
      tl.render = function (opts?: Record<string, unknown>) {
        if (!self.scrollActive || self.findQuery) {
          return origTLRender.call(this, opts);
        }
        const cur = self.deferredLayers.get(page) ?? {};
        cur.tl = tl;
        cur.origTLRender = origTLRender;
        cur.tlOpts = opts;
        self.deferredLayers.set(page, cur);
        return Promise.resolve();
      };
    }
    const al = pv.annotationLayer;
    if (al && typeof al.render === "function" && !this.hookedViews.has(al)) {
      this.hookedViews.add(al);
      const origALRender = al.render;
      al.render = function (opts?: Record<string, unknown>) {
        if (!self.scrollActive || self.findQuery) {
          return origALRender.call(this, opts);
        }
        const cur = self.deferredLayers.get(page) ?? {};
        cur.al = al;
        cur.origALRender = origALRender;
        cur.alOpts = opts;
        self.deferredLayers.set(page, cur);
        return Promise.resolve();
      };
    }
  }

  private hookDetailView(dv: DetailViewLike) {
    if (typeof dv._drawCanvas !== "function" || this.hookedViews.has(dv)) return;
    this.hookedViews.add(dv);
    const self = this;
    const origDraw = dv._drawCanvas;
    dv._drawCanvas = function (options: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) {
      const page = this.id;
      const plan = self.stripper?.(page) ?? null;
      // Snap pdf.js's detail canvas origin and dimensions to integer CSS pixels
      // relative to the rendered page box so WebKit composites it 1:1 onto
      // device pixels without subpixel resampling softness (#166).
      const opts = options as { canvas?: HTMLCanvasElement; transform?: number[]; viewport?: { width: number; height: number } } | null;
      const pv = self.pageView(page);
      if (opts?.canvas && opts.transform && opts.viewport && opts.transform[0]! > 0 && opts.transform[3]! > 0) {
        const sx = opts.transform[0]!;
        const sy = opts.transform[3]!;
        const vw = opts.viewport.width;
        const vh = opts.viewport.height;
        const baseW = pv?.div?.offsetWidth || vw;
        const baseH = pv?.div?.offsetHeight || vh;
        const minX = -opts.transform[4]! / sx;
        const minY = -opts.transform[5]! / sy;
        const w = opts.canvas.width / sx;
        const h = opts.canvas.height / sy;
        const snapX = Math.max(0, Math.floor(minX));
        const snapY = Math.max(0, Math.floor(minY));
        const snapW = Math.min(Math.max(1, Math.round(baseW) - snapX), Math.max(1, Math.ceil(minX + w) - snapX));
        const snapH = Math.min(Math.max(1, Math.round(baseH) - snapY), Math.max(1, Math.ceil(minY + h) - snapY));
        opts.canvas.width = Math.round(snapW * sx);
        opts.canvas.height = Math.round(snapH * sy);
        opts.transform[4] = -snapX * sx;
        opts.transform[5] = -snapY * sy;
        const st = opts.canvas.style;
        st.left = `${(snapX * 100) / baseW}%`;
        st.top = `${(snapY * 100) / baseH}%`;
        st.width = `${(snapW * 100) / baseW}%`;
        st.height = `${(snapH * 100) / baseH}%`;
      }
      const p = origDraw.call(this, options, onCancel, onFinish);
      if (plan && plan.zones.length > 0 && this.renderTask && this.pdfPage) {
        attachGlyphStripper(this.renderTask, self.pageTransform(page, this.pdfPage), plan);
      }
      return p;
    };
  }

  /** redrawVisiblePage redraws a visible page's canvas in place without
   * tearing down .textLayer, .annotationLayer or .tr-layer, so selection,
   * find highlights and translations never flicker during streaming. */
  private redrawVisiblePage(page: number) {
    if (!this.doc) return;
    const pv = this.pageView(page);
    if (!pv || !pv.pdfPage || pv.renderingState === 0) return;
    const plan = this.stripper?.(page) ?? null;
    const wantKey = plan?.key ?? "";
    if (pv.renderingState === 1 || pv.renderingState === 2) {
      if (this.inFlightKey.get(page) === wantKey) return;
      pv.reset?.({
        keepAnnotationLayer: true,
        keepAnnotationEditorLayer: true,
        keepXfaLayer: true,
        keepTextLayer: true,
        keepCanvasWrapper: true,
      });
      this.viewer.update();
      return;
    }
    const prevCanvas = pv.canvas;
    const viewport = pv.viewport;
    if (!prevCanvas || !prevCanvas.isConnected || !viewport || !prevCanvas.width || !prevCanvas.height) return;
    if (this.redrawTasks.get(page)?.key === wantKey) return;
    if (!this.redrawTasks.has(page) && (this.renderedKey.get(page) ?? "") === wantKey) return;
    this.cancelRedraw(page);

    const newCanvas = document.createElement("canvas");
    newCanvas.setAttribute("role", "presentation");
    newCanvas.width = prevCanvas.width;
    newCanvas.height = prevCanvas.height;
    if (prevCanvas.style.transform) newCanvas.style.transform = prevCanvas.style.transform;

    const os = pv.outputScale;
    const transform = os?.scaled ? [os.sx, 0, 0, os.sy, 0, 0] : null;
    const opts = pv._getRenderingContext?.(newCanvas, transform, false, false);
    if (!opts) return;
    const task = pv.pdfPage.render(opts as Parameters<pdfjs.PDFPageProxy["render"]>[0]);
    let getStripped: () => Set<number> = () => EMPTY_SET;
    if (plan && plan.zones.length > 0) {
      const hook = attachGlyphStripper(task, this.pageTransform(page, pv.pdfPage), plan);
      if (hook.ok) getStripped = hook.stripped;
    }
    const entry = { task, key: wantKey };
    this.redrawTasks.set(page, entry);
    this.redrawQueue.begin(page);
    void task.promise
      .then(
        () => {
          if (this.redrawTasks.get(page) !== entry) return;
          if (!this.doc || pv.canvas !== prevCanvas || !prevCanvas.isConnected || pv.viewport !== viewport || pv.renderingState !== 3) {
            newCanvas.width = newCanvas.height = 0;
            return;
          }
          // Keep pdf.js's structTree accessibility nodes attached inside the canvas.
          if (prevCanvas.firstChild) newCanvas.append(...prevCanvas.childNodes);
          prevCanvas.replaceWith(newCanvas);
          prevCanvas.width = prevCanvas.height = 0;
          pv.canvas = newCanvas;
          this.renderedKey.set(page, wantKey);
          if (wantKey === "") this.clearPeek(page);
          else this.peekVisible();
          this.onPageStripped?.(page, getStripped());
          this.onPageRendered?.(page, pv.div, true);
          // The detail canvas over a zoomed-in page was drawn for the plan
          // before: it goes at once, the page showing through less sharp
          // until it is drawn again, rather than old glyphs under new blocks.
          if (pv.detailView?.canvas) {
            pv.detailView.reset?.();
            this.viewer.update();
          }
        },
        () => {
          newCanvas.width = newCanvas.height = 0;
        },
      )
      .finally(() => {
        if (this.redrawTasks.get(page) === entry) this.redrawTasks.delete(page);
        this.redrawQueue.end(page);
      });
  }

  private cancelRedraw(page: number) {
    const r = this.redrawTasks.get(page);
    if (!r) return;
    this.redrawTasks.delete(page);
    r.task.cancel();
  }

  private visiblePages(): Set<number> {
    const out = new Set<number>();
    const cr = this.el.getBoundingClientRect();
    if (!cr.width || !cr.height) return out;
    for (const div of this.viewerEl.querySelectorAll<HTMLElement>(".page[data-page-number]")) {
      const r = div.getBoundingClientRect();
      if (r.bottom > cr.top && r.top < cr.bottom && r.right > cr.left && r.left < cr.right) {
        out.add(Number(div.dataset.pageNumber));
      }
    }
    return out;
  }

  private showPeekForPage(page: number) {
    const pv = this.pageView(page);
    if (!pv?.canvas || !pv.pdfPage || !pv.viewport || !pv._getRenderingContext) return;
    const wrapper = pv.div.querySelector<HTMLElement>(":scope > .canvasWrapper");
    if (!wrapper) return;
    const w = pv.canvas.width;
    const h = pv.canvas.height;
    const scale = pv.viewport.scale;
    const viewport = pv.viewport;
    if (!w || !h) return;

    const nightLayer = wrapper.querySelector(":scope > .night-images");
    const insert = (c: HTMLCanvasElement) => (nightLayer ? wrapper.insertBefore(c, nightLayer) : wrapper.appendChild(c));
    const tasks: { cancel(): void }[] = [];
    // Until the original is drawn, the page keeps its translations showing
    // (.peek-wait): the stripped canvas alone would show blank paragraphs.
    let waiting = 0;
    const settle = () => {
      if (--waiting === 0) pv.div.classList.remove("peek-wait");
    };
    const track = (task: { promise: Promise<unknown>; cancel(): void }, done: () => void) => {
      tasks.push(task);
      waiting++;
      pv.div.classList.add("peek-wait");
      void task.promise.then(
        () => {
          if (this.peeking && pv.viewport === viewport) done();
          settle();
        },
        settle,
      ).finally(() => {
        const pending = this.peekTasks.get(page);
        if (!pending) return;
        const i = pending.indexOf(task);
        if (i >= 0) pending.splice(i, 1);
        if (pending.length === 0) this.peekTasks.delete(page);
      });
    };

    let cached = this.peekCanvases.get(page);
    if (cached?.ready && cached.w === w && cached.h === h && cached.scale === scale && cached.canvas.parentElement === wrapper) {
      cached.canvas.hidden = false;
    } else {
      this.clearPeek(page);
      const peek = document.createElement("canvas");
      peek.className = "peek-canvas";
      peek.hidden = true;
      peek.width = w;
      peek.height = h;
      if (pv.canvas.style.transform) peek.style.transform = pv.canvas.style.transform;
      insert(peek);
      const entry: PeekEntry = { canvas: peek, w, h, scale, ready: false };
      cached = entry;
      this.peekCanvases.set(page, entry);
      const os = pv.outputScale;
      const transform = os?.scaled ? [os.sx, 0, 0, os.sy, 0, 0] : null;
      const task = pv.pdfPage.render(pv._getRenderingContext(peek, transform, false, false) as Parameters<pdfjs.PDFPageProxy["render"]>[0]);
      track(task, () => {
        if (!peek.isConnected) return;
        entry.ready = true;
        peek.hidden = false;
      });
    }

    // At high zoom, also render an unstripped detail canvas over the visible crop.
    const d = pv.detailView?.canvas;
    if (d && d.isConnected && d.width && d.height && !cached.detail) {
      const lf = parseFloat(d.style.left) / 100;
      const tf = parseFloat(d.style.top) / 100;
      const wf = parseFloat(d.style.width) / 100;
      const hf = parseFloat(d.style.height) / 100;
      if (Number.isFinite(lf) && Number.isFinite(tf) && wf > 0 && hf > 0) {
        const pd = document.createElement("canvas");
        pd.className = "peek-detail-canvas";
        pd.hidden = true;
        pd.width = d.width;
        pd.height = d.height;
        Object.assign(pd.style, { left: d.style.left, top: d.style.top, width: d.style.width, height: d.style.height });
        insert(pd);
        cached.detail = pd;
        const bw = pv.div.offsetWidth || viewport.width;
        const bh = pv.div.offsetHeight || viewport.height;
        const sx = d.width / (wf * bw);
        const sy = d.height / (hf * bh);
        const transform = [sx, 0, 0, sy, -lf * bw * sx, -tf * bh * sy];
        const dTask = pv.pdfPage.render(pv._getRenderingContext(pd, transform, false, false) as Parameters<pdfjs.PDFPageProxy["render"]>[0]);
        track(dTask, () => {
          if (pd.isConnected) pd.hidden = false;
        });
      }
    }
    if (tasks.length) this.peekTasks.set(page, tasks);
  }

  private clearPeek(page?: number) {
    if (page !== undefined) {
      const ts = this.peekTasks.get(page);
      if (ts) {
        for (const t of ts) t.cancel();
        this.peekTasks.delete(page);
      }
      const entry = this.peekCanvases.get(page);
      if (entry) {
        entry.canvas.remove();
        entry.canvas.width = entry.canvas.height = 0;
        if (entry.detail) {
          entry.detail.remove();
          entry.detail.width = entry.detail.height = 0;
        }
        this.peekCanvases.delete(page);
      }
      return;
    }
    for (const ts of this.peekTasks.values()) for (const t of ts) t.cancel();
    this.peekTasks.clear();
    for (const entry of this.peekCanvases.values()) {
      entry.canvas.remove();
      entry.canvas.width = entry.canvas.height = 0;
      if (entry.detail) {
        entry.detail.remove();
        entry.detail.width = entry.detail.height = 0;
      }
    }
    this.peekCanvases.clear();
  }

  private resetStripState() {
    if (this.scrollTimer !== undefined) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = undefined;
    }
    this.scrollActive = false;
    this.lastScrollEventAt = -Infinity;
    staggeredViews.delete(this.wakeStaggered);
    this.renderedPages.clear();
    this.deferredLayers.clear();
    this.deferredStripPages.clear();
    for (const r of this.redrawTasks.values()) r.task.cancel();
    this.redrawTasks.clear();
    this.redrawQueue.clear();
    this.renderedKey.clear();
    this.inFlightKey.clear();
    this.pageTransforms.clear();
    this.clearPeek();
  }

  /** imageCoords returns where a page (1-based) drew its images, as
   * pdf.js records them on its first draw (see nightimages.ts), or null
   * before it is drawn. */
  imageCoords(n: number): ArrayLike<number> | null {
    return (this.viewer.getPageView(n - 1) as { imageCoordinates?: ArrayLike<number> | null } | undefined)?.imageCoordinates ?? null;
  }

  /** pageDivs lists the elements of the pages, drawn or not. */
  pageDivs(): { page: number; div: HTMLElement }[] {
    return [...this.viewerEl.querySelectorAll<HTMLElement>(".page[data-page-number]")].map((div) => ({ page: Number(div.dataset.pageNumber), div }));
  }

  /** pageDiv returns the element of a page (1-based). */
  pageDiv(n: number): HTMLElement | null {
    const cached = this.layoutCache?.page(n)?.div;
    if (cached && cached.isConnected !== false) return cached;
    const pv = n >= 1 ? (this.viewer.getPageView(n - 1) as { div?: HTMLElement } | undefined) : undefined;
    if (pv?.div) return pv.div;
    return this.viewerEl.querySelector?.<HTMLElement>(`.page[data-page-number="${n}"]`) ?? null;
  }

  /** extractText returns the text of each page, lines kept apart; once
   * stop tells it to, it gives up between pages and returns none. */
  async extractText(stop: () => boolean = () => false): Promise<string[]> {
    const doc = this.doc;
    if (!doc) return [];
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      if (stop() || this.doc !== doc) return [];
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let s = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        s += item.str;
        if (item.hasEOL) s += "\n";
      }
      out.push(s.replace(/[ \t]+\n/g, "\n"));
      page.cleanup();
    }
    return out;
  }

  /** selection describes the user's selection inside this view, if any. */
  selection(): SelectionInfo | null {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!this.el.contains(range.commonAncestorContainer)) return null;
    const text = sel.toString().replace(/\s+\n/g, "\n").trim();
    if (!text) return null;
    const startEl = elementOf(range.startContainer)!;
    const pageEl = startEl.closest<HTMLElement>(".page");
    // A selection in the translation layer reads its context from there.
    const trLayer = startEl.closest<HTMLElement>(".tr-layer");
    const layer = trLayer ?? pageEl?.querySelector<HTMLElement>(".textLayer");
    const page = Number(pageEl?.dataset.pageNumber ?? this.page);
    let before = "";
    let after = "";
    if (layer) {
      const pre = document.createRange();
      pre.selectNodeContents(layer);
      pre.setEnd(range.startContainer, range.startOffset);
      before = layerText(pre).slice(-1600);
      const post = document.createRange();
      post.selectNodeContents(layer);
      // The selection may end on another page: then nothing follows on this one.
      if (layer.contains(range.endContainer)) {
        post.setStart(range.endContainer, range.endOffset);
        after = layerText(post).slice(0, 900);
      }
    }
    return { text, page, before, after, rect: range.getBoundingClientRect(), translated: !!trLayer };
  }
}

/** Maximum number of recently peeked pages whose unstripped canvas is kept
 * hidden for instant repeat ⌥ presses. */
const PEEK_CACHE_MAX = 1;

/** A page's unstripped canvas for ⌥ peek-original, and the size it was drawn
 * at; ready once pdf.js finished drawing it, so a draw cut short by letting
 * go of ⌥ is never shown on the next press. */
interface PeekEntry {
  canvas: HTMLCanvasElement;
  detail?: HTMLCanvasElement;
  w: number;
  h: number;
  scale: number;
  ready: boolean;
}
const EMPTY_SET: Set<number> = new Set();

/** Internal shape of pdf.js's PDFPageDetailView used for glyph stripping. */
interface DetailViewLike {
  id: number;
  canvas: HTMLCanvasElement | null;
  pdfPage: pdfjs.PDFPageProxy | null;
  renderTask: unknown;
  _drawCanvas?: (options: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) => Promise<void>;
  reset?: (opts?: { keepCanvas?: boolean }) => void;
}

/** Internal shape of pdf.js's PDFRenderingQueue used to stagger split draws. */
interface RenderingQueueLike {
  renderView?: (view: { renderingState?: number }) => boolean;
}

interface LayerBuilderLike {
  render?: (opts?: Record<string, unknown>) => Promise<void>;
}

interface DeferredPageLayers {
  tl?: LayerBuilderLike;
  origTLRender?: (opts?: Record<string, unknown>) => Promise<void>;
  tlOpts?: Record<string, unknown>;
  al?: LayerBuilderLike;
  origALRender?: (opts?: Record<string, unknown>) => Promise<void>;
  alOpts?: Record<string, unknown>;
}

/** Internal shape of pdf.js's PDFPageView used for glyph stripping and in-place redraw. */
interface PageViewLike {
  id: number;
  div: HTMLElement;
  canvas: HTMLCanvasElement | null;
  pdfPage: pdfjs.PDFPageProxy | null;
  viewport?: { width: number; height: number; scale: number; userUnit?: number };
  outputScale?: { sx: number; sy: number; scaled: boolean };
  renderingState: number;
  renderTask: unknown;
  detailView?: DetailViewLike | null;
  textLayer?: LayerBuilderLike | null;
  annotationLayer?: LayerBuilderLike | null;
  draw?: (...args: unknown[]) => Promise<void>;
  _drawCanvas?: (options: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) => Promise<void>;
  _getRenderingContext?: (canvas: HTMLCanvasElement, transform: number[] | null, recordOps: boolean, recordImages: boolean) => unknown;
  updateVisibleArea?: (...args: unknown[]) => unknown;
  reset?: (opts?: {
    keepAnnotationLayer?: boolean;
    keepAnnotationEditorLayer?: boolean;
    keepXfaLayer?: boolean;
    keepTextLayer?: boolean;
    keepCanvasWrapper?: boolean;
  }) => void;
}

/** clipboardText is the text to copy for a selection's text: the
 * original's lines joined into paragraphs, its ligatures spelled out as
 * pdf.js would. The translation has no line breaks of its own, only
 * those between its blocks, and keeps them. */
export function clipboardText(text: string, translated: boolean): string {
  return translated ? text : unwrapLines(pdfjs.normalizeUnicode(text).replaceAll("\0", ""));
}

/** readBody reads a response's bytes, telling how many have come, of
 * how many if the response says. It returns null, having stopped, once
 * the read is stale. */
async function readBody(resp: Response, stale: () => boolean, onProgress?: (p: LoadProgress) => void): Promise<Uint8Array | null> {
  const size = Number(resp.headers.get("Content-Length"));
  const total = Number.isFinite(size) && size > 0 ? size : null;
  const reader = onProgress ? resp.body?.getReader() : undefined;
  if (!reader) {
    const data = new Uint8Array(await resp.arrayBuffer());
    return stale() ? null : data;
  }
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  onProgress?.({ loaded, total });
  for (;;) {
    const { done, value } = await reader.read();
    if (stale()) {
      void reader.cancel().catch(() => {});
      return null;
    }
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.({ loaded, total });
  }
  return joinChunks(chunks, loaded);
}

/** readOutline reads a document's outline, and where each entry goes:
 * the page, and how far down it, to tell the section shown. An entry whose
 * destination cannot be read still goes there as a link would. */
async function readOutline(doc: pdfjs.PDFDocumentProxy): Promise<OutlineEntry[]> {
  const entries = flattenOutline(await doc.getOutline().catch(() => null));
  await Promise.all(entries.map(async (e) => (e.at = e.dest ? await destPlace(doc, e.dest).catch(() => null) : null)));
  return entries;
}

/** A resolved internal PDF destination in top-left scale-1 page units. */
export interface DestTarget {
  page: number;
  /** X coordinate in top-left page units, or null when the destination did not specify X. */
  x: number | null;
  /** Y coordinate in top-left page units (0 when the destination did not specify Y). */
  y: number;
  pageW: number;
  pageH: number;
}

/** resolveDestination resolves a named or explicit PDF destination into its
 * 1-based page number and top-left scale-1 coordinates. */
async function resolveDestination(doc: pdfjs.PDFDocumentProxy, dest: string | unknown[]): Promise<DestTarget | null> {
  const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return null;
  const ref = explicit[0];
  const n = Number.isInteger(ref)
    ? (ref as number) + 1
    : ref && typeof ref === "object"
      ? (doc.cachedPageNumber(ref as { num: number; gen: number }) || (await doc.getPageIndex(ref as { num: number; gen: number })) + 1)
      : 0;
  if (!(n >= 1 && n <= doc.numPages)) return null;
  const { x, y } = destPoint(explicit);
  const vp = (await doc.getPage(n)).getViewport({ scale: 1 });
  const [vx, vy] = vp.convertToViewportPoint(x ?? 0, y ?? 0);
  return {
    page: n,
    x: x === null ? null : Math.max(0, Math.min(vp.width, vx)),
    y: y === null ? 0 : Math.max(0, Math.min(vp.height, vy)),
    pageW: vp.width,
    pageH: vp.height,
  };
}

/** destPlace finds where a destination is: its page, and the fraction of
 * the page's height above the point it shows at the top. */
async function destPlace(doc: pdfjs.PDFDocumentProxy, dest: string | unknown[]): Promise<PagePlace | null> {
  const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return null;
  const ref = explicit[0];
  const n = Number.isInteger(ref)
    ? (ref as number) + 1
    : ref && typeof ref === "object"
      ? (doc.cachedPageNumber(ref as { num: number; gen: number }) || (await doc.getPageIndex(ref as { num: number; gen: number })) + 1)
      : 0;
  if (!(n >= 1 && n <= doc.numPages)) return null;
  const { x, y } = destPoint(explicit);
  if (y === null) return { page: n, y: 0 };
  const vp = (await doc.getPage(n)).getViewport({ scale: 1 });
  const [, top] = vp.convertToViewportPoint(x ?? 0, y);
  return { page: n, y: vp.height ? clamp(top / vp.height, 0, 1) : 0 };
}

/** A panel's edge is being dragged (see main.ts). */
function dragging(): boolean {
  return document.body.classList.contains("resizing");
}

function boxOf(el: HTMLElement): Box {
  return { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
}

function elementOf(n: Node): Element | null {
  return n instanceof Element ? n : n.parentElement;
}

/** layerText reads a range of a text layer, turning line breaks into "\n". */
function layerText(range: Range): string {
  const frag = range.cloneContents();
  let s = "";
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) s += n.textContent;
    else if (n.nodeName === "BR") s += "\n";
    else {
      n.childNodes.forEach(walk);
      if (n instanceof HTMLElement && n.classList.contains("tr-block")) s += "\n";
    }
  };
  walk(frag);
  return s;
}
