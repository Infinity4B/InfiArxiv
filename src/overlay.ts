// Translation in the reader: finding a paper's paragraphs with
// pdf.js, and laying their translations over the pages.
import katex from "katex";
import "katex/dist/katex.min.css";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { analyze, type Layout, type PageText } from "./layout";
import { TranslatorService, events, type Block, type Paragraphs as DocData } from "./mygo";

/** extractLayout finds the paragraphs of a loaded PDF. */
export async function extractLayout(doc: PDFDocumentProxy): Promise<Layout> {
  const pages: PageText[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    pages.push({
      width: vp.width,
      height: vp.height,
      viewportTransform: vp.transform,
      items: tc.items.filter((x) => "str" in x) as PageText["items"],
      styles: tc.styles as PageText["styles"],
    });
    page.cleanup();
  }
  return analyze(pages);
}

type Listener = (ids: number[]) => void;

/** TranslationDoc is a paper's paragraphs with their translations into one
 * language, kept up to date as segments arrive. */
export class TranslationDoc {
  readonly blocks: Block[];
  readonly byPage = new Map<number, Block[]>();
  readonly items = new Map<number, string>();
  private listeners = new Set<Listener>();
  private off: () => void;

  private constructor(readonly paperId: string, readonly language: string, data: DocData) {
    this.blocks = data.blocks;
    for (const b of data.blocks) {
      const list = this.byPage.get(b.page) ?? [];
      list.push(b);
      this.byPage.set(b.page, list);
    }
    for (const s of data.items) this.items.set(s.id, s.text);
    this.off = events.translationSegments.on((e) => {
      if (e.paperId !== this.paperId || e.language !== this.language) return;
      for (const s of e.items) this.items.set(s.id, s.text);
      const ids = e.items.map((s) => s.id);
      for (const l of this.listeners) l(ids);
    });
  }

  static async load(paperId: string, language: string): Promise<TranslationDoc> {
    return new TranslationDoc(paperId, language, await TranslatorService.paragraphs(paperId, language));
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  dispose() {
    this.off();
    this.listeners.clear();
  }
}

const MIN_FIT = 0.5;

/** Overlay lays a TranslationDoc over the pages of one PdfView. */
export class Overlay {
  private doc: TranslationDoc | null = null;
  private offDoc: (() => void) | null = null;
  private visible = false;
  /** Layers by page, kept across pdf.js's re-renders of the page. */
  private layers = new Map<number, HTMLElement>();
  /** Font scale that fits each block's translation in its box. */
  private fits = new Map<number, number>();
  /** Blocks whose translation overflows its box even at the smallest size. */
  private overflowing = new Set<number>();
  private pending = new Set<HTMLElement>();
  private frame = 0;

  constructor(private pageDiv: (page: number) => HTMLElement | null) {}

  setDoc(doc: TranslationDoc | null) {
    if (doc === this.doc) return;
    this.offDoc?.();
    this.offDoc = null;
    for (const l of this.layers.values()) l.remove();
    this.layers.clear();
    this.fits.clear();
    this.overflowing.clear();
    this.doc = doc;
    if (doc) this.offDoc = doc.on((ids) => this.update(ids));
    this.refresh();
  }

  setVisible(v: boolean) {
    this.visible = v;
    for (const l of this.layers.values()) l.hidden = !v;
    if (v) this.refresh();
  }

  /** attach puts the page's layer into its div, after pdf.js drew it. */
  attach(page: number, div: HTMLElement) {
    if (!this.doc || !this.visible) return;
    let layer = this.layers.get(page);
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "tr-layer";
      layer.lang = this.doc.language;
      this.layers.set(page, layer);
      for (const b of this.doc.byPage.get(page) ?? []) this.render(layer, b);
    }
    layer.hidden = !this.visible;
    if (layer.parentElement !== div) div.appendChild(layer);
    this.schedule();
  }

