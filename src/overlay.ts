// Translation in the reader: finding a paper's paragraphs with
// pdf.js, and laying their translations over the pages.
import katex from "katex";
import "katex/dist/katex.min.css";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { translationFont } from "./appearance";
import { backdropFor, colorAt, nightInk, parseHex, type Backdrop, type RGB } from "./backdrop";
import { coversPage, readPagePixels } from "./pagepixels";
import { Slicer, fitAll, needsMagnifier, sideSlack, type LeadFit, type Measure } from "./fit";
import { inlineRuns } from "./inline";
import { analyze, type Layout, type PageText } from "./layout";
import { asLaidOut, isLineList, lineBoxes, loose, splitBreakable, supFormula, type LineRect } from "./linebreak";
import { linkParts, markLinks, matchParagraphLinks, stripLinks, type LinkBox, type LinkState, type PageLink } from "./links";
import { openLayer } from "./keys";
import { placePopover } from "./magnify";
import { pageText } from "./pagetext";
import { blockAtPoint, paragraphBlocks, paragraphHead } from "./pairing";
import { TranslatorService, events, type Block, type Page, type Paragraphs as DocData } from "./mygo";
import { leading, pageRooms, type Room } from "./room";
import { buildStripPlan, linkInBoxes, type StripPagePlan } from "./stripcanvas";
import { pulseDelay, waitable } from "./waiting";

/** extractLayout finds the paragraphs of a loaded PDF, telling as each
 * page is read. */
export async function extractLayout(doc: PDFDocumentProxy, onPage?: (done: number, total: number) => void): Promise<Layout> {
  const pages: PageText[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    pages.push(await pageText(page));
    page.cleanup();
    onPage?.(i, doc.numPages);
  }
  return analyze(pages);
}

type Listener = (ids: number[]) => void;

/** TranslationDoc is a paper's paragraphs with their translations into one
 * language, kept up to date as segments arrive. */
export class TranslationDoc {
  readonly blocks: Block[];
  /** The size of each page, in page units; pages[0] is page 1. */
  readonly pages: Page[];
  readonly byPage = new Map<number, Block[]>();
  readonly items = new Map<number, string>();
  /** The blocks the translation left in the original, after every try
   * (Paragraphs.failed), less those translated since. */
  readonly failed = new Set<number>();
  /** Whether this translation includes the paper's appendix. */
  appendix: boolean;
  /** The block a paragraph broken across blocks comes from (Block.next reversed). */
  readonly prev = new Map<number, number>();
  private listeners = new Set<Listener>();
  private rooms = new Map<number, Map<number, Room>>();
  private off: () => void;
  private disposed = false;

  private constructor(readonly paperId: string, readonly language: string, data: DocData) {
    this.blocks = data.blocks;
    this.pages = data.pages;
    this.appendix = !!data.appendix;
    for (const b of data.blocks) {
      const list = this.byPage.get(b.page) ?? [];
      list.push(b);
      this.byPage.set(b.page, list);
      if (b.next) this.prev.set(b.next, b.id);
    }
    for (const s of data.items) this.items.set(s.id, s.text);
    for (const id of data.failed ?? []) if (!this.items.has(id)) this.failed.add(id);
    this.off = events.translationSegments.on((e) => {
      if (e.paperId !== this.paperId || e.language !== this.language) return;
      for (const s of e.items) (this.items.set(s.id, s.text), this.failed.delete(s.id));
      this.emit(e.items.map((s) => s.id));
    });
  }

  private emit(ids: number[]) {
    for (const l of this.listeners) l(ids);
  }

  /** sync reads the translation again, once its run ended: which blocks it
   * left untranslated is known only then, and a segment the page missed
   * comes in too. The blocks that changed go to the listeners. */
  async sync() {
    const data = await TranslatorService.paragraphs(this.paperId, this.language);
    if (this.disposed || data.blocks.length !== this.blocks.length) return;
    this.apply(data);
  }

  /** apply takes the items and failed blocks of data (see sync). */
  apply(data: Pick<DocData, "items" | "failed"> & { appendix?: boolean }) {
    if (data.appendix) this.appendix = true;
    const ids = new Set<number>();
    for (const s of data.items) {
      if (this.items.get(s.id) === s.text) continue;
      this.items.set(s.id, s.text);
      ids.add(s.id);
    }
    const failed = new Set((data.failed ?? []).filter((id) => !this.items.has(id) && this.blocks[id]));
    for (const id of this.failed) if (!failed.has(id)) (this.failed.delete(id), ids.add(id));
    for (const id of failed) if (!this.failed.has(id)) (this.failed.add(id), ids.add(id));
    if (ids.size) this.emit([...ids]);
  }

  static async load(paperId: string, language: string): Promise<TranslationDoc> {
    return new TranslationDoc(paperId, language, await TranslatorService.paragraphs(paperId, language));
  }

  /** room returns where a block's translation may go (pageRooms). */
  room(b: Block): Room {
    let rooms = this.rooms.get(b.page);
    if (!rooms) {
      rooms = pageRooms(this.byPage.get(b.page) ?? [b]);
      this.rooms.set(b.page, rooms);
    }
    return rooms.get(b.id) ?? { x: b.x, y: b.y, w: b.w, h: b.h };
  }

  on(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  dispose() {
    this.disposed = true;
    this.off();
    this.listeners.clear();
  }
}

/** The class of the original's link boxes and text layer words that lie in a
 * stripped block (syncCovered). */
const HIDDEN = "tr-covered";
/** The class of cross-page bleed pseudo-annotations disabled on the original
 * annotation layer (syncBleed). */
const BLEED = "tr-bleed";

const MIN_FIT = 0.5;
/** How long, in ms, fitting may take in a frame before it waits for the
 * next: a page of new translations, or many arriving at once, is fitted
 * over a few frames, not in one long task. */
const FIT_BUDGET_MS = 8;
/** How long, in ms, fitting a group of translations together (fitAll)
 * should take: each round of their search lays out the page once, for them
 * all. The budget is checked between groups, and a group is fitted whole,
 * never seen at a size it tried; so the group is as large as fits in this,
 * by the time the last ones took, from FIT_GROUP_MIN to FIT_GROUP_MAX. */
const FIT_GROUP_MS = 4;
const FIT_GROUP_MIN = 2;
const FIT_GROUP_MAX = 32;
/** The most fits kept (fitted). */
const FITTED_MAX = 5000;
/** How long a hovered translation stays after the pointer leaves its box. */
const HOVER_HIDE_MS = 150;
/** How long scrolling must stay still before deferred backdrop sampling runs. */
const SAMPLE_SCROLL_IDLE_MS = 150;
/** Short coalesce delay when pages render without recent scrolling. */
const SAMPLE_SETTLE_MS = 50;
/** The width, in page units, of each layer's scale probe. */
const PROBE = 1000;

/** The links of the PDF under an overlay, and the way to follow them. */
export interface Links {
  of(page: number): Promise<PageLink[]>;
  dropped?(page: number): Promise<PageLink[]>;
  follow(link: PageLink): void;
}

/** Overlay lays a TranslationDoc over the pages of one PdfView. */
export class Overlay {
  private doc: TranslationDoc | null = null;
  private offDoc: (() => void) | null = null;
  private visible = false;
  /** Layers by page, kept across pdf.js's re-renders of the page. */
  private layers = new Map<number, HTMLElement>();
  /** The element of each block's translation, in the layer of its page. */
  private els = new Map<number, HTMLElement>();
  /** Each layer's scale probe. */
  private probes = new WeakMap<HTMLElement, HTMLElement>();
  /** The colour of the page under each block, where it is not white
   * (sampleBackdrops), as pdf.js drew it, and the canvas content key each
   * page was last read for (strip set + night + drawn). A page that could
   * not be read (its view out of the document, its canvas not there) has no
   * entry and is queued again as soon as it can be (attach, resized). */
  private colors = new Map<number, RGB>();
  private sampledKey = new Map<number, string>();
  /** Pages for which pdf.js has fired a confirmed canvas draw (drawn === true). */
  private confirmedDrawn = new Set<number>();
  /** Pages waiting for deferred, off-scroll backdrop sampling. */
  private sampleQueue = new Set<number>();
  private sampleTimer: ReturnType<typeof setTimeout> | undefined;
  private sampleIdle = 0;
  private sampleAbort: AbortController | null = null;
  private samplingPage: number | null = null;
  private samplingKey = "";
  private scroller: HTMLElement | null = null;
  private lastScrollAt = -Infinity;
  private onScrollBound = () => this.onScroll();
  /** Sees the layers take a size, as a view is put back in the document,
   * and the page of each. */
  private sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => this.resized(entries));
  private layerPages = new WeakMap<HTMLElement, number>();
  /** Night reading (#81): the page is drawn inverted, and the colours the
   * translations are set on with it (backdrop). */
  private night = false;
  /** The blocks whose translation is yet to be fitted. */
  private pending = new Set<number>();
  private frame = 0;
  /** Fits the pending translations a few frames at a time, in groups. */
  private slicer = new Slicer(FIT_BUDGET_MS, FIT_GROUP_MS, FIT_GROUP_MIN, FIT_GROUP_MAX);
  /** Fitting waits while the pages are stretched for a zoom (hold). */
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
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
  private trackCleanups: (() => void)[] = [];
  /** The links of each page, once read, and the links each block's
   * translation goes on, by block. */
  private links = new Map<number, PageLink[]>();
  private loadingLinks = new Set<number>();
  private blockLinks = new Map<number, PageLink[]>();
  /** The marked text each block's HTML was made from (markLinks). */
  private made = new WeakMap<HTMLElement, string>();
  /** The magnifier button of each block that has one (needsMagnifier). */
  private mags = new WeakMap<HTMLElement, HTMLButtonElement>();
  /** The popover that shows a block's translation whole, and the block. */
  private popId: number | null = null;
  private popOff: (() => void) | null = null;
  private popEl: HTMLElement | null = null;
  /** Whether the blocks left untranslated are marked (setMarks), and the
   * mark of each, in the layer of its page (.tr-failed). */
  private marking = false;
  private marks = new Map<number, HTMLElement>();
  /** The block a jump went to, whose mark flashes once it is drawn, until
   * the time given. */
  private flashing: { id: number; until: number } | null = null;
  /** While a translation runs (setWaiting), whether it translates the
   * references and appendix, else null; and the placeholder of each block
   * still waiting for its translation, in the layer of its page (.tr-wait). */
  private waitOpts: { references: boolean; appendix: boolean } | null = null;
  private waits = new Map<number, HTMLElement>();
  /** Told of the blocks whose translation's text was set anew or taken
   * away, or put back in its page after pdf.js took the layer out: the
   * find bar marks its matches in them again (find.ts). */
  onBlocks: ((ids: number[]) => void) | null = null;
  private blockListeners = new Set<(ids: number[]) => void>();

