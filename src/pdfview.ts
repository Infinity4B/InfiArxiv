// PdfView wraps pdf.js's viewer: lazy page rendering, a selectable text
// layer, zoom, and text extraction for the assistant.
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { EventBus, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import "pdfjs-dist/web/pdf_viewer.css";
import { LibraryService } from "./mygo";
import { h } from "./ui";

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

export class PdfView {
  readonly el: HTMLDivElement;
  private viewerEl: HTMLDivElement;
  private eventBus = new EventBus();
  private linkService: PDFLinkService;
  private viewer: PDFViewer;
  private doc: pdfjs.PDFDocumentProxy | null = null;
  private loadingTask: pdfjs.PDFDocumentLoadingTask | null = null;
  onPage: ((page: number, total: number) => void) | null = null;
  onScale: ((scale: number) => void) | null = null;
  /** Called when pdf.js has drawn a page (again), e.g. to add a layer. */
  onPageRendered: ((page: number, div: HTMLElement) => void) | null = null;
  /** Called when the user scrolls this view: wheel, keys, touch, scroll bar. */
  onUserInput: (() => void) | null = null;

  constructor() {
    // pdf.js sizes its invisible text layer by measuring text on a canvas,
    // where generic families such as sans-serif resolve as for English;
    // under the app's lang="zh-CN" the page would resolve them to a wider
    // Chinese font, and selections would drift from the printed glyphs.
    // (On the container: pdf.js resets the viewer's own lang.)
    this.viewerEl = h("div.pdfViewer");
    this.el = h("div.pdf-container", { lang: "en" }, this.viewerEl);
    this.linkService = new PDFLinkService({ eventBus: this.eventBus });
    this.viewer = new PDFViewer({
      container: this.el,
      viewer: this.viewerEl,
      eventBus: this.eventBus,
      linkService: this.linkService,
      // The page CSS has no border; pdf.js must not offset by one.
      removePageBorders: true,
      textLayerMode: 1,
      // pdf.js would draw the selection itself, offset from the text; the
      // text layer's own selection follows the glyphs.
      enableSelectionRendering: false,
      annotationMode: pdfjs.AnnotationMode.ENABLE,
    });
    this.linkService.setViewer(this.viewer);
    this.eventBus.on("pagesinit", () => {
      this.viewer.currentScaleValue = "page-width";
    });
    this.eventBus.on("pagechanging", (e: { pageNumber: number }) => {
      this.onPage?.(e.pageNumber, this.viewer.pagesCount);
    });
    this.eventBus.on("scalechanging", (e: { scale: number }) => this.onScale?.(e.scale));
    const rendered = (e: { pageNumber: number; source: { div: HTMLElement } }) => this.onPageRendered?.(e.pageNumber, e.source.div);
    this.eventBus.on("pagerendered", rendered);
    this.eventBus.on("textlayerrendered", rendered);
    const input = () => this.onUserInput?.();
    for (const ev of ["wheel", "pointerdown", "touchstart", "keydown"]) this.el.addEventListener(ev, input, { passive: true });
    // Keep "fit width" fitting when the panels around the view change size.
    let lastWidth = 0;
    let frame = 0;
    new ResizeObserver(() => {
      // Refit in the next frame, not inside the observer's own callback.
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const w = this.el.clientWidth;
        if (!this.doc || w === 0 || Math.abs(w - lastWidth) < 2) return;
        lastWidth = w;
        if (this.viewer.currentScaleValue === "page-width") this.viewer.currentScaleValue = "page-width";
      });
    }).observe(this.el);
    // External links open in the browser, not in the app's window.
    this.el.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a") as HTMLAnchorElement | null;
      if (a && /^https?:/.test(a.href)) {
        e.preventDefault();
        e.stopPropagation();
        void LibraryService.openExternal(a.href);
      }
    }, true);
  }

  async load(url: string, page = 1): Promise<pdfjs.PDFDocumentProxy> {
    await this.close();
    // The PDF is read in the page and handed to pdf.js as bytes, so the
    // worker never has to reach the custom scheme itself.
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`PDF 无法读取（HTTP ${resp.status}）`);
    const data = new Uint8Array(await resp.arrayBuffer());
    const assets = new URL("pdfjs/", document.baseURI).href;
    this.loadingTask = pdfjs.getDocument({
      data,
      cMapUrl: assets + "cmaps/",
      standardFontDataUrl: assets + "standard_fonts/",
      wasmUrl: assets + "wasm/",
      iccUrl: assets + "iccs/",
      enableXfa: false,
    });
    const doc = await this.loadingTask.promise;
    this.doc = doc;
    this.viewer.setDocument(doc);
    this.linkService.setDocument(doc);
    if (page > 1) {
      this.eventBus.on("pagesinit", () => {
        this.viewer.currentPageNumber = Math.min(page, doc.numPages);
      }, { once: true });
    }
    return doc;
  }

  async close() {
    if (this.loadingTask) {
      await this.loadingTask.destroy().catch(() => {});
      this.loadingTask = null;
    }
    if (this.doc) {
      this.viewer.setDocument(null as unknown as pdfjs.PDFDocumentProxy);
      this.linkService.setDocument(null);
      this.doc = null;
    }
  }

  get document() {
    return this.doc;
  }
  get page() {
    return this.viewer.currentPageNumber;
  }
  set page(n: number) {
    if (this.doc) this.viewer.currentPageNumber = Math.max(1, Math.min(n, this.doc.numPages));
  }
  get pages() {
    return this.doc?.numPages ?? 0;
  }
  get scale() {
    return this.viewer.currentScale;
  }
  set scale(s: number) {
    this.viewer.currentScale = Math.max(0.3, Math.min(s, 5));
  }
  fitWidth() {
    this.viewer.currentScaleValue = "page-width";
  }
  zoom(factor: number) {
    this.scale = this.scale * factor;
  }

  /** Position as page plus fraction through it, for syncing two views. */
  get position(): number {
    const c = this.el;
    const pages = this.viewerEl.querySelectorAll<HTMLElement>(".page");
    const top = c.scrollTop;
    for (const p of pages) {
      if (p.offsetTop + p.offsetHeight > top) {
        const n = Number(p.dataset.pageNumber ?? 1);
        return n + Math.max(0, (top - p.offsetTop) / p.offsetHeight);
      }
    }
    return 1;
  }
  set position(pos: number) {
    const n = Math.floor(pos);
    const p = this.pageDiv(n);
    if (!p) return;
    const top = p.offsetTop + (pos - n) * p.offsetHeight;
    if (Math.abs(this.el.scrollTop - top) >= 1) this.el.scrollTop = top;
  }

  /** pageDiv returns the element of a page (1-based). */
  pageDiv(n: number): HTMLElement | null {
    return this.viewerEl.querySelector<HTMLElement>(`.page[data-page-number="${n}"]`);
  }

  /** extractText returns the text of each page, lines kept apart. */
  async extractText(): Promise<string[]> {
    const doc = this.doc;
    if (!doc) return [];
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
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
    const startEl = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)!;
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
