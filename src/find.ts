// The reader's find bar (⌘F): it finds text in the original, where pdf.js
// searches and marks it (PdfView.find), or in the translation laid over
// the pages, which it searches itself and marks with the CSS Custom
// Highlight API, leaving the blocks' HTML as it is (see Overlay.onBlocks).
import { FORMULA, TextIndex, countText, findIn, fold, keep, readingOrder, startAt, step, type Hit, type Span } from "./findtext";
import { openLayer } from "./keys";
import type { Overlay, TranslationDoc } from "./overlay";
import type { FindProgress, PdfView } from "./pdfview";
import { withShortcut } from "./shortcuts";
import { h, icon, iconButton, isIME, setText } from "./ui";

export type FindSide = "original" | "translation";

/** What the bar searches: the original text of a view, or the translation
 * an overlay lays over it. */
export interface FindScope {
  side: FindSide;
  view: PdfView;
  /** The translation, and the overlay that shows it, for "translation". */
  overlay?: Overlay;
  doc?: TranslationDoc | null;
  /** Both sides show, in split view: the user picks which to search. */
  switchable: boolean;
}

interface FindHost {
  /** The search scrolls a view: in split view the other follows. */
  moved(view: PdfView): void;
  /** The user picked the side to search, in split view. */
  pick(side: FindSide): void;
}

/** How long the translation waits for more of it to arrive before it is
 * searched again, as a translation fills in. */
const RECOUNT_MS = 300;

export class FindBar {
  readonly el: HTMLElement;
  private input: HTMLInputElement;
  private count: HTMLElement;
  private sides: HTMLElement;
  private sideButtons: Record<FindSide, HTMLButtonElement>;
  private scope: FindScope | null = null;
  private tr = new TranslationFind();
  /** Takes the bar off the Esc layers while it shows. */
  private offLayer: (() => void) | null = null;
  /** The query last searched for in the scope, as it was matched: typing
   * that leaves it as it was (a space at its end) searches nothing anew. */
  private searched = "";