  /** addBlocksListener subscribes to block render/re-attach notifications without
   * displacing onBlocks (used by find.ts). */
  addBlocksListener(fn: (ids: number[]) => void): () => void {
    this.blockListeners.add(fn);
    return () => this.blockListeners.delete(fn);
  }

  private emitBlocks(ids: number[]) {
    if (!ids.length) return;
    this.onBlocks?.(ids);
    for (const fn of this.blockListeners) fn(ids);
  }
  /** Told when the set of blocks to strip on pages changed: immediate on
   * mode/doc switches, coalesced as streaming translations arrive (#138). */
  onStripChange: ((pages: number[] | null, immediate: boolean) => void) | null = null;
  /** Per-page block IDs whose original glyphs were stripped on the current
   * canvas: those blocks sit on a transparent background without minHeight. */
  private stripped = new Map<number, ReadonlySet<number>>();
  /** Tracks which block IDs had a translation in doc.items, so streaming
   * updates only ask PdfView to redraw pages whose translated set changed. */
  private translatedIds = new Set<number>();
  private offFont: () => void;

  constructor(
    private pageDiv: (page: number) => HTMLElement | null,
    private source: Links | null = null,
  ) {
    this.offFont = translationFont.on(() => this.refit());
  }

  /** refit fits the translations again, after the font changed: their fits
   * are of the font they were found in (fitKey). Each is set at full size
   * in the new font until it is fitted, those on screen first. */
  private refit() {
    const doc = this.doc;
    if (!doc) return;
    for (const [page, layer] of this.layers) for (const b of doc.byPage.get(page) ?? []) if (this.els.has(b.id)) this.render(layer, b);
    this.schedule();
  }

  /** block returns the element of a block's translation, once its page's
   * layer is made. */
  block(id: number): HTMLElement | undefined {
    return this.els.get(id);
  }

  /** linkFor returns the PageLink associated with a translated .tr-link element,
   * whether inside a page's translation block or inside the magnifier popover. */
  linkFor(el: Element): PageLink | undefined {
    const a = el.closest<HTMLElement>(".tr-link");
    if (!a) return undefined;
    const idx = Number(a.dataset.link);
    if (Number.isNaN(idx)) return undefined;
    const block = a.closest<HTMLElement>(".tr-block");
    if (block) {
      const id = Number(block.dataset.id);
      return Number.isNaN(id) ? undefined : this.blockLinks.get(id)?.[idx];
    }
    if (this.popEl?.contains(a) && this.popId !== null) {
      return this.blockLinks.get(this.popId)?.[idx];
    }
    return undefined;
  }