  /** refresh attaches the layers of the pages pdf.js has drawn. */
  private refresh() {
    if (!this.doc || !this.visible) return;
    for (const page of this.doc.byPage.keys()) {
      const div = this.pageDiv(page);
      if (div?.querySelector("canvas, .canvasWrapper")) this.attach(page, div);
    }
  }

  private update(ids: number[]) {
    if (!this.doc) return;
    const touched = new Set<number>();
    for (const id of ids) {
      const b = this.doc.blocks[id];
      if (!b) continue;
      const layer = this.layers.get(b.page);
      if (layer) this.render(layer, b);
      touched.add(b.page);
    }
    // Pages drawn before their first translation arrived.
    for (const page of touched) if (!this.layers.has(page)) {
      const div = this.pageDiv(page);
      if (div?.querySelector("canvas, .canvasWrapper")) this.attach(page, div);
    }
    this.schedule();
  }

  private render(layer: HTMLElement, b: Block) {
    const text = this.doc?.items.get(b.id);
    let el = layer.querySelector<HTMLElement>(`[data-id="${b.id}"]`);
    if (!text) {
      el?.remove();
      return;
    }
    if (!el) {
      el = document.createElement("div");
      el.className = `tr-block ${b.kind}`;
      el.dataset.id = String(b.id);
      const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
      Object.assign(el.style, { left: px(b.x), top: px(b.y), width: px(b.w), height: px(b.h), minHeight: px(b.h) });
      // In reading order, for the assistant's context around a selection.
      const next = [...layer.children].find((c) => Number((c as HTMLElement).dataset.id) > b.id) ?? null;
      layer.insertBefore(el, next);
    }
    if (el.dataset.text !== text) {
      el.dataset.text = text;
      el.innerHTML = renderInline(text);
      this.fits.delete(b.id);
    }
    const fit = this.fits.get(b.id);
    if (fit === undefined) {
      el.classList.remove("overflow");
      this.setFont(el, b, 1);
      this.pending.add(el);
    } else {
      this.setFont(el, b, fit);
      el.classList.toggle("overflow", this.overflowing.has(b.id));
    }
  }

  private setFont(el: HTMLElement, b: Block, f: number) {
    el.style.fontSize = `calc(var(--total-scale-factor) * ${(b.size * f).toFixed(2)}px)`;
  }

  private schedule() {
    if (this.frame || !this.pending.size) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.fitPending();
    });
  }

  /** fitPending shrinks each new translation until it fits its box. */
  private fitPending() {
    if (!this.doc) return;
    const list = [...this.pending].filter((el) => el.isConnected && el.offsetParent !== null);
    for (const el of list) {
      this.pending.delete(el);
      const b = this.doc.blocks[Number(el.dataset.id)];
      if (!b) continue;
      const fits = () => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
      el.classList.remove("overflow");
      let f = 1;
      let over = false;
      this.setFont(el, b, f);
      if (!fits()) {
        let lo = MIN_FIT;
        let hi = 1;
        this.setFont(el, b, lo);
        if (fits()) {
          for (let i = 0; i < 6; i++) {
            const mid = (lo + hi) / 2;
            this.setFont(el, b, mid);
            if (fits()) lo = mid;
            else hi = mid;
          }
        } else over = true; // grows below its box instead
        f = lo;
      }
      this.fits.set(b.id, f);
      if (over) this.overflowing.add(b.id);
      else this.overflowing.delete(b.id);
      this.setFont(el, b, f);
      el.classList.toggle("overflow", over);
    }
  }

  dispose() {
    this.setDoc(null);
    cancelAnimationFrame(this.frame);
  }
}

const escapeHTML = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** renderInline turns a translation into HTML, with $…$ as KaTeX. */
export function renderInline(text: string): string {
  let out = "";
  const re = /\$([^$\n]{1,400}?)\$/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out += escapeHTML(text.slice(last, m.index));
    try {
      out += katex.renderToString(m[1]!, { throwOnError: false, output: "html", strict: "ignore" });
    } catch {
      out += escapeHTML(m[0]);
    }
    last = m.index + m[0].length;
  }
  return out + escapeHTML(text.slice(last));
}