  constructor(private host: FindHost) {
    const side = (s: FindSide, label: string) =>
      h("button.seg", { type: "button", "aria-pressed": "false", onclick: () => this.host.pick(s) }, label);
    this.sideButtons = { original: side("original", "原文"), translation: side("translation", "译文") };
    this.sides = h("div.segmented.find-sides", { role: "group", "aria-label": "查找范围", hidden: true }, this.sideButtons.original, this.sideButtons.translation);
    this.input = h("input.find-input", {
      type: "text",
      spellcheck: false,
      autocomplete: "off",
      "aria-label": "查找",
      placeholder: "查找",
    });
    this.count = h("span.find-count", { role: "status", "aria-live": "polite" });
    this.el = h(
      "div.find-bar",
      { hidden: true, role: "search" },
      this.sides,
      h("label.find-field", icon("search", 14), this.input, this.count),
      iconButton("chevronUp", withShortcut("上一个", "findPrevious"), () => this.step(-1)),
      iconButton("chevronDown", withShortcut("下一个", "findNext"), () => this.step(1)),
      iconButton("x", "关闭 (Esc)", () => this.close()),
    );
    // Typing searches anew, once the input method has put its text in.
    this.input.addEventListener("input", (e) => {
      if (!(e as InputEvent).isComposing) this.search(1);
    });
    this.input.addEventListener("compositionend", () => this.search(1));
    this.input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || isIME(e)) return;
      e.preventDefault();
      this.step(e.shiftKey ? -1 : 1);
    });
    this.tr.onCount = (current, total) => this.showCount(current, total, false);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  get currentQuery(): string {
    return this.input.value;
  }

  /** suspend detaches transient Esc layers and global CSS.highlights when this
   * tab moves to the background, while keeping the bar open and its query/hits intact. */
  suspend() {
    if (!this.isOpen) return;
    if (this.el.contains(document.activeElement)) this.input.blur();
    this.offLayer?.();
    this.offLayer = null;
    this.tr.suspend();
  }

  /** resume re-registers the Esc layer and global CSS.highlights when this tab
   * returns to the foreground. */
  resume() {
    if (!this.isOpen) return;
    this.offLayer ??= openLayer(this.el, () => this.close());
    this.tr.resume();
  }

  /** dispose closes the bar and releases all listeners and highlight ranges. */
  dispose() {
    this.close();
  }

  /** open shows the bar searching scope, the query in it selected to type
   * over, or the text given in its place; open already, it takes the scope,
   * which may have changed side. */
  open(scope: FindScope | null, text?: string) {
    if (text !== undefined) this.input.value = text;
    if (!this.isOpen) {
      this.el.hidden = false;
      const back = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
      this.offLayer = openLayer(this.el, () => this.close(), back);
    }
    this.setScope(scope);
    // Text given for the query is searched; the query the scope was just
    // searched for is not searched again (see searched).
    this.search(1);
    this.input.focus();
    this.input.select();
  }

  /** close hides the bar and takes the marks off the pages; the query
   * stays for the next time. */
  close() {
    if (!this.isOpen) return;
    const inside = this.el.contains(document.activeElement);
    this.el.hidden = true;
    this.offLayer?.();
    this.offLayer = null;
    this.detach();
    this.scope = null;
    if (inside) this.input.blur();
  }

  /** again steps to the next or previous match (⌘G, ⇧⌘G), showing the bar
   * first if it is closed. */
  again(dir: 1 | -1, scope: FindScope | null) {
    if (!this.isOpen) {
      if (!this.query()) return this.open(scope);
      this.el.hidden = false;
      this.offLayer = openLayer(this.el, () => this.close());
      this.setScope(scope, dir);
      return;
    }
    this.step(dir);
  }

  /** setScope searches what the reader shows now, as the mode, the side
   * or the document changes. The same scope is left alone; a new one is
   * searched from the place it shows. */
  setScope(scope: FindScope | null, dir: 1 | -1 = 1) {
    const was = this.scope;
    const same = !!was && !!scope && was.side === scope.side && was.view === scope.view && was.doc === scope.doc && was.overlay === scope.overlay;
    if (scope) this.showSides(scope);
    if (!this.isOpen) return;
    if (same) {
      this.scope = scope;
      return;
    }
    if (was) this.detach();
    this.scope = scope;
    if (!scope) return this.showCount(0, 0, false);
    if (scope.side === "original") scope.view.onFind = (p) => this.progress(scope, p);
    else this.tr.attach(scope.view, scope.overlay!, scope.doc ?? null, () => this.host.moved(scope.view));
    this.showCount(0, 0, false);
    this.search(dir);
  }

  /** The query, as typed but for the space at its ends. */
  private query(): string {
    return this.input.value.trim();
  }

  /** search searches the scope for the query anew, from the place shown. */
  private search(dir: 1 | -1) {
    const s = this.scope;
    const q = this.query();
    if (!s) return;
    const key = s.side === "translation" ? fold(q).text : q;
    if (key === this.searched) return;
    this.searched = key;
    if (s.side === "translation") return this.tr.search(key, dir);
    if (!q) {
      s.view.endFind();
      return this.showCount(0, 0, false);
    }
    this.host.moved(s.view);
    s.view.find(q, dir < 0);
  }

  /** step goes to the next or previous match, or, with no query, back to
   * the query to type one. */
  private step(dir: 1 | -1) {
    const s = this.scope;
    if (!s || !this.query()) return this.input.focus();
    if (s.side === "translation") return this.tr.step(dir);
    this.host.moved(s.view);
    s.view.find(this.query(), dir < 0);
  }

  /** detach takes the search of the scope away, and its marks. */
  private detach() {
    const s = this.scope;
    this.searched = "";
    if (!s) return;
    if (s.side === "original") {
      s.view.onFind = null;
      s.view.endFind();
    } else this.tr.detach();
  }

  private progress(scope: FindScope, p: FindProgress) {
    if (scope === this.scope) this.showCount(p.current, p.total, p.pending);
  }

  private showCount(current: number, total: number, pending: boolean) {
    const q = this.query();
    setText(this.count, "textContent", countText(current, total, pending, q));
    this.el.classList.toggle("none", !!q && !pending && total === 0);
  }

  /** showSides shows which side is searched, and lets the user pick one in
   * split view. */
  private showSides(scope: FindScope) {
    if (this.sides.hidden !== !scope.switchable) this.sides.hidden = !scope.switchable;
    for (const s of ["original", "translation"] as const) {
      const b = this.sideButtons[s];
      const on = s === scope.side;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    const hint = scope.side === "original" ? "在原文中查找" : "在译文中查找";
    if (this.input.placeholder !== hint) this.input.placeholder = hint;
  }
}