  /** track follows the pointer over the view the overlay lies on, for
   * hover mode. The hidden translations take no pointer events, so the
   * blocks are found from their boxes, and the text layer under them keeps
   * selecting the original. */
  track(container: HTMLElement) {
    this.container = container;
    this.watchScroll(container);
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
      // A press on a magnifier is not the start of a selection.
      if (e.button !== 0 || (e.target as Element).closest?.(".tr-mag")) return;
      this.pressed = true;
      this.hideNow();
    });
    const onMouseUp = () => {
      if (!this.pressed) return;
      this.pressed = false;
      this.rehover();
    };
    document.addEventListener("mouseup", onMouseUp);
    // Scrolling and zooming move the pages under a pointer that stays.
    container.addEventListener("scroll", () => this.rehover(), { passive: true });
    const onBlur = () => {
      this.point = null;
      this.hideNow();
    };
    window.addEventListener("blur", onBlur);
    this.trackCleanups.push(
      () => document.removeEventListener("mouseup", onMouseUp),
      () => window.removeEventListener("blur", onBlur),
    );
  }

  /** setHover switches hover mode on or off. Hover mode keeps the original
   * unstripped canvas and covers only the hovered card with its sampled
   * backdrop, avoiding full-page redraws on every pointer move (#138). */
  setHover(on: boolean) {
    if (this.hover === on) return;
    this.hover = on;
    this.hideNow();
    for (const l of this.layers.values()) l.classList.toggle("hover", on);
    if (on) this.rehover();
    this.unstrip();
    this.onStripChange?.(null, true);
  }

  setDoc(doc: TranslationDoc | null) {
    if (doc === this.doc) return;
    this.offDoc?.();
    this.offDoc = null;
    this.closeMagnifier();
    this.hideNow();
    for (const l of this.layers.values()) l.remove();
    this.layers.clear();
    this.sizes?.disconnect();
    this.els.clear();
    this.marks.clear();
    this.waits.clear();
    this.flashing = null;
    this.cancelSampling(true);
    this.pending.clear();
    this.colors.clear();
    this.sampledKey.clear();
    this.confirmedDrawn.clear();
    this.stripped.clear();
    this.translatedIds = new Set(doc?.items.keys() ?? []);
    this.links.clear();
    this.loadingLinks.clear();
    this.blockLinks.clear();
    this.doc = doc;
    if (doc) this.offDoc = doc.on((ids) => this.update(ids));
    this.refresh();
    this.onStripChange?.(null, true);
  }

  setVisible(v: boolean) {
    const changed = this.visible !== v;
    this.visible = v;
    for (const l of this.layers.values()) l.hidden = !v;
    if (v) this.refresh();
    else (this.cancelSampling(true), this.closeMagnifier(), this.hideNow());
    if (changed) {
      this.unstrip();
      this.onStripChange?.(null, true);
    }
  }

  /** unstrip takes the blocks off the transparent background as the overlay
   * starts or stops stripping: the canvases still show the paragraphs as
   * they were drawn for the mode before, and each page tells again what it
   * stripped once it is drawn for this one (setStripped). */
  private unstrip() {
    this.stripped.clear();
    for (const el of this.els.values()) el.classList.remove("stripped");
    for (const page of this.layers.keys()) {
      const div = this.pageDiv(page);
      if (div) this.syncCovered(page, div);
    }
  }

  /** stripPlan returns which blocks on a page should have their original
   * glyphs stripped during canvas rendering, or null when this overlay does
   * not strip (hidden, no doc, or hover mode). */
  stripPlan(page: number): StripPagePlan | null {
    if (!this.doc || !this.visible || this.hover) return null;
    return buildStripPlan(this.doc.byPage.get(page) ?? [], (id) => !!this.doc!.items.get(id));
  }

  /** setStripped records which blocks on page actually lost visible glyphs on
   * the freshly drawn canvas: those switch to a transparent background; any
   * others (scans, outlined glyphs, undetectable) stay on their sampled cover. */
  setStripped(page: number, ids: ReadonlySet<number>) {
    this.stripped.set(page, ids);
    const doc = this.doc;
    if (doc) {
      for (const b of doc.byPage.get(page) ?? []) {
        const el = this.els.get(b.id);
        if (el) el.classList.toggle("stripped", ids.has(b.id));
      }
    }
    const div = this.pageDiv(page);
    if (div) this.syncCovered(page, div);
  }

  /** syncCovered hides what of the original's own layers lies in the blocks
   * stripped on a page, as their glyphs are: the link boxes, which would show
   * through the transparent translation (it has links of its own), and the
   * text layer's words, which would show their selection there and be copied
   * with the translation, as the exported PDF leaves no text there either.
   * Peek-original shows them again while ⌥ is held. */
  syncCovered(page: number, div: HTMLElement) {
    this.syncBleed(page, div);
    const els = div.querySelectorAll<HTMLElement>(`.annotationLayer .linkAnnotation, .textLayer span[role="presentation"], .${HIDDEN}`);
    if (!els.length) return;
    const doc = this.doc;
    const ids = this.visible && !this.hover ? this.stripped.get(page) : undefined;
    const size = doc?.pages[page - 1];
    const boxes = ids?.size && size ? (doc!.byPage.get(page) ?? []).filter((b) => ids.has(b.id)).map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h })) : [];
    const pr = div.getBoundingClientRect();
    if (!boxes.length || !(pr.width > 0 && pr.height > 0)) {
      for (const a of els) a.classList.remove(HIDDEN);
      return;
    }
    // Every box read first, then every class set: one layout, not one each.
    const hide = Array.from(els, (a) => {
      const lr = a.getBoundingClientRect();
      const rect = {
        x: ((lr.left - pr.left) / pr.width) * size!.w,
        y: ((lr.top - pr.top) / pr.height) * size!.h,
        w: (lr.width / pr.width) * size!.w,
        h: (lr.height / pr.height) * size!.h,
      };
      return linkInBoxes(rect, boxes);
    });
    els.forEach((a, i) => a.classList.toggle(HIDDEN, hide[i]!));
  }

  /** syncBleed disables pdfTeX cross-page bleed pseudo-annotations on the
   * original .annotationLayer so neither click nor hover preview fires on
   * footnotes, page numbers, or page corners. */
  private syncBleed(page: number, div: HTMLElement) {
    if (!this.source?.dropped) return;
    if (!div.querySelector(".annotationLayer .linkAnnotation")) return;
    const size = this.doc?.pages[page - 1];
    void this.source.dropped(page).then((dropped) => {
      if (!div.isConnected) return;
      const cur = div.querySelectorAll<HTMLElement>(".annotationLayer .linkAnnotation");
      if (!cur.length) return;
      if (!dropped.length) {
        for (const a of cur) a.classList.remove(BLEED);
        return;
      }
      const ids = new Set(dropped.map((d) => d.id).filter((id): id is string => !!id));
      const pr = size ? div.getBoundingClientRect() : null;
      const hasGeom = !!(size && pr && pr.width > 0 && pr.height > 0);
      const flags = Array.from(cur, (a) => {
        const annotId = a.dataset.annotationId ?? a.querySelector<HTMLElement>("a[data-element-id]")?.dataset.elementId;
        if (annotId && ids.has(annotId)) return true;
        if (!hasGeom) return false;
        const lr = a.getBoundingClientRect();
        const rx = ((lr.left - pr!.left) / pr!.width) * size!.w;
        const ry = ((lr.top - pr!.top) / pr!.height) * size!.h;
        const rw = (lr.width / pr!.width) * size!.w;
        const rh = (lr.height / pr!.height) * size!.h;
        return dropped.some(
          (d) => Math.abs(rx - d.rect.x) <= 2 && Math.abs(ry - d.rect.y) <= 2 && Math.abs(rw - d.rect.w) <= 2 && Math.abs(rh - d.rect.h) <= 2,
        );
      });
      cur.forEach((a, i) => a.classList.toggle(BLEED, flags[i]!));
    }, () => {});
  }

  /** setMarks shows or hides the marks on the blocks the translation left
   * in the original: shown once the translation is done, not while one is
   * under way, which may yet translate them. */
  setMarks(on: boolean) {
    if (this.marking === on) return;
    this.marking = on;
    if (!on) {
      for (const m of this.marks.values()) m.remove();
      this.marks.clear();
      return;
    }
    for (const id of this.doc?.failed ?? []) {
      const b = this.doc!.blocks[id];
      const layer = b && this.layers.get(b.page);
      if (layer) this.renderMark(layer, b);
    }
  }

  /** setWaiting shows a placeholder on each block the running translation
   * has yet to translate, given whether it translates the references and
   * appendix, or takes them all away, given null, when it ends. Each goes as
   * its block's translation arrives (render). Only the pages drawn have
   * them; the rest get theirs as they are drawn (attach). */
  setWaiting(opts: { references: boolean; appendix: boolean } | null) {
    if (
      this.waitOpts === opts ||
      (this.waitOpts && opts && this.waitOpts.references === opts.references && this.waitOpts.appendix === opts.appendix)
    )
      return;
    this.waitOpts = opts;
    if (opts === null) {
      for (const w of this.waits.values()) w.remove();
      this.waits.clear();
      return;
    }
    const doc = this.doc;
    if (!doc) return;
    for (const [page, layer] of this.layers) for (const b of doc.byPage.get(page) ?? []) this.renderWait(layer, b);
  }

  /** renderWait gives a block still waiting for its translation its
   * placeholder, or takes it away: a faint pulse over the original, which
   * neither hides it nor takes pointer events, light on a dark page. */
  private renderWait(layer: HTMLElement, b: Block) {
    const doc = this.doc!;
    let w = this.waits.get(b.id);
    if (this.waitOpts === null || doc.items.has(b.id) || !waitable(b, this.waitOpts.references, this.waitOpts.appendix)) {
      if (w) (w.remove(), this.waits.delete(b.id));
      return;
    }
    if (!w) {
      w = document.createElement("div");
      w.className = "tr-wait";
      const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
      Object.assign(w.style, { left: px(b.x), top: px(b.y), width: px(b.w), height: px(b.h), animationDelay: pulseDelay(performance.now()) });
      w.classList.toggle("on-dark", !!this.backdrop(b.id)?.dark);
      this.waits.set(b.id, w);
    }
    if (w.parentElement !== layer) layer.appendChild(w);
  }

  /** flash draws the eye to a block's mark, after a jump to it: at once if
   * its page is drawn, else as soon as it is. */
  flash(id: number) {
    const m = this.marks.get(id);
    if (m) return (this.flashing = null, flashMark(m));
    this.flashing = { id, until: performance.now() + FLASH_WAIT_MS };
  }

  /** renderMark gives a block left untranslated its mark, or takes it
   * away: a dashed frame around the original, drawn outside its box so as
   * not to cover it, which takes no pointer events, and a small badge in
   * the margin by it, which tells why. Both are in the warning colour of
   * the page under them, light or dark (see .tr-failed in style.css). */
  private renderMark(layer: HTMLElement, b: Block) {
    const doc = this.doc!;
    let m = this.marks.get(b.id);
    if (!this.marking || !doc.failed.has(b.id) || doc.items.has(b.id)) {
      if (m) (m.remove(), this.marks.delete(b.id));
      return;
    }
    if (!m) {
      m = failedMark();
      const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
      Object.assign(m.style, { left: px(b.x), top: px(b.y), width: px(b.w), height: px(b.h) });
      m.classList.toggle("on-dark", !!this.backdrop(b.id)?.dark);
      this.marks.set(b.id, m);
    }
    if (m.parentElement !== layer) layer.appendChild(m);
    if (this.flashing?.id === b.id) {
      if (performance.now() < this.flashing.until) flashMark(m);
      this.flashing = null;
    }
  }

  /** attach puts the page's layer into its div, after pdf.js drew it.
   * drawn tells that the page's canvas has just been drawn (again): the
   * colours under the translations are read from it. Else they are read if
   * they have not been: a canvas stretched for a zoom is still the whole
   * page, and one being drawn is read again once it is (drawn). */
  attach(page: number, div: HTMLElement, drawn?: boolean) {
    if (!this.doc || !this.visible) return;
    let layer = this.layers.get(page);
    const made = !layer;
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
      this.probes.set(layer, probe);
      // The links in the translation, followed by a click that selects
      // nothing.
      // The magnifier opens the block's whole translation. Pressing it
      // neither clears the selection nor takes focus.
      layer.addEventListener("mousedown", (e) => {
        if ((e.target as Element).closest?.(".tr-mag")) e.preventDefault();
      });
      layer.addEventListener("click", (e) => {
        const mag = (e.target as Element).closest?.<HTMLButtonElement>(".tr-mag");
        if (mag) {
          const id = Number(mag.parentElement?.dataset.id);
          if (!Number.isNaN(id)) this.magnify(id, mag, e.detail === 0);
          return;
        }
        const a = (e.target as Element).closest?.<HTMLElement>(".tr-link");
        const el = a?.closest<HTMLElement>(".tr-block");
        if (!a || !el || !window.getSelection()?.isCollapsed) return;
        const link = this.blockLinks.get(Number(el.dataset.id))?.[Number(a.dataset.link)];
        if (!link || !this.source) return;
        e.preventDefault();
        this.source.follow(link);
      });
      this.layers.set(page, layer);
      this.layerPages.set(layer, page);
      this.sizes?.observe(layer);
      for (const b of this.doc.byPage.get(page) ?? []) this.render(layer, b);
      this.loadPageAndChainLinks(page);
    }
    this.syncBleed(page, div);
    layer.hidden = !this.visible;
    if (layer.parentElement !== div) {
      div.appendChild(layer);
      // Taken out with the page's content, the blocks lost what marked them.
      if (!made) this.emitBlocks((this.doc.byPage.get(page) ?? []).map((b) => b.id).filter((id) => this.els.has(id)));
    }
    if (!this.scroller) this.watchScroll(this.container ?? div.closest<HTMLElement>(".pdf-container"));
    if (drawn === true) this.confirmedDrawn.add(page);
    this.queueSample(page);
    this.schedule();
    this.rehover();
  }

  /** watchScroll listens passively to scroll events on the view's scroll
   * container so backdrop sampling stays silent while scrolling (including
   * split view's right overlay, which does not call track()). */
  private watchScroll(el: HTMLElement | null) {
    if (!el || el === this.scroller) return;
    this.scroller?.removeEventListener("scroll", this.onScrollBound);
    this.scroller = el;
    el.addEventListener("scroll", this.onScrollBound, { passive: true });
  }

  private onScroll() {
    this.lastScrollAt = performance.now();
    if (this.sampleAbort) {
      // Cancel an in-flight GPU yield so getImageData never runs mid-scroll;
      // the page stays queued and resumes once scrolling settles.
      this.sampleAbort.abort();
      this.sampleAbort = null;
    }
    if (this.sampleQueue.size) this.scheduleSample();
  }

  private sampleKey(page: number): string {
    return samplePageKey(this.stripped.get(page), this.night, this.confirmedDrawn.has(page));
  }

  /** queueSample enqueues a page for deferred backdrop sampling unless its
   * current canvas content (strip set, night state, drawn state) has already
   * been sampled. */
  private queueSample(page: number) {
    const doc = this.doc;
    if (!doc || !this.visible) return;
    const key = this.sampleKey(page);
    if (this.sampledKey.get(page) === key) {
      this.sampleQueue.delete(page);
      return;
    }
    if (!(doc.byPage.get(page)?.length)) {
      this.sampledKey.set(page, key);
      this.sampleQueue.delete(page);
      return;
    }
    if (this.samplingPage === page && this.samplingKey !== key && this.sampleAbort) {
      this.sampleAbort.abort();
      this.sampleAbort = null;
    }
    this.sampleQueue.add(page);
    this.scheduleSample();
  }

  private cancelSampling(clearQueue: boolean) {
    if (this.sampleTimer !== undefined) {
      clearTimeout(this.sampleTimer);
      this.sampleTimer = undefined;
    }
    if (this.sampleIdle) {
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(this.sampleIdle);
      this.sampleIdle = 0;
    }
    if (this.sampleAbort) {
      this.sampleAbort.abort();
      this.sampleAbort = null;
    }
    this.samplingPage = null;
    this.samplingKey = "";
    if (clearQueue) this.sampleQueue.clear();
  }

  /** scheduleSample defers sampling until scrolling has been idle for
   * SAMPLE_SCROLL_IDLE_MS (or a short coalesce delay when not scrolling),
   * then runs in an idle slice when available. */
  private scheduleSample() {
    if (this.sampleTimer !== undefined) {
      clearTimeout(this.sampleTimer);
      this.sampleTimer = undefined;
    }
    if (this.sampleIdle) {
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(this.sampleIdle);
      this.sampleIdle = 0;
    }
    if (!this.sampleQueue.size || !this.doc || !this.visible || this.holdTimer !== undefined || this.sampleAbort) return;
    const sinceScroll = performance.now() - this.lastScrollAt;
    const delay = sinceScroll < SAMPLE_SCROLL_IDLE_MS ? Math.max(0, SAMPLE_SCROLL_IDLE_MS - sinceScroll) : SAMPLE_SETTLE_MS;
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = undefined;
      if (!this.sampleQueue.size || !this.doc || !this.visible || this.holdTimer !== undefined || this.sampleAbort) return;
      if (performance.now() - this.lastScrollAt < SAMPLE_SCROLL_IDLE_MS) {
        this.scheduleSample();
        return;
      }
      if (typeof requestIdleCallback === "function") {
        this.sampleIdle = requestIdleCallback(() => {
          this.sampleIdle = 0;
          void this.drainSampleQueue();
        }, { timeout: 50 });
      } else {
        void this.drainSampleQueue();
      }
    }, delay);
  }

  /** drainSampleQueue samples queued pages one at a time, visible pages first,
   * pausing immediately if scrolling resumes. */
  private async drainSampleQueue() {
    if (this.sampleAbort) return;
    while (this.sampleQueue.size && this.doc && this.visible && this.holdTimer === undefined) {
      if (performance.now() - this.lastScrollAt < SAMPLE_SCROLL_IDLE_MS) {
        this.scheduleSample();
        return;
      }
      const viewRect = this.scroller?.getBoundingClientRect();
      const viewTop = viewRect ? viewRect.top : 0;
      const viewBottom = viewRect ? viewRect.bottom : (typeof innerHeight === "number" ? innerHeight : 0);
      const candidates: { page: number; top: number; bottom: number; sized: boolean }[] = [];
      for (const page of this.sampleQueue) {
        const layer = this.layers.get(page);
        if (!layer) {
          this.sampleQueue.delete(page);
          continue;
        }
        const r = layer.getBoundingClientRect();
        candidates.push({ page, top: r.top, bottom: r.bottom, sized: r.width > 0 && r.height > 0 });
      }
      const next = pickSamplePage(candidates, viewTop, viewBottom);
      if (next === null) return;
      this.sampleQueue.delete(next);
      const layer = this.layers.get(next);
      const div = layer?.parentElement;
      if (!layer || !div) continue;
      const aborted = await this.sampleBackdrops(next, div, layer);
      if (aborted) return;
    }
  }

  /** sampleBackdrops reads the colour under each block of a page from its
   * canvas via an asynchronous GPU downscale (readPagePixels) so the main
   * thread never stalls on a full-canvas readback. Blocks keep their previous
   * colour (or default white) until the read resolves, updating only when the
   * sampled colour changed. Returns true if aborted mid-flight (e.g. scroll
   * resumed). */
  private async sampleBackdrops(page: number, div: HTMLElement, layer: HTMLElement): Promise<boolean> {
    const doc = this.doc;
    const probe = this.probes.get(layer);
    if (!doc || !probe || !this.visible) return false;
    const key = this.sampleKey(page);
    if (this.sampledKey.get(page) === key) return false;
    const scale = probe.getBoundingClientRect().width / PROBE;
    const r = layer.getBoundingClientRect();
    if (!(scale > 0) || !r.width || !r.height) return false;
    const canvas = pageCanvas(div, r);
    if (!canvas) return false;
    const ac = new AbortController();
    this.sampleAbort = ac;
    this.samplingPage = page;
    this.samplingKey = key;
    let read;
    try {
      read = await readPagePixels(canvas, r.width / scale, r.height / scale, { signal: ac.signal });
    } finally {
      if (this.sampleAbort === ac) this.sampleAbort = null;
      if (this.samplingPage === page) {
        this.samplingPage = null;
        this.samplingKey = "";
      }
    }
    if (ac.signal.aborted) {
      if (doc === this.doc && this.visible && this.layers.get(page) === layer && this.sampledKey.get(page) !== this.sampleKey(page)) {
        this.sampleQueue.add(page);
      }
      return true;
    }
    if (!read || doc !== this.doc || !this.visible || this.layers.get(page) !== layer) return false;
    if (this.sampleKey(page) !== key) {
      this.sampleQueue.add(page);
      return false;
    }
    this.sampledKey.set(page, key);
    for (const b of doc.byPage.get(page) ?? []) {
      const was = this.colors.get(b.id);
      const now = colorAt(read.img, { x: b.x * read.k, y: b.y * read.k, w: b.w * read.k, h: b.h * read.k });
      if (String(was) === String(now ?? undefined)) continue;
      if (now) this.colors.set(b.id, now);
      else this.colors.delete(b.id);
      this.repaint(b.id);
    }
    return false;
  }

  /** resized queues pages whose layers have just taken a size, if they could
   * not be read before: a view taken out of the document (the reader away, or
   * split view closed) is put back where it was, and pdf.js does not draw its
   * pages again, so attach is not called for them. */
  private resized(entries: ResizeObserverEntry[]) {
    if (!this.doc || !this.visible) return;
    for (const e of entries) {
      const layer = e.target as HTMLElement;
      const page = this.layerPages.get(layer);
      const div = layer.parentElement;
      if (page === undefined || this.layers.get(page) !== layer || !div) continue;
      if (e.contentRect.width > 0 && e.contentRect.height > 0) this.queueSample(page);
    }
  }

  /** backdrop is what a block's translation is set on: the colour of the
   * page under it, as night reading draws it, or null for white paper by
   * day. */
  private backdrop(id: number): Backdrop | null {
    return backdropFor(this.colors.get(id) ?? null, this.night);
  }

  /** repaint sets a block's translation, mark and placeholder in the
   * colours of the page under them. */
  private repaint(id: number) {
    const bd = this.backdrop(id);
    const el = this.els.get(id);
    if (el) paintBackdrop(el, bd);
    this.marks.get(id)?.classList.toggle("on-dark", !!bd?.dark);
    this.waits.get(id)?.classList.toggle("on-dark", !!bd?.dark);
  }

  /** setNight sets the translations for night reading, on a page drawn
   * inverted, or for the page as it is; and the magnifier's popover, if it
   * is open. */
  setNight(on: boolean) {
    if (this.night === on) return;
    this.night = on;
    this.popEl?.classList.toggle("night", on);
    const ids = new Set([...this.els.keys(), ...this.marks.keys(), ...this.waits.keys()]);
    for (const id of ids) this.repaint(id);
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
    const stripPages = new Set<number>();
    for (const id of ids) {
      const b = this.doc.blocks[id];
      if (!b) continue;
      const has = !!this.doc.items.get(id);
      if (has !== this.translatedIds.has(id)) {
        if (has) this.translatedIds.add(id);
        else this.translatedIds.delete(id);
        stripPages.add(b.page);
      }
      const layer = this.layers.get(b.page);
      if (layer) this.render(layer, b);
      touched.add(b.page);
    }
    // Pages drawn before their first translation arrived.
    for (const page of touched) if (!this.layers.has(page)) {
      const div = this.pageDiv(page);
      if (div?.querySelector("canvas, .canvasWrapper")) this.attach(page, div);
    }
    if (stripPages.size && this.visible && !this.hover) this.onStripChange?.([...stripPages], false);
    this.schedule();
    // A paragraph under the pointer may have just been translated.
    this.rehover();
  }

  /** loadPageAndChainLinks loads a page's links and preloads links for any
   * adjacent pages reached by multi-block paragraphs (Block.next). */
  private loadPageAndChainLinks(page: number) {
    const doc = this.doc;
    if (!doc) return;
    this.loadLinks(page);
    for (const b of doc.byPage.get(page) ?? []) {
      const chain = paragraphBlocks(doc.blocks, doc.prev, b.id);
      if (chain.length <= 1) continue;
      for (const id of chain) {
        const cb = doc.blocks[id];
        if (cb && cb.page !== page) this.loadLinks(cb.page);
      }
    }
  }

  /** loadLinks reads a page's links, and links its translations (and any
   * already-rendered pages sharing a multi-block paragraph with it) to them. */
  private loadLinks(page: number) {
    const doc = this.doc;
    if (!this.source || !doc || this.links.has(page) || this.loadingLinks.has(page)) return;
    this.loadingLinks.add(page);
    void this.source.of(page).then((links) => {
      this.loadingLinks.delete(page);
      if (doc !== this.doc) return;
      this.links.set(page, links);
      if (!links.length) return;
      const pagesToRender = new Set<number>([page]);
      for (const b of doc.byPage.get(page) ?? []) {
        const chain = paragraphBlocks(doc.blocks, doc.prev, b.id);
        if (chain.length > 1) {
          for (const id of chain) {
            const cb = doc.blocks[id];
            if (cb) pagesToRender.add(cb.page);
          }
        }
      }
      for (const p of pagesToRender) {
        const layer = this.layers.get(p);
        if (!layer) continue;
        for (const b of doc.byPage.get(p) ?? []) this.render(layer, b);
      }
    }, () => {
      this.loadingLinks.delete(page);
    });
  }

  private render(layer: HTMLElement, b: Block) {
    const doc = this.doc!;
    const text = doc.items.get(b.id);
    this.renderMark(layer, b);
    this.renderWait(layer, b);
    let el = this.els.get(b.id);
    if (!text) {
      el?.remove();
      this.els.delete(b.id);
      this.pending.delete(b.id);
      this.blockLinks.delete(b.id);
      if (el) this.emitBlocks([b.id]);
      return;
    }
    if (!el) {
      el = document.createElement("div");
      // A table's cell is set flush left, or centred or flush right as in
      // the original (.tr-block.cell.center, .right).
      el.className = `tr-block ${b.kind}${b.kind === "cell" && b.align ? ` ${b.align}` : ""}`;
      el.dataset.id = String(b.id);
      const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
      // Cover blocks keep at least the original's height (--tr-min-h); once
      // glyphs are stripped (.stripped), CSS drops min-height and background.
      const room = doc.room(b);
      Object.assign(el.style, { left: px(b.x), top: px(b.y), maxHeight: px(room.h) });
      el.style.setProperty("--tr-min-h", px(b.h));
      el.classList.toggle("stripped", !!this.stripped.get(b.page)?.has(b.id));
      if (room.w > b.w) Object.assign(el.style, { width: "fit-content", minWidth: px(b.w), maxWidth: px(room.w) });
      else el.style.width = px(b.w);
      // In reading order, for the assistant's context around a selection:
      // before the first block after it.
      let next: HTMLElement | null = null;
      let at = Infinity;
      for (const o of doc.byPage.get(b.page) ?? []) {
        const e = o.id > b.id && o.id < at ? this.els.get(o.id) : undefined;
        if (e) [next, at] = [e, o.id];
      }
      layer.insertBefore(el, next);
      this.els.set(b.id, el);
      paintBackdrop(el, this.backdrop(b.id));
    }
    // A line list keeps its lines, flush left (white-space: pre-line).
    el.classList.toggle("lines", isLineList(b.text));
    // The links go on words of the text, set as they are: the fit stays.
    const chainIds = paragraphBlocks(doc.blocks, doc.prev, b.id);
    const chain = chainIds.map((id) => {
      const cb = doc.blocks[id]!;
      return { block: cb, links: this.links.get(cb.page) ?? [] };
    });
    const idx = chainIds.indexOf(b.id);
    const shown = asLaidOut(b.text, text);
    const { links, spans } = matchParagraphLinks(shown, chain, idx, b.text);
    const marked = markLinks(shown, spans);
    this.blockLinks.set(b.id, links);
    if (this.made.get(el) !== marked) {
      this.made.set(el, marked);
      el.innerHTML = renderInline(marked, links);
      this.emitBlocks([b.id]);
    }
    const fit = fitted.get(fitKey(doc, b, text));
    if (fit === undefined) {
      el.classList.remove("overflow");
      setBreaks(el, []);
      this.setMagnifier(el, false);
      this.setFont(el, b, 1, false);
      this.pending.add(b.id);
    } else {
      this.pending.delete(b.id);
      this.setFit(el, b, fit);
    }
  }

  private setFit(el: HTMLElement, b: Block, fit: Fitted) {
    this.setFont(el, b, fit.scale, fit.tight);
    // Cut off at the box (.overflow), with a hint of it; the magnifier
    // shows the rest. Both are set from the fit, with no layout read.
    el.classList.toggle("overflow", fit.over);
    setBreaks(el, fit.breaks ?? []);
    this.setMagnifier(el, needsMagnifier(fit));
  }

  /** setMagnifier gives a block its magnifier button, or takes it away. A
   * new translation replaces the block's content, button and all, so it is
   * put back when the block is fitted again. */
  private setMagnifier(el: HTMLElement, on: boolean) {
    el.classList.toggle("magnify", on);
    let btn = this.mags.get(el);
    if (!on) {
      if (btn) (btn.remove(), this.mags.delete(el));
      return;
    }
    if (!btn) this.mags.set(el, (btn = magnifierButton()));
    if (btn.parentElement !== el) el.appendChild(btn);
  }

  /** magnify shows a block's whole translation, at the normal size, in a
   * popover by its magnifier; the same again closes it. The popover is made
   * of the block's own markup (renderInline), so formulas and links work as
   * in the block. Esc, a press outside it, or a scroll closes it; Esc gives
   * focus back to the magnifier. */
  private magnify(id: number, button: HTMLButtonElement, byKey: boolean) {
    const again = this.popId === id;
    this.closeMagnifier();
    const el = this.els.get(id);
    const marked = el && this.made.get(el);
    if (again || !this.doc || !el || marked === undefined) return;
    const pop = document.createElement("div");
    pop.className = "tr-pop";
    pop.classList.toggle("heading", el.classList.contains("heading"));
    // A line list's lines, and a cell's phrase, flush left.
    pop.classList.toggle("lines", el.classList.contains("lines") || el.classList.contains("cell"));
    pop.classList.toggle("night", this.night);
    pop.lang = this.doc.language;
    pop.tabIndex = -1;
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "译文");
    const links = this.blockLinks.get(id);
    pop.innerHTML = renderInline(marked, links);
    pop.addEventListener("click", (e) => {
      const a = (e.target as Element).closest?.<HTMLElement>(".tr-link");
      const link = a && links?.[Number(a.dataset.link)];
      if (!link || !this.source || !window.getSelection()?.isCollapsed) return;
      e.preventDefault();
      this.closeMagnifier();
      this.source.follow(link);
    });
    document.body.appendChild(pop);
    const box = el.getBoundingClientRect();
    const btn = button.getBoundingClientRect();
    const w = Math.min(560, Math.max(340, box.width), innerWidth - 16);
    pop.style.width = `${w}px`;
    const at = placePopover({ left: box.left, top: btn.top, right: btn.right, bottom: btn.bottom }, { w, h: pop.offsetHeight }, { w: innerWidth, h: innerHeight });
    pop.style.left = `${at.left}px`;
    pop.style.top = `${at.top}px`;
    pop.style.maxHeight = `${at.maxHeight}px`;
    button.setAttribute("aria-expanded", "true");
    // From the keyboard, focus goes in, to scroll it with the arrow keys.
    if (byKey) pop.focus({ preventScroll: true });
    const close = () => this.closeMagnifier();
    // The magnifier's own press is left to its click, which toggles.
    const pressed = (e: Event) => {
      const t = e.target as Element;
      if (!pop.contains(t) && !t.closest?.(".tr-mag")) close();
    };
    const scrolled = (e: Event) => {
      if (!pop.contains(e.target as Node)) close();
    };
    const offLayer = openLayer(pop, close, button);
    document.addEventListener("mousedown", pressed, true);
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    window.addEventListener("resize", close);
    this.popId = id;
    this.popEl = pop;
    this.popOff = () => {
      offLayer();
      document.removeEventListener("mousedown", pressed, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", close);
      button.removeAttribute("aria-expanded");
      pop.remove();
    };
  }

  closeMagnifier() {
    const off = this.popOff;
    this.popOff = null;
    this.popId = null;
    this.popEl = null;
    off?.();
  }

  private setFont(el: HTMLElement, b: Block, f: number, tight: boolean) {
    el.style.fontSize = `calc(var(--total-scale-factor) * ${(b.size * f).toFixed(2)}px)`;
    const lead = leading(b);
    el.style.lineHeight = String(tight ? lead.tight : lead.normal);
  }

  /** hold puts off fitting for ms, while pdf.js stretches the pages for a
   * zoom before it draws them again (PdfView.onStretch). A fit holds at any
   * scale, the font being in units of the page's, so a translation is
   * fitted once, after the zoom, not at each scale it passes through. */
  hold(ms: number) {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.cancelSampling(false);
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      this.holdTimer = undefined;
      this.schedule();
      this.scheduleSample();
    }, ms);
  }

  private schedule() {
    if (this.frame || this.holdTimer !== undefined || !this.pending.size) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.fitPending();
    });
  }

  /** fitPending shrinks each new translation until it fits its box, a few
   * at a time (fitAll), those on screen first, for FIT_BUDGET_MS a frame. */
  private fitPending() {
    const doc = this.doc;
    if (!doc) return;
    const start = performance.now();
    // The ones laid out: a hidden layer or view has nothing to measure, and
    // keeps its blocks for when it shows (attach). The layout these read is
    // the one the first round of fitting needs.
    const list: [HTMLElement, Block][] = [];
    const known: [HTMLElement, Block, Fitted][] = [];
    for (const id of this.pending) {
      const el = this.els.get(id);
      const b = doc.blocks[id];
      // Fitted meanwhile in the other view, while this one was hidden.
      const fit = b && fitted.get(fitKey(doc, b, doc.items.get(id) ?? ""));
      if (el && b && fit) known.push([el, b, fit]);
      if (!el || !b || fit) this.pending.delete(id);
      else if (el.isConnected && el.offsetParent !== null) list.push([el, b]);
    }
    const shows = new Map<HTMLElement, boolean>();
    const onScreen = (el: HTMLElement) => {
      const layer = el.parentElement!;
      let v = shows.get(layer);
      if (v === undefined) {
        const r = layer.getBoundingClientRect();
        shows.set(layer, (v = r.bottom > 0 && r.top < innerHeight));
      }
      return v;
    };
    list.sort((a, b) => Number(onScreen(b[0])) - Number(onScreen(a[0])));
    // Set after the reads, not to lay out between them.
    for (const [el, b, fit] of known) this.setFit(el, b, fit);
    if (this.slicer.run(list, (group) => this.fitGroup(doc, group), start) < list.length) this.schedule();
  }

  /** fitGroup fits translations together, all of each round's sizes set
   * before any is measured, and then finds the loose lines of those that
   * are prose, set flush left (.flush) all at once to read their lines. */
  private fitGroup(doc: TranslationDoc, group: [HTMLElement, Block][]) {
    // Read each block's max-height before .fitting removes it so measure()
    // compares the natural line-box height against max-height (#152).
    const maxH = group.map(([el]) => parseFloat(getComputedStyle(el).maxHeight));
    for (const [el] of group) (el.classList.remove("overflow"), el.classList.add("fitting"), setBreaks(el, []));
    let fits: LeadFit[];
    try {
      fits = fitAll(
        group.length,
        (i, t) => this.setFont(group[i]![0], group[i]![1], t.scale, t.tight),
        (i) => measure(group[i]![0], maxH[i]),
        MIN_FIT,
      );
    } finally {
      for (const [el] of group) el.classList.remove("fitting");
    }
    const prose = fits.map(({ scale, tight }, i) => {
      const [el, b] = group[i]!;
      this.setFont(el, b, scale, tight);
      const justified = b.kind !== "heading" && b.kind !== "caption" && b.kind !== "cell" && !isLineList(b.text);
      el.classList.toggle("flush", justified);
      return justified;
    });
    const breaks = prose.map((justified, i) => (justified ? looseBreaks(group[i]![0]) : []));
    fits.forEach(({ scale, tight, over }, i) => {
      const [el, b] = group[i]!;
      el.classList.remove("flush");
      const fit: Fitted = { scale, tight, over, ...(breaks[i]!.length ? { breaks: breaks[i] } : {}) };
      this.pending.delete(b.id);
      keepFit(fitKey(doc, b, doc.items.get(b.id) ?? ""), fit);
      this.setFit(el, b, fit);
    });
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
    return this.doc ? paragraphHead(this.doc.prev, id) : id;
  }

  /** show shows the translation of a paragraph: all of its blocks, when a
   * column or page break split it, so that it reads whole. */
  private show(head: number) {
    if (!this.doc) return;
    this.shownId = head;
    this.shown = [];
    for (const id of paragraphBlocks(this.doc.blocks, this.doc.prev, head)) {
      const el = this.els.get(id);
      if (el) {
        el.classList.add("shown");
        this.shown.push(el);
      }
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
    const probe = this.probes.get(layer);
    const scale = (probe?.getBoundingClientRect().width ?? 0) / PROBE;
    if (!scale) return null;
    const r = layer.getBoundingClientRect();
    const px = (x - r.left) / scale;
    const py = (y - r.top) / scale;
    return blockAtPoint(this.doc.byPage.get(page) ?? [], px, py, (b) => this.els.has(b.id));
  }

  dispose() {
    this.offFont();
    this.setDoc(null);
    this.cancelSampling(true);
    this.closeMagnifier();
    this.hideNow();
    this.sizes?.disconnect();
    this.scroller?.removeEventListener("scroll", this.onScrollBound);
    this.scroller = null;
    for (const fn of this.trackCleanups) fn();
    this.trackCleanups = [];
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.hoverFrame);
    clearTimeout(this.holdTimer);
  }
}

