// Split view's paired paragraphs (#80): the pointer over a paragraph on one
// side frames the same paragraph on the other. Both sides show the same
// pages, so one TranslationDoc's blocks, in page units, are where the
// paragraph is on either side.
import { inRect } from "./geom";
import type { Block } from "./mygo";
import type { TranslationDoc } from "./overlay";
import { pagePoint } from "./zoom";

/** blockAtPoint returns the block whose box holds a point of its page, in
 * page units, the smallest one if boxes overlap, or null. */
export function blockAtPoint(blocks: Iterable<Block>, x: number, y: number, accept: (b: Block) => boolean = () => true): number | null {
  let best: number | null = null;
  let area = Infinity;
  for (const b of blocks) {
    if (!inRect(b, x, y) || b.w * b.h >= area || !accept(b)) continue;
    best = b.id;
    area = b.w * b.h;
  }
  return best;
}

/** paragraphHead returns the first block of the paragraph a block belongs
 * to, going back through the blocks it was broken from (Block.next
 * reversed). Only earlier blocks lead back, so a broken chain cannot loop. */
export function paragraphHead(prev: ReadonlyMap<number, number>, id: number): number {
  for (let p = prev.get(id); p !== undefined && p < id; p = prev.get(id)) id = p;
  return id;
}

/** paragraphBlocks lists the blocks of the paragraph a block belongs to, in
 * order from its first: all of them, when a column or page break split it.
 * Only later blocks lead on, so a broken chain cannot loop. */
export function paragraphBlocks(blocks: ArrayLike<Block | undefined>, prev: ReadonlyMap<number, number>, id: number): number[] {
  const out: number[] = [];
  for (let at: number | undefined = paragraphHead(prev, id); at !== undefined; ) {
    const b: Block | undefined = blocks[at];
    if (!b) break;
    out.push(at);
    at = b.next && b.next > at ? b.next : undefined;
  }
  return out;
}

/** The size of a page as laid out, in the window. */
interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** pageUnits is where a point of the window lies on a page laid out at
 * rect, in the page's own units (Page, Block), whatever its zoom. */
export function pageUnits(rect: PageRect, size: { w: number; h: number }, x: number, y: number): { x: number; y: number } {
  const f = pagePoint(rect, { x, y });
  return { x: f.x * size.w, y: f.y * size.h };
}

/** One side of the split, as the pairing sees it. */
interface PairSide {
  /** The view's scrolling element, which holds its pages. */
  el: HTMLElement;
  pageDiv(page: number): HTMLElement | null;
  /** The element of a block's translation, on the side that shows them. */
  translation?(id: number): HTMLElement | undefined;
}

/** SplitPairing frames, on the other side of the split, the paragraph the
 * pointer is over. A block shown translated is outlined itself (.paired),
 * as its translation may take more room than the original's box; any other
 * gets a frame of the box, in the page (.pair-frame). Neither takes the
 * pointer, nor touches the find bar's marks or the translation's own. */
export class SplitPairing {
  private doc: TranslationDoc | null = null;
  private on = false;
  /** The pointer, in the window, and the side it is over. */
  private point: { x: number; y: number; side: number } | null = null;
  private frame = 0;
  /** The paragraph framed: the side it is framed on and its first block. */
  private shown: { side: number; head: number } | null = null;
  private marked: HTMLElement[] = [];
  private frames: HTMLElement[] = [];
  private offBlur: () => void;

  constructor(private sides: [PairSide, PairSide]) {
    sides.forEach((s, i) => {
      s.el.addEventListener("mousemove", (e) => {
        this.point = { x: e.clientX, y: e.clientY, side: i };
        this.schedule();
      });
      s.el.addEventListener("mouseleave", () => {
        if (this.point?.side !== i) return;
        this.point = null;
        this.clear();
      });
      // Scrolling moves the pages under a pointer that stays.
      s.el.addEventListener("scroll", () => this.point?.side === i && this.schedule(), { passive: true });
    });
    const onBlur = () => {
      this.point = null;
      this.clear();
    };
    window.addEventListener("blur", onBlur);
    this.offBlur = () => window.removeEventListener("blur", onBlur);
  }

  /** setDoc takes the paragraphs of the paper shown, or none. */
  setDoc(doc: TranslationDoc | null) {
    if (doc === this.doc) return;
    this.doc = doc;
    this.clear();
  }

  /** setOn pairs the sides while the split shows, and stops otherwise. */
  setOn(on: boolean) {
    if (this.on === on) return;
    this.on = on;
    if (!on) this.clear();
    else this.schedule();
  }

  /** refresh frames the paragraph again, after a page was drawn anew
   * (pdf.js empties a page as it draws it) or a translation came. */
  refresh() {
    if (!this.shown) return;
    const { side, head } = this.shown;
    this.clear();
    this.draw(side, head);
  }

  private schedule() {
    if (!this.on || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.update();
    });
  }

  private update() {
    const p = this.point;
    const id = p && this.on ? this.hit(p.side, p.x, p.y) : null;
    if (id === null || !this.doc) return this.clear();
    const side = 1 - p!.side;
    const head = paragraphHead(this.doc.prev, id);
    if (this.shown?.side === side && this.shown.head === head) return;
    this.clear();
    this.draw(side, head);
  }

  /** hit returns the block under a point of a side: the translation there,
   * if one shows, else the original's box that holds it. */
  private hit(side: number, x: number, y: number): number | null {
    const doc = this.doc;
    const s = this.sides[side]!;
    const el = document.elementFromPoint(x, y);
    if (!doc || !el || !s.el.contains(el)) return null;
    const tr = el.closest<HTMLElement>(".tr-block[data-id]");
    if (tr) {
      const id = Number(tr.dataset.id);
      if (doc.blocks[id]) return id;
    }
    const pageEl = el.closest<HTMLElement>(".page");
    const page = Number(pageEl?.dataset.pageNumber);
    const size = doc.pages[page - 1];
    if (!pageEl || !size) return null;
    const at = pageUnits(pageEl.getBoundingClientRect(), size, x, y);
    return blockAtPoint(doc.byPage.get(page) ?? [], at.x, at.y);
  }

  private draw(side: number, head: number) {
    const doc = this.doc;
    if (!doc) return;
    const s = this.sides[side]!;
    this.shown = { side, head };
    const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
    for (const id of paragraphBlocks(doc.blocks, doc.prev, head)) {
      const b = doc.blocks[id]!;
      const tr = s.translation?.(id);
      if (tr?.isConnected) {
        tr.classList.add("paired");
        this.marked.push(tr);
        continue;
      }
      const div = s.pageDiv(b.page);
      if (!div) continue;
      const f = document.createElement("div");
      f.className = "pair-frame";
      Object.assign(f.style, { left: px(b.x), top: px(b.y), width: px(b.w), height: px(b.h) });
      div.appendChild(f);
      this.frames.push(f);
    }
  }

  clear() {
    for (const el of this.marked) el.classList.remove("paired");
    for (const f of this.frames) f.remove();
    this.marked = [];
    this.frames = [];
    this.shown = null;
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.offBlur();
    this.clear();
  }
}