/** The CSS Custom Highlight API, where WebKit has it (Safari 17.2 on). */
const highlights: { set(name: string, h: Highlight): void } | undefined =
  typeof CSS !== "undefined" && typeof Highlight !== "undefined" ? (CSS as unknown as { highlights?: { set(name: string, h: Highlight): void } }).highlights : undefined;

/** The highlights of the matches in the translation, and of the one shown;
 * style.css colours them as pdf.js's marks in the original. */
let marks: { all: Highlight; current: Highlight } | null = null;
function markSets() {
  if (!marks && highlights) {
    const all = new Highlight();
    const current = new Highlight();
    all.priority = 10;
    current.priority = 11;
    marks = { all, current };
    highlights.set("find-match", marks.all);
    highlights.set("find-current", marks.current);
  }
  return marks;
}

/**
 * TranslationFind searches the translation over a view, steps between its
 * matches and marks them: every match in the blocks laid out, and the one
 * shown apart. A block laid out again, or put back on its page, is marked
 * again (Overlay.onBlocks). Without the Highlight API a block with matches
 * is marked whole (.find-hit), and the one shown (.find-current).
 */
class TranslationFind {
  onCount: ((current: number, total: number) => void) | null = null;
  private view: PdfView | null = null;
  private overlay: Overlay | null = null;
  private doc: TranslationDoc | null = null;
  private moved: () => void = () => {};
  private offDoc: (() => void) | null = null;
  private index = new TextIndex();
  /** The doc's blocks, in the order the matches go in, and each block's
   * place in it. */
  private order: TranslationDoc["blocks"] = [];
  private rank = new Map<number, number>();
  private query = "";
  private hits: Hit[] = [];
  private current = -1;
  /** The marks in each block, one for each match its element shows. */
  private ranges = new Map<number, Range[]>();
  /** Blocks marked by class: those with matches, without the Highlight
   * API, and the one shown. */
  private classed = new Set<HTMLElement>();
  /** The match shown, whose block was not laid out yet: it is scrolled to
   * exactly once it is (mark). */
  private revealing: Hit | null = null;
  private recount: ReturnType<typeof setTimeout> | undefined;
  /** True while this tab is hidden in the background: own ranges stay out of
   * the shared CSS.highlights sets until resume() re-applies them. */
  private suspended = false;

  attach(view: PdfView, overlay: Overlay, doc: TranslationDoc | null, moved: () => void) {
    this.detach();
    this.view = view;
    this.overlay = overlay;
    this.doc = doc;
    this.moved = moved;
    this.index = new TextIndex();
    this.order = doc ? readingOrder(doc.blocks) : [];
    this.rank = new Map(this.order.map((b, i) => [b.id, i]));
    overlay.onBlocks = (ids) => {
      if (!this.query) return;
      for (const id of ids) this.mark(id);
    };
    // As the translation fills in, its matches are counted again; the one
    // shown stays, and the view where it is.
    if (doc)
      this.offDoc = doc.on(() => {
        if (!this.query || this.recount !== undefined) return;
        this.recount = setTimeout(() => {
          this.recount = undefined;
          this.find(false, 1);
        }, RECOUNT_MS);
      });
  }