/** magnifierButton makes a block's magnifier button, from a template kept. */
let magTemplate: HTMLButtonElement | undefined;
function magnifierButton(): HTMLButtonElement {
  if (!magTemplate) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tr-mag";
    b.title = "放大查看译文";
    b.setAttribute("aria-label", "放大查看译文");
    b.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M11 8v6M8 11h6"/></svg>';
    magTemplate = b;
  }
  return magTemplate.cloneNode(true) as HTMLButtonElement;
}

/** The tooltip of an untranslated block's badge. */
const FAILED_TITLE = "未翻译，保留原文。可点工具栏的“补译”只翻译这些段落。";
/** How long, in ms, a jump waits for its block's page to be drawn to flash
 * its mark. */
const FLASH_WAIT_MS = 3000;

/** failedMark makes the mark of an untranslated block, from a template
 * kept. */
let markTemplate: HTMLElement | undefined;
function failedMark(): HTMLElement {
  if (!markTemplate) {
    const m = document.createElement("div");
    m.className = "tr-failed";
    const badge = document.createElement("span");
    badge.className = "tr-failed-badge";
    badge.title = FAILED_TITLE;
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", FAILED_TITLE);
    badge.textContent = "!";
    m.appendChild(badge);
    markTemplate = m;
  }
  return markTemplate.cloneNode(true) as HTMLElement;
}

