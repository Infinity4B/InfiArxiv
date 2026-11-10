// Translation in the reader: finding a paper's paragraphs with
// pdf.js, and laying their translations over the pages.
import katex from "katex";
import "katex/dist/katex.min.css";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { boldRuns } from "./bold";
import { analyze, type Layout, type PageText } from "./layout";
import { pageText } from "./pagetext";
import { TranslatorService, events, type Block, type Paragraphs as DocData } from "./mygo";

/** extractLayout finds the paragraphs of a loaded PDF. */
export async function extractLayout(doc: PDFDocumentProxy): Promise<Layout> {
  const pages: PageText[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    pages.push(await pageText(page));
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
  /** The block a paragraph broken across blocks comes from (Block.next reversed). */
  readonly prev = new Map<number, number>();
  private listeners = new Set<Listener>();
  private off: () => void;

  private constructor(readonly paperId: string, readonly language: string, data: DocData) {
    this.blocks = data.blocks;
    for (const b of data.blocks) {
      const list = this.byPage.get(b.page) ?? [];
      list.push(b);
      this.byPage.set(b.page, list);
      if (b.next) this.prev.set(b.next, b.id);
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
/** How long a hovered translation stays after the pointer leaves its box. */
const HOVER_HIDE_MS = 150;
/** The width, in page units, of each layer's scale probe. */
const PROBE = 1000;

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
  /** In hover mode the translations are laid out but hidden, and only the
   * one under the pointer shows. */
  private hover = false;
  /** The first block of the shown paragraph, and the blocks shown for it. */
  private shownId: number | null = null;
  private shown: HTMLElement[] = [];
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  /** The pointer, in client coordinates, while it is over the view. */
  private point: { x: number; y: number } | null = null;
  /** The primary button is down: the user may be selecting the original. */
  private pressed = false;
  private hoverFrame = 0;
  private container: HTMLElement | null = null;

  constructor(private pageDiv: (page: number) => HTMLElement | null) {}

  /** track follows the pointer over the view the overlay lies on, for
   * hover mode. The hidden translations take no pointer events, so the
   * blocks are found from their boxes, and the text layer under them keeps
   * selecting the original. */
  track(container: HTMLElement) {
    this.container = container;
    container.addEventListener("mousemove", (e) => {
      this.point = { x: e.clientX, y: e.clientY };
      // The button may have come up outside the window.
      if (this.pressed && !(e.buttons & 1)) this.pressed = false;
      this.rehover();
    });
    container.addEventListener("mouseleave", () => {
      this.point = null;
      this.rehover();
    });
    // Pressing the button puts the original back, to select it.
    container.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      this.pressed = true;
      this.hideNow();
    });
    document.addEventListener("mouseup", () => {
      if (!this.pressed) return;
      this.pressed = false;
      this.rehover();
    });
    // Scrolling and zooming move the pages under a pointer that stays.
    container.addEventListener("scroll", () => this.rehover(), { passive: true });
    window.addEventListener("blur", () => {
      this.point = null;
      this.hideNow();
    });
  }

  /** setHover switches hover mode on or off. */
  setHover(on: boolean) {
    if (this.hover === on) return;
    this.hover = on;
    this.hideNow();
    for (const l of this.layers.values()) l.classList.toggle("hover", on);
    if (on) this.rehover();
  }

  setDoc(doc: TranslationDoc | null) {
    if (doc === this.doc) return;
    this.offDoc?.();
    this.offDoc = null;
    this.hideNow();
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
    else this.hideNow();
  }

  /** attach puts the page's layer into its div, after pdf.js drew it. */
  attach(page: number, div: HTMLElement) {
    if (!this.doc || !this.visible) return;
    let layer = this.layers.get(page);
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "tr-layer";
      layer.classList.toggle("hover", this.hover);
      layer.lang = this.doc.language;
      // Measures the page's scale, to find blocks under the pointer.
      const probe = document.createElement("div");
      probe.className = "tr-probe";
      probe.style.width = `calc(var(--total-scale-factor) * ${PROBE}px)`;
      layer.appendChild(probe);
      this.layers.set(page, layer);
      for (const b of this.doc.byPage.get(page) ?? []) this.render(layer, b);
    }
    layer.hidden = !this.visible;
    if (layer.parentElement !== div) div.appendChild(layer);
    this.schedule();
    this.rehover();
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
    // A paragraph under the pointer may have just been translated.
    this.rehover();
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
      const next = [...layer.querySelectorAll<HTMLElement>(".tr-block")].find((c) => Number(c.dataset.id) > b.id) ?? null;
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

  /** rehover finds the block under the pointer once in the next frame. */
  private rehover() {
    if (!this.hover || this.hoverFrame) return;
    this.hoverFrame = requestAnimationFrame(() => {
      this.hoverFrame = 0;
      this.hoverAt();
    });
  }

  private hoverAt() {
    if (!this.hover || !this.visible) return this.hideNow();
    if (this.pressed || this.selecting()) return this.hideNow();
    const id = this.point && this.blockAt(this.point.x, this.point.y);
    const head = id === null ? null : this.head(id);
    if (head !== null && head === this.shownId) {
      clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
      // A part of the paragraph may have been translated since.
      this.show(head);
    } else if (head !== null) {
      // From one paragraph straight to another, without a gap.
      this.hideNow();
      this.show(head);
    } else if (this.shownId !== null && this.hideTimer === undefined) {
      this.hideTimer = setTimeout(() => {
        this.hideTimer = undefined;
        this.hideNow();
      }, HOVER_HIDE_MS);
    }
  }

  /** head returns the first block of the paragraph a block belongs to. */
  private head(id: number): number {
    for (let p = this.doc?.prev.get(id); p !== undefined && p < id; p = this.doc?.prev.get(id)) id = p;
    return id;
  }

  /** show shows the translation of a paragraph: all of its blocks, when a
   * column or page break split it, so that it reads whole. */
  private show(head: number) {
    if (!this.doc) return;
    this.shownId = head;
    this.shown = [];
    for (let id: number | undefined = head; id !== undefined; ) {
      const b: Block | undefined = this.doc.blocks[id];
      if (!b) break;
      const el = this.layers.get(b.page)?.querySelector<HTMLElement>(`.tr-block[data-id="${id}"]`);
      if (el) {
        el.classList.add("shown");
        this.shown.push(el);
      }
      id = b.next && b.next > id ? b.next : undefined;
    }
  }

  private hideNow() {
    clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
    for (const el of this.shown) el.classList.remove("shown");
    this.shown = [];
    this.shownId = null;
  }

  /** selecting tells whether the user has selected text in the view: the
   * translations stay away from the selection and its toolbar. */
  private selecting(): boolean {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !this.container) return false;
    return this.container.contains(sel.getRangeAt(0).commonAncestorContainer);
  }

  /** blockAt returns the translated block whose paragraph box holds a
   * point, the smallest one if boxes overlap. */
  private blockAt(x: number, y: number): number | null {
    if (!this.doc) return null;
    const pageEl = document.elementFromPoint(x, y)?.closest<HTMLElement>(".page");
    const page = Number(pageEl?.dataset.pageNumber);
    const layer = this.layers.get(page);
    if (!pageEl || !layer || layer.parentElement !== pageEl) return null;
    const probe = layer.querySelector<HTMLElement>(".tr-probe");
    const scale = (probe?.getBoundingClientRect().width ?? 0) / PROBE;
    if (!scale) return null;
    const r = layer.getBoundingClientRect();
    const px = (x - r.left) / scale;
    const py = (y - r.top) / scale;
    let best: number | null = null;
    let area = Infinity;
    for (const b of this.doc.byPage.get(page) ?? []) {
      if (px < b.x || px > b.x + b.w || py < b.y || py > b.y + b.h || b.w * b.h >= area) continue;
      if (!layer.querySelector(`.tr-block[data-id="${b.id}"]`)) continue;
      best = b.id;
      area = b.w * b.h;
    }
    return best;
  }

  dispose() {
    this.setDoc(null);
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.hoverFrame);
  }
}

const escapeHTML = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** renderInline turns a translation into HTML, with <b>…</b> as bold and
 * $…$ as KaTeX; everything else is text. */
export function renderInline(text: string): string {
  return boldRuns(text)
    .map((r) => (r.bold ? `<strong>${renderMath(r.text)}</strong>` : renderMath(r.text)))
    .join("");
}

function renderMath(text: string): string {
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