  detach() {
    this.clear();
    this.offDoc?.();
    this.offDoc = null;
    clearTimeout(this.recount);
    this.recount = undefined;
    if (this.overlay) this.overlay.onBlocks = null;
    this.view = this.overlay = this.doc = null;
    this.query = "";
    this.hits = [];
    this.current = -1;
  }

  /** search finds a folded query, from the place the view shows, going on
   * or back. */
  search(query: string, dir: 1 | -1) {
    this.query = query;
    this.find(true, dir);
  }

  step(dir: 1 | -1) {
    if (!this.hits.length) return this.tell();
    this.select(step(this.current, this.hits.length, dir));
    this.reveal();
  }

  /** find counts the matches again, and marks them; fresh, it shows the
   * first from the view's place, else the one shown before, or the next. */
  private find(fresh: boolean, dir: 1 | -1) {
    const doc = this.doc;
    const was = this.hits[this.current] ?? null;
    this.clear();
    this.hits = [];
    this.current = -1;
    if (!doc || !this.view || !this.query) return this.tell();
    this.hits = this.index.hits(this.order, (id) => doc.items.get(id), this.query).hits;
    const ids = new Set(this.hits.map((h) => h.id));
    for (const id of ids) this.mark(id);
    if (fresh) {
      this.select(startAt(this.hits, (id) => doc.blocks[id], this.view.top, dir));
      this.reveal();
    } else this.select(keep(this.hits, was, (id) => this.rank.get(id) ?? -1));
  }

  /** select makes match i the one shown, and tells the count. */
  private select(i: number) {
    const before = this.hits[this.current];
    this.current = i;
    if (before) this.paintCurrent(before.id);
    const now = this.hits[i];
    if (now && now.id !== before?.id) this.paintCurrent(now.id);
    this.tell();
  }

  private tell() {
    this.onCount?.(this.current + 1, this.hits.length);
  }

  /** reveal scrolls to the match shown: to it, if its block is laid out,
   * else to the block, and to it once the block is (mark). */
  private reveal() {
    const hit = this.hits[this.current];
    const b = hit && this.doc?.blocks[hit.id];
    if (!hit || !b || !this.view) return;
    this.moved();
    this.revealing = null;
    if (this.revealMark(hit)) return;
    this.view.revealBox(b.page, b);
    this.revealing = hit;
  }

  /** revealMark scrolls to a match's mark, if its block is laid out, and
   * tells whether it did. A match in the part of its block cut off is not
   * there to see: the block is scrolled to, and, if it is cut off for good
   * (.overflow), it brings its magnifier out (.find-clipped, style.css). */
  private revealMark(hit: Hit): boolean {
    const el = this.overlay?.block(hit.id);
    const r = this.ranges.get(hit.id)?.[hit.k];
    if (!el?.isConnected || !this.view) return false;
    const rect = r?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (!box.height) return false;
    const clipped = !!rect?.height && (rect.bottom > box.bottom + 1 || rect.top < box.top - 1);
    this.view.revealRect(rect?.height && !clipped ? rect : box);
    this.setClass(el, "find-clipped", clipped);
    return true;
  }

  /** suspend removes this instance's ranges from CSS.highlights while keeping
   * them stored so resume() can restore them on tab switch. */
  suspend() {
    if (this.suspended) return;
    this.suspended = true;
    const sets = markSets();
    if (!sets) return;
    for (const list of this.ranges.values()) {
      for (const r of list) {
        sets.all.delete(r);
        sets.current.delete(r);
      }
    }
  }

  /** resume re-applies this instance's ranges to CSS.highlights when its tab
   * becomes active again. */
  resume() {
    if (!this.suspended) return;
    this.suspended = false;
    const sets = markSets();
    if (!sets) return;
    const hit = this.hits[this.current];
    for (const [id, list] of this.ranges) {
      const on = hit?.id === id;
      list.forEach((r, k) => {
        if (on && k === hit.k) sets.current.add(r);
        else sets.all.add(r);
      });
    }
  }