/** flashMark plays a mark's flash (.flash) from its start: the class is
 * taken off and its style read, so that putting it back starts it again. */
function flashMark(m: HTMLElement) {
  m.classList.remove("flash");
  void m.offsetWidth;
  m.classList.add("flash");
  m.addEventListener("animationend", () => m.classList.remove("flash"), { once: true });
}

/** samplePageKey builds the deduplication key for a page's backdrop sampling:
 * the sorted stripped block IDs, whether night mode is active, and whether a
 * confirmed canvas draw (drawn === true) has completed for the page. */
export function samplePageKey(stripped: ReadonlySet<number> | undefined, night: boolean, confirmedDrawn: boolean): string {
  const ids = stripped?.size ? [...stripped].sort((a, b) => a - b).join(",") : "";
  return `${ids}|${night ? 1 : 0}|${confirmedDrawn ? 1 : 0}`;
}

/** pickSamplePage chooses the next queued page to sample: visible pages (overlapping
 * [viewTop, viewBottom]) come first, ordered by distance from the viewport centre,
 * followed by off-screen sized pages closest to the viewport centre. */
export function pickSamplePage(
  candidates: readonly { page: number; top: number; bottom: number; sized: boolean }[],
  viewTop: number,
  viewBottom: number,
): number | null {
  if (!candidates.length) return null;
  const mid = (viewTop + viewBottom) / 2;
  let best: (typeof candidates)[number] | null = null;
  let bestVisible = false;
  let bestDist = Infinity;
  for (const c of candidates) {
    const visible = c.sized && c.bottom > viewTop && c.top < viewBottom;
    const dist = c.sized ? Math.abs((c.top + c.bottom) / 2 - mid) : Infinity;
    if (
      !best ||
      (visible && !bestVisible) ||
      (visible === bestVisible && (dist < bestDist || (dist === bestDist && c.page < best.page)))
    ) {
      best = c;
      bestVisible = visible;
      bestDist = dist;
    }
  }
  return best ? best.page : null;
}

/** pageCanvas returns the canvas pdf.js drew a page on whole, the one that
 * covers the page's layer (r; coversPage): not a detail view, whose class,
 * detailView, pdf.js sets only with enableOptimizedPartialRendering, nor
 * one night reading laid over it. Null while there is none: pdf.js takes
 * the canvas away as it cancels a drawing, until it draws the page again. */
function pageCanvas(div: HTMLElement, r: DOMRect): HTMLCanvasElement | null {
  for (const c of div.querySelectorAll<HTMLCanvasElement>(".canvasWrapper > canvas:not(.peek-canvas):not(.peek-detail-canvas)"))
    if (c.width && c.height && coversPage(c.getBoundingClientRect(), r)) return c;
  return null;
}

/** paintBackdrop sets the colours a translation is set on, or lets it have
 * the style's, white paper with dark ink. */
function paintBackdrop(el: HTMLElement, bd?: Backdrop | null) {
  if (bd) {
    el.style.setProperty("--tr-bg", bd.bg);
    el.style.setProperty("--tr-fg", bd.fg);
  } else {
    el.style.removeProperty("--tr-bg");
    el.style.removeProperty("--tr-fg");
  }
  el.classList.toggle("on-dark", !!bd?.dark);
}

/** measure tells how a block's translation lays out at the size it is set
 * in. When maxHeight is given (read before .fitting removes max-height), it
 * compares the block's natural line-box height against maxHeight rather than
 * scrollHeight: KaTeX's .vlist subscripts protrude below the last line box
 * by a few px at every font scale and are counted in scrollHeight even when
 * the block fits (#152). Read after the sizes of a round are set, it lays
 * out once for them all. */