  /** mark marks the matches a block's element shows, again: its content
   * may be new, or have been out of the document, which collapses marks. */
  private mark(id: number) {
    const sets = markSets();
    for (const r of this.ranges.get(id) ?? []) (sets?.all.delete(r), sets?.current.delete(r));
    this.ranges.delete(id);
    const el = this.overlay?.block(id);
    if (!el) return;
    const found = blockMatches(el, this.query);
    if (found.length) this.ranges.set(id, found);
    if (sets) {
      if (!this.suspended) for (const r of found) sets.all.add(r);
    } else this.setClass(el, "find-hit", found.length > 0);
    this.paintCurrent(id);
    const r = this.revealing;
    if (r?.id === id && el.isConnected && this.hits[this.current] === r) {
      this.revealing = null;
      this.revealMark(r);
    }
  }

  /** paintCurrent shows a block's marks as they are now: the one shown
   * apart from the rest. */
  private paintCurrent(id: number) {
    const el = this.overlay?.block(id);
    const hit = this.hits[this.current];
    const on = hit?.id === id;
    const sets = markSets();
    if (sets && !this.suspended) {
      (this.ranges.get(id) ?? []).forEach((r, k) => {
        const cur = on && k === hit.k;
        sets.current[cur ? "add" : "delete"](r);
        sets.all[cur ? "delete" : "add"](r);
      });
    }
    if (el) {
      // Without its own mark, the block shown is marked whole.
      this.setClass(el, "find-current", on && (!sets || !this.ranges.get(id)?.[hit.k]));
      if (!on) this.setClass(el, "find-clipped", false);
    }
  }

  private setClass(el: HTMLElement, cls: string, on: boolean) {
    if (el.classList.contains(cls) === on) return;
    el.classList.toggle(cls, on);
    if (on) this.classed.add(el);
  }

  /** clear takes every mark of this instance away (without wiping other tabs' highlights). */
  private clear() {
    const sets = markSets();
    if (sets) {
      for (const list of this.ranges.values()) {
        for (const r of list) {
          sets.all.delete(r);
          sets.current.delete(r);
        }
      }
    }
    this.ranges.clear();
    for (const el of this.classed) el.classList.remove("find-hit", "find-current", "find-clipped");
    this.classed.clear();
    this.revealing = null;
  }
}

/** A stretch of a block's text as it shows: a text node, or a formula,
 * which counts as one FORMULA. */
interface Piece {
  start: number;
  end: number;
  node: Node;
  text: boolean;
}

/** blockMatches finds a folded query in what a block's element shows, and
 * returns a range for each match. Its text is read as shownText reads the
 * translation: the formulas one character each, the magnifier nothing. */
function blockMatches(el: HTMLElement, query: string): Range[] {
  if (!query) return [];
  let s = "";
  const pieces: Piece[] = [];
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === Node.TEXT_NODE) {
        const t = (c as Text).data;
        if (t) pieces.push({ start: s.length, end: s.length + t.length, node: c, text: true });
        s += t;
      } else if (c instanceof Element) {
        if (c.classList.contains("tr-mag")) continue;
        if (c.classList.contains("katex") || c.classList.contains("katex-error")) {
          pieces.push({ start: s.length, end: s.length + 1, node: c, text: false });
          s += FORMULA;
        } else walk(c);
      }
    }
  };
  walk(el);
  const out: Range[] = [];
  for (const span of findIn(fold(s), query)) {
    const r = rangeOf(pieces, span);
    if (r) out.push(r);
  }
  return out;
}

function rangeOf(pieces: Piece[], { start, end }: Span): Range | null {
  const a = pieces.find((p) => p.end > start);
  let b: Piece | undefined;
  for (let i = pieces.length - 1; i >= 0 && !b; i--) if (pieces[i]!.start < end) b = pieces[i];
  if (!a || !b) return null;
  const r = document.createRange();
  if (a.text) r.setStart(a.node, start - a.start);
  else r.setStartBefore(a.node);
  if (b.text) r.setEnd(b.node, Math.min(end, b.end) - b.start);
  else r.setEndAfter(b.node);
  return r;
}