export function measure(el: HTMLElement, maxHeight?: number): Measure {
  const style = getComputedStyle(el);
  const finite = maxHeight !== undefined && Number.isFinite(maxHeight);
  return {
    tall: finite ? parseFloat(style.height) > maxHeight + 1 : el.scrollHeight > el.clientHeight + 1,
    wide: el.scrollWidth > el.clientWidth + sideSlack(parseFloat(style.fontSize)),
  };
}

/** textUnits lists what of a block's text looseBreaks counts, in order:
 * its text nodes, a character each, and its formulas, one each. */
function textUnits(el: HTMLElement): (Text | HTMLElement)[] {
  const out: (Text | HTMLElement)[] = [];
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c instanceof Text) out.push(c);
      else if (c instanceof HTMLElement && !c.classList.contains("tr-mag") && !c.classList.contains("tr-br")) {
        if (c.classList.contains("katex")) out.push(c);
        else walk(c);
      }
    }
  };
  walk(el);
  return out;
}

const unitLength = (u: Text | HTMLElement) => (u instanceof Text ? u.length : 1);

/** looseBreaks finds the loose lines of a block of prose set flush left
 * (loose), as the export finds them (lineSpacing), and tells where the
 * line after each starts, as an offset in its text (textUnits). A line
 * break there (setBreaks) keeps the loose line flush left in a justified
 * block. Read after the blocks of a group are set, it lays out once for
 * them all. */
function looseBreaks(el: HTMLElement): number[] {
  const style = getComputedStyle(el);
  const size = parseFloat(style.fontSize);
  const padL = parseFloat(style.paddingLeft) || 0;
  const max = el.clientWidth - padL - (parseFloat(style.paddingRight) || 0);
  const box = el.getBoundingClientRect();
  // The boxes are on screen, the size and width in layout px.
  const k = el.offsetWidth ? box.width / el.offsetWidth : 1;
  if (!(max > 0 && size > 0 && k > 0)) return [];
  const units = textUnits(el);
  const range = document.createRange();
  const rects = units.map((u): LineRect[] => {
    if (!(u instanceof Text)) return [u.getBoundingClientRect()];
    range.selectNodeContents(u);
    return [...range.getClientRects()];
  });
  const lines = lineBoxes(rects.flat(), size * k);
  const left = box.left + (el.clientLeft + padL) * k;
  const out: number[] = [];
  for (let n = 0; n + 1 < lines.length; n++) {
    const [line, next] = [lines[n]!, lines[n + 1]!];
    if (!loose((line.right - left) / k, max, size)) continue;
    // The first character below halfway to the next line, or, for a space
    // with no box of its own, the first one after it with a box.
    const y = (line.top + line.bottom + next.top + next.bottom) / 4;
    const below = (r: LineRect) => r.bottom - r.top > 0.5 && (r.top + r.bottom) / 2 > y;
    const charBelow = (t: Text, i: number) => {
      for (; i < t.length; i++) {
        range.setStart(t, i);
        range.setEnd(t, i + 1);
        const r = range.getBoundingClientRect();
        if (r.height > 0.5) return below(r);
      }
      return true;
    };
    let at = 0;
    for (let i = 0; i < units.length; i++) {
      const u = units[i]!;
      if (!rects[i]!.some(below)) {
        at += unitLength(u);
        continue;
      }
      if (u instanceof Text) {
        let [lo, hi] = [0, u.length - 1];
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (charBelow(u, mid)) hi = mid;
          else lo = mid + 1;
        }
        at += lo;
      }
      out.push(at);
      break;
    }
  }
  return out;
}

/** setBreaks puts a line break (br.tr-br) in a block's text at each offset
 * looseBreaks found, and takes away those it put before. A line that ends
 * in one is not justified. */
function setBreaks(el: HTMLElement, at: readonly number[]) {
  const key = at.join();
  // A new translation replaced the text, and its breaks with it.
  const old = el.querySelectorAll(".tr-br");
  if ((old.length ? el.dataset.breaks : "") === key) return;
  for (const br of old) br.remove();
  el.normalize();
  el.dataset.breaks = key;
  const units = textUnits(el);
  let i = 0;
  let start = 0; // where units[i] starts
  for (const off of at) {
    while (i < units.length && start + unitLength(units[i]!) <= off) start += unitLength(units[i++]!);
    let u = units[i];
    if (!u) break;
    if (u instanceof Text && off > start) {
      units[i] = u = u.splitText(off - start);
      start = off;
    }
    const br = document.createElement("br");
    br.className = "tr-br";
    u.before(br);
  }
}

/** The fits found, by paper, language, block, its box, its text and the
 * font: kept across overlays and documents, as both views of a paper lay
 * out the same translations, and a paper opened again, a language shown
 * again, or a font chosen again, has the same. A fit holds at any scale
 * (setFont), so a zoom keeps them. */
const fitted = new Map<string, Fitted>();

/** A translation's font scale and line height in its room, whether it
 * is too tall for it even at the smallest size, and where the lines after
 * its loose ones start (looseBreaks). */
interface Fitted {
  scale: number;
  tight: boolean;
  over: boolean;
  breaks?: number[];
}

function fitKey(doc: TranslationDoc, b: Block, text: string): string {
  const r = doc.room(b);
  return [doc.paperId, doc.language, translationFont.value, b.id, b.kind, b.size, b.x, b.y, b.w, b.h, r.w, r.h, text].join("\n");
}

/** keepFit keeps a fit, dropping the oldest past FITTED_MAX. */
function keepFit(key: string, fit: Fitted) {
  fitted.delete(key);
  fitted.set(key, fit);
  if (fitted.size > FITTED_MAX) fitted.delete(fitted.keys().next().value!);
}

const escapeHTML = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

interface Piece {
  text: string;
  math: boolean;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  /** Code, in a monospaced font, and its colour, if not the ink's. */
  code: boolean;
  color?: string;
  /** The unbreakable group the piece is in, around one formula. */
  nobr?: number;
}

/** What may not break from the formula after it: opening punctuation and
 * the letters of the word the formula goes on (H in H$_2$). */
const glueBefore = /[（「『《〈【〔［｛]?(?:[^\s⺀-鿿豈-﫿　-〿＀-￯]|[\uE000-\uEFFF])*$/;
/** What may not break from the formula before it: the rest of the word,
 * and closing punctuation. */
const glueAfter = /^(?:[^\s⺀-鿿豈-﫿　-〿＀-￯]|[\uE000-\uEFFF])*(?:[，。、；：？！）」』》〉】〕］｝％～]|[\uE000-\uEFFF])*/;
/** What may not break from a superscript alone that opens an item, a
 * footnote's or an affiliation's ($^{3}$滑铁卢大学, $^{3}$ 滑铁卢大学): the
 * first character or word of the item. */
const glueOpened = /^[ \t]?(?:[\uE000-\uEFFF]*[（「『《〈【〔［｛]?[⺀-鿿豈-﫿　-〿＀-￯]|(?:[^\s⺀-鿿豈-﫿　-〿＀-￯]|[\uE000-\uEFFF])+)(?:[，。、；：？！）」』》〉】〕］｝％～]|[\uE000-\uEFFF])*/;
/** Closing punctuation alone. Each of the three takes the marks of links
 * (markLinks) with what it takes: a link on 图 2 ends in the group of the
 * formula after it, as 2 does. */
const closers = /^(?:[，。、；：？！）」』》〉】〕］｝％～]|[\uE000-\uEFFF])*/;

const han = "⺀-鿿豈-﫿　-〿＀-￯";
const sups = "[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?:[,，][⁰¹²³⁴⁵⁶⁷⁸⁹∗†‡§*]+)*";
const word = `(?:[（「『《〈【〔［｛]?[${han}]|[^\\s${han}]+)`;
/** The markers in text that may not break from what they go on, as the
 * export glues them (atomsOf): a superscript or a mark with the first
 * character or word of the item it opens, at the start of a line or after
 * a space (³滑铁卢大学, ³ 滑铁卢大学, ∗共同第一作者), a mark and a space
 * only at the start of a line (∗ 共同第一作者, but not a ∗ b), and a
 * superscript with the character it is set on (问题¹). */
const markers = new RegExp(`(?<=^|\\s)(?:${sups}[ \\t]?|[∗†‡§*])${word}|(?<=^|\\n)[∗†‡§*][ \\t]${word}|[${han}]${sups}`, "gu");

/** plainHTML writes text as HTML, its markers (markers) unbreakable and a
 * <wbr> where its URLs and e-mails may break (splitBreakable); nothing of
 * the kind in an unbreakable group, nobr. */
function plainHTML(text: string, nobr: boolean): string {
  if (nobr) return escapeHTML(text);
  const breaks = (s: string) => splitBreakable(s).map((c) => (c.allowBreak ? "<wbr>" : "") + escapeHTML(c.text)).join("");
  let html = "";
  let last = 0;
  for (const m of text.matchAll(markers)) {
    html += breaks(text.slice(last, m.index)) + `<span class="tr-nobr">${escapeHTML(m[0])}</span>`;
    last = m.index + m[0].length;
  }
  return html + breaks(text.slice(last));
}

/** renderInline turns a translation into HTML, with <b>…</b> as bold,
 * <i>…</i> as italics, <u>…</u> underlined, $…$ as KaTeX and the stretches markLinks marked as
 * links (.tr-link, by their index in data-link, in the box the original
 * draws around links[index], if any); everything else is text. WebKit may break a line on either
 * side of a formula's boxes whatever is next to them, so each formula goes
 * in an unbreakable span with the punctuation and letters it holds on to:
 * （$H_2$）。 never leaves ）。 at the start of a line, nor $^{3}$ the end of
 * one with 滑铁卢大学 on the next. */
export function renderInline(text: string, links?: readonly PageLink[]): string {
  const pieces: Piece[] = [];
  for (const r of inlineRuns(text)) {
    const look = { bold: r.bold, italic: r.italic, underline: r.underline, code: r.code, ...(r.color ? { color: r.color } : {}) };
    // Text and formulas alternate; code has none.
    if (r.code) pieces.push({ text: r.text, math: false, ...look });
    else r.text.split(/(\$[^$\n]{1,400}?\$)/).forEach((t, i) => {
      if (t) pieces.push({ text: t, math: i % 2 === 1, ...look });
    });
  }
  const out: Piece[] = [];
  let groups = 0;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!;
    if (!p.math) {
      out.push(p);
      continue;
    }
    const prev = out[out.length - 1];
    const g = prev?.math ? prev.nobr! : ++groups;
    // A superscript alone opens an item at the start or after a space.
    const opens = supFormula.test(stripLinks(p.text)) && (!prev || (!prev.math && /(?:^|\s)$/.test(stripLinks(prev.text))));
    if (prev && !prev.math && prev.nobr === undefined) {
      const tail = glueBefore.exec(prev.text)![0];
      if (tail) {
        prev.text = prev.text.slice(0, prev.text.length - tail.length);
        out.push({ ...prev, text: tail, math: false, nobr: g });
      }
    }
    out.push({ ...p, nobr: g });
    // What follows, on past the edge of a bold, italic or underlined span:
    // （$H_2$）。 with ） in italics.
    for (let k = i + 1, re = opens ? glueOpened : glueAfter; pieces[k] && !pieces[k]!.math; k++, re = closers) {
      const next = pieces[k]!;
      const head = re.exec(next.text)?.[0] ?? "";
      if (head) {
        out.push({ ...next, text: head, math: false, nobr: g });
        next.text = next.text.slice(head.length);
      }
      if (next.text) break;
    }
  }
  let html = "";
  let open: number | undefined;
  // A link may go on across the pieces, as its words are cut by a bold
  // span or an unbreakable group: each piece of it is a link of its own.
  const state: LinkState = {};
  for (const p of out) {
    if (!p.text) continue;
    // A formula is in the link it starts in, as in the exported PDF: a
    // footnote's mark, $^{1}$, or one in a link on a whole line.
    const inLink = state.link;
    const parts = linkParts(p.text, state);
    if (!p.math && !parts.some((t) => t.text)) continue;
    if (p.nobr !== open) {
      if (open !== undefined) html += "</span>";
      if (p.nobr !== undefined) html += `<span class="tr-nobr">`;
      open = p.nobr;
    }
    const nobr = p.nobr !== undefined;
    let inner = p.math
      ? inLink === undefined ? tex(stripLinks(p.text)) : linkSpan(inLink, tex(stripLinks(p.text)), links)
      : parts.map((t) => (t.link === undefined ? plainHTML(t.text, nobr) : linkSpan(t.link, plainHTML(t.text, nobr), links))).join("");
    if (p.code) inner = `<code class="tr-code">${inner}</code>`;
    if (p.italic) inner = `<em>${inner}</em>`;
    if (p.underline) inner = `<u>${inner}</u>`;
    if (p.color) inner = colorSpan(p.color, inner);
    html += p.bold ? `<strong>${inner}</strong>` : inner;
  }
  return open === undefined ? html : html + "</span>";
}

/** colorSpan puts HTML in the colour the original draws its text in: as
 * it is by day, and at night as the page's canvas is drawn, inverted with
 * its hue kept, and light enough to read (nightInk; .tr-c in style.css). */
function colorSpan(hex: string, inner: string): string {
  const rgb = parseHex(hex);
  if (!rgb) return inner;
  const night = nightInk(rgb);
  return `<span class="tr-c" style="--c: rgb(${rgb.join(" ")}); --c-night: rgb(${night.join(" ")})">${inner}</span>`;
}

/** linkSpan puts HTML in the span of link i, preserving the original's link
 * appearance: its box (.tr-link.boxed), plain body ink (.tr-link.plain) when
 * the original draws unboxed links in plain text ink, its original ink colour
 * (.tr-link.colored, with nightInk for night mode), or the default link blue
 * when the original's ink colour is unknown. */
function linkSpan(i: number, inner: string, links?: readonly PageLink[]): string {
  const link = links?.[i];
  const box = link?.box;
  if (box) return `<span class="tr-link boxed ${box.style}" data-link="${i}" style="${boxStyle(box)}">${inner}</span>`;
  if (link?.color === "") return `<span class="tr-link plain" data-link="${i}">${inner}</span>`;
  if (link?.color) {
    const rgb = parseHex(link.color);
    if (rgb) {
      const night = nightInk(rgb);
      return `<span class="tr-link colored" data-link="${i}" style="--c: rgb(${rgb.join(" ")}); --c-night: rgb(${night.join(" ")})">${inner}</span>`;
    }
  }
  return `<span class="tr-link" data-link="${i}">${inner}</span>`;
}

/** boxStyle gives a link box's colour, width and dashes, in CSS pixels as
 * pdf.js draws the original's at any zoom. */
function boxStyle(b: LinkBox): string {
  const px = (n: number) => `${Math.round(n * 100) / 100}px`;
  return `--link-color: rgb(${b.color.join(" ")}); --link-width: ${px(b.width)}` + (b.dash?.[0] ? `; --link-dash: ${px(b.dash[0])}` : "");
}

/** tex renders $…$ with KaTeX, or leaves it as text if it cannot. */
function tex(src: string): string {
  try {
    return breakInside(katex.renderToString(src.slice(1, -1), { throwOnError: false, output: "html", strict: "ignore" }));
  } catch {
    return escapeHTML(src);
  }
}

/** breakInside lets a formula in an unbreakable span break again where
 * KaTeX lets it, between its boxes after the first. WebKit takes a break
 * before a box from the elements it starts, so the formula's own element
 * may not wrap, or the line could break before its first box. */
function breakInside(html: string): string {
  const open = /<span class="katex-html"[^>]*>/.exec(html);
  // A \\ in the formula breaks its line by a rule for the boxes alone.
  if (!open || html.includes("katex-newline")) return html;
  const start = open.index + open[0].length;
  if (!html.startsWith("<span", start)) return html;
  const first = spanEnd(html, start);
  const end = spanEnd(html, open.index) - "</span>".length;
  if (first < 0 || end <= first) return html;
  return `${html.slice(0, first)}<span class="tr-wrap">${html.slice(first, end)}</span>${html.slice(end)}`;
}

/** spanEnd returns where the <span> element that starts at i ends, or -1. */
function spanEnd(html: string, i: number): number {
  const re = /<span\b|<\/span>/g;
  re.lastIndex = i;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0] === "</span>" ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}
