// Per-reader highlight and annotation manager: renders original-side overlays
// without blocking text selection or links, renders translation-side highlights
// via CSS Custom Highlight API (preserving find.ts, selection, copy, and
// .tr-block font fitting), displays split-view cross-side indicators, handles
// hover tooltips and click-to-edit popovers, and isolates global CSS.highlights
// state across tabs (suspend / resume / dispose).

import {
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  boundingPageBox,
  clientRectsToPageRects,
  hitTestPageRects,
  normalizeColor,
  normalizeKind,
  relocateAnnotationSpan,
  type AnnotationColor,
  type AnnotationKind,
  type PageRect4,
} from "./annotationslogic";
import { FORMULA } from "./findtext";
import { openLayer } from "./keys";
import { AnnotationsService, type Annotation, type AnnotationSpan } from "./mygo";
import type { Overlay, TranslationDoc } from "./overlay";
import { pageUnits } from "./pairing";
import { formatShortcut } from "./platform";
import type { PdfView, SelectionInfo } from "./pdfview";
import { popoverPlace } from "./selpopover";
import { errorMessage, h, icon, iconButton, isIME, run, toast } from "./ui";

export interface SelectionAnchor {
  side: "original" | "translation";
  page: number;
  text: string;
  rects?: PageRect4[];
  segment?: string;
  range?: [number, number];
  spans?: AnnotationSpan[];
  language?: string;
  rect: DOMRect;
}

export interface AnnotationHost {
  left: PdfView;
  right: PdfView;
  ovLeft: Overlay;
  ovRight: Overlay;
  readerEl: HTMLElement;
  isSplit: () => boolean;
  hasTranslation: () => boolean;
  showsOriginal: (view: PdfView) => boolean;
  onShowSide: (side: "original" | "translation") => Promise<void>;
  onChanged: (paperId: string, list: Annotation[], event?: { kind: "create" | "update" | "delete"; item: Annotation; prev?: Annotation }, staleIds?: ReadonlySet<string>) => void;
}

interface TextPiece {
  start: number;
  end: number;
  node: Node;
  text: boolean;
}

/** collectBlockPieces walks a .tr-block element identically to find.ts
 * blockMatches (skipping .tr-mag and annotation UI) so character offsets align. */
export function collectBlockPieces(el: HTMLElement): { text: string; pieces: TextPiece[] } {
  let text = "";
  const pieces: TextPiece[] = [];
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === Node.TEXT_NODE) {
        const t = (c as Text).data;
        if (t) pieces.push({ start: text.length, end: text.length + t.length, node: c, text: true });
        text += t;
      } else if (c instanceof Element) {
        if (c.classList.contains("tr-mag") || c.classList.contains("ann-skip")) continue;
        if (c.classList.contains("katex") || c.classList.contains("katex-error")) {
          pieces.push({ start: text.length, end: text.length + 1, node: c, text: false });
          text += FORMULA;
        } else {
          walk(c);
        }
      }
    }
  };
  walk(el);
  return { text, pieces };
}

function offsetFromBoundary(pieces: readonly TextPiece[], container: Node, offset: number, isEnd: boolean): number {
  for (const p of pieces) {
    if (p.text && p.node === container) {
      return p.start + Math.max(0, Math.min(offset, p.end - p.start));
    }
    if (!p.text && p.node.contains(container)) {
      return isEnd ? p.end : p.start;
    }
  }
  const probe = document.createRange();
  for (const p of pieces) {
    probe.selectNodeContents(p.node);
    const cmpStart = probe.comparePoint(container, offset);
    if (cmpStart <= 0) return p.start;
  }
  return pieces.length ? pieces[pieces.length - 1]!.end : 0;
}

export function blockOffsetsToRange(el: HTMLElement, start: number, end: number): Range | null {
  if (!(end > start)) return null;
  const { pieces } = collectBlockPieces(el);
  const a = pieces.find((p) => p.end > start);
  let b: TextPiece | undefined;
  for (let i = pieces.length - 1; i >= 0 && !b; i--) {
    if (pieces[i]!.start < end) b = pieces[i];
  }
  if (!a || !b) return null;
  const r = document.createRange();
  if (a.text) r.setStart(a.node, Math.max(0, start - a.start));
  else r.setStartBefore(a.node);
  if (b.text) r.setEnd(b.node, Math.max(0, Math.min(end, b.end) - b.start));
  else r.setEndAfter(b.node);
  return r;
}

const cssHighlights: { set(name: string, h: Highlight): void } | undefined =
  typeof CSS !== "undefined" && typeof Highlight !== "undefined"
    ? (CSS as unknown as { highlights?: { set(name: string, h: Highlight): void } }).highlights
    : undefined;

const highlightRegistry = new Map<string, Highlight>();

function getGlobalHighlight(name: string, priority = 1): Highlight | null {
  if (!cssHighlights) return null;
  let hl = highlightRegistry.get(name);
  if (!hl) {
    hl = new Highlight();
    hl.priority = priority;
    highlightRegistry.set(name, hl);
    cssHighlights.set(name, hl);
  }
  return hl;
}

function highlightNameFor(kind: AnnotationKind, color: AnnotationColor): string {
  return kind === "underline" ? `ann-ul-${color}` : `ann-hl-${color}`;
}

export interface ResolvedAnnotation {
  item: Annotation;
  stale: boolean;
}

export class AnnotationController {
  private paperId: string | null = null;
  private doc: TranslationDoc | null = null;
  private items: Annotation[] = [];
  private loadSeq = 0;
  private suspended = false;
  private jumpSeq = 0;
  private updates = new Map<string, Promise<true | undefined>>();
  private staleIds = new Set<string>();

  /** CSS.highlights ranges owned by this tab, keyed by highlight name -> ranges. */
  private ownRanges = new Map<string, Range[]>();
  /** Per annotation ID -> live DOM Ranges on currently attached .tr-blocks. */
  private liveTrRanges = new Map<string, Range[]>();

  /** Original-side layers per view + page. */
  private origLayers = new Map<PdfView, Map<number, HTMLElement>>();
  private origBadgeLayers = new Map<PdfView, Map<number, HTMLElement>>();
  private trBadgeLayers = new Map<PdfView, Map<number, HTMLElement>>();
  private peerLayers = new Map<PdfView, Map<number, HTMLElement>>();

  /** Active flash highlight (after jumping from notes/list). */
  private flashId: string | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;

  /** Edit popover and hover tooltip. */
  private editEl: HTMLElement;
  private editLayer: (() => void) | null = null;
  private tooltipEl: HTMLElement;
  private tooltipId: string | null = null;
  private offListeners: (() => void)[] = [];

  constructor(private host: AnnotationHost) {
    this.editEl = h("div.ann-popover", { hidden: true });
    this.tooltipEl = h("div.ann-tooltip", { hidden: true, role: "tooltip" });
    host.readerEl.append(this.editEl, this.tooltipEl);

    const onBlocks = (ov: Overlay) => (ids: number[]) => {
      this.refreshTranslationBlocks(ov, ids);
    };
    const onOutsideDown = (e: MouseEvent) => {
      if (!this.editEl.hidden && !this.editEl.contains(e.target as Node)) {
        this.closeEditor();
      }
    };
    document.addEventListener("mousedown", onOutsideDown, true);
    this.offListeners.push(
      host.ovLeft.addBlocksListener(onBlocks(host.ovLeft)),
      host.ovRight.addBlocksListener(onBlocks(host.ovRight)),
      () => document.removeEventListener("mousedown", onOutsideDown, true),
    );
  }

  get annotations(): readonly Annotation[] {
    return this.items;
  }

  isStale(id: string): boolean {
    return this.staleIds.has(id);
  }

  setDoc(doc: TranslationDoc | null) {
    this.doc = doc;
    this.refreshAll();
  }

  async setPaper(paperId: string | null) {
    if (this.paperId === paperId) return;
    this.jumpSeq++;
    this.paperId = paperId;
    this.loadSeq++;
    this.items = [];
    this.staleIds.clear();
    this.closeEditor();
    this.hideTooltip();
    this.clearFlash();
    this.clearAllDOM();
    if (!paperId) return;
    await this.reload();
  }

  async reload() {
    const id = this.paperId;
    if (!id) return;
    const seq = ++this.loadSeq;
    const list = await AnnotationsService.list(id).catch(() => null);
    if (seq !== this.loadSeq || this.paperId !== id || !list) return;
    this.items = list;
    this.refreshAll();
    this.host.onChanged(id, this.items, undefined, this.staleIds);
  }

  suspend() {
    if (this.suspended) return;
    this.jumpSeq++;
    this.suspended = true;
    this.closeEditor();
    this.hideTooltip();
    for (const [name, ranges] of this.ownRanges) {
      const hl = getGlobalHighlight(name, name === "ann-flash" ? 12 : 1);
      if (!hl) continue;
      for (const r of ranges) hl.delete(r);
    }
  }

  resume() {
    if (!this.suspended) return;
    this.suspended = false;
    for (const [name, ranges] of this.ownRanges) {
      const hl = getGlobalHighlight(name, name === "ann-flash" ? 12 : 1);
      if (!hl) continue;
      for (const r of ranges) hl.add(r);
    }
  }

  dispose() {
    this.jumpSeq++;
    this.paperId = null;
    this.clearFlash();
    this.closeEditor();
    this.hideTooltip();
    this.clearAllDOM();
    for (const off of this.offListeners) off();
    this.offListeners = [];
    this.editEl.remove();
    this.tooltipEl.remove();
  }

  /** captureSelection inspects the current window selection on view and converts
   * it to a persistent SelectionAnchor (page rects or translation segment+range). */
  captureSelection(view: PdfView, info: SelectionInfo): SelectionAnchor | null {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const domRange = sel.getRangeAt(0);

    if (!info.translated) {
      const pageEl = view.pageDiv(info.page);
      const size = view.pageSize(info.page) ?? this.doc?.pages[info.page - 1];
      if (!pageEl || !size) return null;
      const pageBox = pageEl.getBoundingClientRect();
      const rects = clientRectsToPageRects([...domRange.getClientRects()], pageBox, size);
      if (!rects.length) return null;
      let segment: string | undefined;
      if (this.doc) {
        const first = rects[0]!;
        const cx = (first[0] + first[2]) / 2;
        const cy = (first[1] + first[3]) / 2;
        for (const b of this.doc.byPage.get(info.page) ?? []) {
          if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
            segment = String(b.id);
            break;
          }
        }
      }
      return {
        side: "original",
        page: info.page,
        text: info.text,
        rects,
        segment,
        rect: info.rect,
      };
    }

    // Translation side: collect character ranges per touched .tr-block.
    const blockEls = [...view.el.querySelectorAll<HTMLElement>(".tr-block[data-id]")].filter((el) =>
      domRange.intersectsNode(el),
    );
    const spans: AnnotationSpan[] = [];
    for (const el of blockEls) {
      const idStr = el.dataset.id;
      if (!idStr) continue;
      const { text, pieces } = collectBlockPieces(el);
      if (!pieces.length || !text.length) continue;
      const bRange = document.createRange();
      bRange.selectNodeContents(el);
      const start =
        domRange.compareBoundaryPoints(Range.START_TO_START, bRange) <= 0
          ? 0
          : offsetFromBoundary(pieces, domRange.startContainer, domRange.startOffset, false);
      const end =
        domRange.compareBoundaryPoints(Range.END_TO_END, bRange) >= 0
          ? text.length
          : offsetFromBoundary(pieces, domRange.endContainer, domRange.endOffset, true);
      if (end > start) {
        spans.push({ segment: idStr, range: [start, end], text: text.slice(start, end) });
      }
    }
    if (!spans.length) return null;
    const first = spans[0]!;
    const blockObj = this.doc?.blocks[Number(first.segment)];
    return {
      side: "translation",
      page: blockObj?.page ?? info.page,
      text: info.text,
      segment: first.segment,
      range: [first.range[0]!, first.range[1]!],
      spans: spans.length > 1 ? spans : undefined,
      language: this.doc?.language,
      rect: info.rect,
    };
  }

  /** createFromAnchor saves a new highlight/underline/note and optionally opens
   * the comment editor right away. */
  async createFromAnchor(
    anchor: SelectionAnchor,
    opts: { kind: AnnotationKind; color: AnnotationColor; comment?: string },
  ): Promise<Annotation | null> {
    const id = this.paperId;
    if (!id) return null;
    const draft: Annotation = {
      id: "",
      kind: opts.kind,
      color: opts.color,
      side: anchor.side,
      page: anchor.page,
      rects: anchor.rects,
      segment: anchor.segment,
      range: anchor.range,
      spans: anchor.spans,
      language: anchor.language,
      text: anchor.text,
      comment: (opts.comment ?? "").trim(),
      createdAt: "0001-01-01T00:00:00Z",
      modifiedAt: "0001-01-01T00:00:00Z",
      deleted: false,
    };
    const saved = await run(() => AnnotationsService.save(id, draft));
    if (!saved || this.paperId !== id) return null;
    this.upsertLocal(saved);
    this.refreshAll();
    this.host.onChanged(id, this.items, { kind: "create", item: saved }, this.staleIds);
    return saved;
  }

  /** openCommentComposer creates a highlight or opens a floating comment input
   * for anchor, saving on ⌘↩ / 保存 (and discarding if cancelled empty). */
  openCommentComposer(anchor: SelectionAnchor, defaultColor: AnnotationColor, defaultKind: AnnotationKind = "note") {
    let color = defaultColor;
    let kind: AnnotationKind = defaultKind;
    const saveKey = formatShortcut({ mod: true, key: "Enter" });
    const ta = h("textarea.ann-comment-input", {
      rows: 3,
      placeholder: `写下批注内容（支持 Markdown，${saveKey} 保存）…`,
    });
    const swatches = h("div.ann-swatches");
    const renderSwatches = () => {
      swatches.replaceChildren(
        ...ANNOTATION_COLORS.map((c) =>
          h("button.ann-swatch", {
            type: "button",
            class: c === color ? "active" : "",
            title: ANNOTATION_COLOR_META[c].label,
            style: `--sw: ${ANNOTATION_COLOR_META[c].swatch}`,
            onclick: () => {
              color = c;
              renderSwatches();
            },
          }),
        ),
      );
    };
    renderSwatches();

    const save = async () => {
      const comment = ta.value.trim();
      this.closeEditor();
      await this.createFromAnchor(anchor, {
        kind: comment ? kind : kind === "note" ? "highlight" : kind,
        color,
        comment,
      });
    };

    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isIME(e)) {
        e.preventDefault();
        void save();
      }
    });

    this.showPopoverBox(
      anchor.rect,
      h(
        "div.ann-pop-inner",
        h("div.ann-pop-head", swatches, h("span.muted.small", "添加批注")),
        ta,
        h(
          "div.ann-pop-actions",
          h("button", { type: "button", onclick: () => this.closeEditor() }, "取消"),
          h("button.primary", { type: "button", onclick: () => void save() }, `保存 (${saveKey})`),
        ),
      ),
    );
    ta.focus();
  }

  /** attachPage renders annotations onto a newly drawn/attached pdf.js page div. */
  attachPage(view: PdfView, page: number, div: HTMLElement) {
    this.renderOriginalPage(view, page, div);
    this.renderPeerPage(view, page, div);
  }

  /** refreshAll re-renders all attached original pages, translation blocks,
   * and split-mode peer indicators. */
  refreshAll() {
    this.staleIds.clear();
    for (const view of [this.host.left, this.host.right]) {
      for (const { page, div } of view.pageDivs()) {
        this.renderOriginalPage(view, page, div);
        this.renderPeerPage(view, page, div);
      }
    }
    this.rebuildTranslationHighlights();
  }

  /** handleClick checks if a plain click (with collapsed selection) hit an
   * annotation on view, and opens its edit popover if so. Returns true if handled. */
  handleClick(view: PdfView, e: MouseEvent): boolean {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return false;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return false;
    const target = e.target as Element | null;
    if (!target) return false;
    if (target.closest("a, .linkAnnotation, .tr-link, .tr-mag, .ann-popover")) return false;

    const badge = target.closest<HTMLElement>(".ann-badge[data-ann-id]");
    if (badge) {
      const ann = this.items.find((a) => a.id === badge.dataset.annId);
      if (ann) {
        this.openAnnotationEditor(ann, badge.getBoundingClientRect());
        return true;
      }
    }

    const peer = target.closest<HTMLElement>(".ann-peer[data-ann-id]");
    if (peer) {
      const ann = this.items.find((a) => a.id === peer.dataset.annId);
      if (ann) {
        void this.jumpAndFlash(ann.id, ann.page);
        return true;
      }
    }

    const hit = this.hitTestView(view, e.clientX, e.clientY);
    if (!hit) return false;
    this.openAnnotationEditor(hit.ann, hit.rect);
    return true;
  }

  /** handleHover displays a comment tooltip when hovering an annotation with a
   * comment or an .ann-badge. */
  handleHover(view: PdfView, e: MouseEvent) {
    if (!this.editEl.hidden || (e.buttons & 1) !== 0) {
      this.hideTooltip();
      return;
    }
    const target = e.target as Element | null;
    if (!target || target.closest("a, .linkAnnotation, .tr-link, .tr-mag")) {
      this.hideTooltip();
      return;
    }
    const badge = target.closest<HTMLElement>(".ann-badge[data-ann-id]");
    if (badge) {
      const ann = this.items.find((a) => a.id === badge.dataset.annId);
      if (ann && (ann.comment || this.staleIds.has(ann.id))) {
        this.showTooltip(ann, badge.getBoundingClientRect());
        return;
      }
    }
    const hit = this.hitTestView(view, e.clientX, e.clientY);
    if (hit && (hit.ann.comment || this.staleIds.has(hit.ann.id))) {
      this.showTooltip(hit.ann, hit.rect);
    } else {
      this.hideTooltip();
    }
  }

  /** jumpAndFlash scrolls to an annotation (switching side/mode if needed) and
   * flashes its highlight for ~1.6s. */
  async jumpAndFlash(annotationId: string, fallbackPage?: number) {
    if (this.suspended || !this.paperId) return;
    const seq = ++this.jumpSeq;
    let ann = this.items.find((a) => a.id === annotationId);
    if (!ann && this.paperId) {
      await this.reload();
      if (seq !== this.jumpSeq) return;
      ann = this.items.find((a) => a.id === annotationId);
    }
    if (!ann) {
      if (fallbackPage && fallbackPage > 0) this.host.left.page = fallbackPage;
      toast("该批注已被删除", "info", 2200);
      return;
    }

    if (ann.side === "translation" && this.host.hasTranslation()) {
      await this.host.onShowSide("translation");
    } else if (ann.side === "original") {
      await this.host.onShowSide("original");
    }

    if (seq !== this.jumpSeq) return;
    const view = ann.side === "translation" && this.host.isSplit() ? this.host.right : this.host.left;
    await view.ready;
    if (seq !== this.jumpSeq) return;

    if (ann.side === "original" && ann.rects?.length) {
      const box = boundingPageBox(ann.rects as PageRect4[]);
      if (box) {
        view.revealBox(ann.page, box);
      } else {
        view.page = ann.page;
      }
    } else if (ann.side === "translation" && ann.segment) {
      const idNum = Number(ann.segment);
      const ranges = this.liveTrRanges.get(ann.id);
      const rRect = ranges?.[0]?.getBoundingClientRect();
      if (rRect && rRect.height > 0) {
        view.revealRect(rRect);
      } else if (this.doc?.blocks[idNum]) {
        view.revealBox(this.doc.blocks[idNum]!.page, this.doc.blocks[idNum]!);
      } else {
        view.page = ann.page;
      }
    } else {
      view.page = ann.page;
    }

    this.triggerFlash(ann.id);
  }

  private triggerFlash(annId: string) {
    this.clearFlash();
    this.flashId = annId;
    this.refreshAll();
    this.flashTimer = setTimeout(() => {
      this.clearFlash();
      this.refreshAll();
    }, 1600);
  }

  private clearFlash() {
    clearTimeout(this.flashTimer);
    this.flashTimer = undefined;
    this.flashId = null;
    this.clearHighlightGroup("ann-flash");
  }

  // --------------------------------------------------- original rendering

  private renderOriginalPage(view: PdfView, page: number, div: HTMLElement) {
    const anns = this.host.showsOriginal(view) ? this.items.filter((a) => !a.deleted && a.side === "original" && a.page === page && a.rects?.length) : [];
    const layerMap = this.ensureLayerMap(this.origLayers, view);
    const badgeMap = this.ensureLayerMap(this.origBadgeLayers, view);

    if (!anns.length) {
      layerMap.get(page)?.remove();
      layerMap.delete(page);
      badgeMap.get(page)?.remove();
      badgeMap.delete(page);
      return;
    }

    let layer = layerMap.get(page);
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "ann-layer";
      layerMap.set(page, layer);
    }
    if (layer.parentElement !== div) div.appendChild(layer);

    let badgeLayer = badgeMap.get(page);
    if (!badgeLayer) {
      badgeLayer = document.createElement("div");
      badgeLayer.className = "ann-badges-layer";
      badgeMap.set(page, badgeLayer);
    }
    if (badgeLayer.parentElement !== div) div.appendChild(badgeLayer);

    const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
    const rectsFrag = document.createDocumentFragment();
    const badgesFrag = document.createDocumentFragment();

    for (const ann of anns) {
      const color = normalizeColor(ann.color);
      const kind = normalizeKind(ann.kind);
      const flashing = ann.id === this.flashId;
      for (const r of ann.rects as PageRect4[]) {
        const el = document.createElement("div");
        el.className = `ann-rect ann-${kind === "underline" ? "underline" : "highlight"} ann-c-${color}${flashing ? " ann-flash" : ""}`;
        el.dataset.annId = ann.id;
        Object.assign(el.style, {
          left: px(r[0]),
          top: px(r[1]),
          width: px(Math.max(1, r[2] - r[0])),
          height: px(Math.max(1, r[3] - r[1])),
        });
        rectsFrag.appendChild(el);
      }
      if (ann.comment?.trim()) {
        const last = ann.rects![ann.rects!.length - 1]!;
        const badge = h("button.ann-badge.ann-skip", {
          type: "button",
          class: `ann-c-${color}`,
          dataset: { annId: ann.id },
          title: ann.comment.trim(),
          "aria-label": "查看批注",
          style: { left: px(last[2]!), top: px(last[1]!) },
        }, icon("message", 11));
        badgesFrag.appendChild(badge);
      }
    }
    layer.replaceChildren(rectsFrag);
    badgeLayer.replaceChildren(badgesFrag);
  }

  // ------------------------------------------------ translation rendering

  private activeOverlayForTranslation(): Overlay | null {
    if (this.host.isSplit()) return this.host.ovRight;
    return this.host.ovLeft;
  }

  private refreshTranslationBlocks(ov: Overlay, ids: number[]) {
    if (ov !== this.activeOverlayForTranslation()) return;
    this.rebuildTranslationHighlights();
    // Re-render badges on touched pages.
    if (this.doc) {
      const pages = new Set<number>();
      for (const id of ids) {
        const b = this.doc.blocks[id];
        if (b) pages.add(b.page);
      }
      const view = this.host.isSplit() ? this.host.right : this.host.left;
      for (const p of pages) {
        const div = view.pageDiv(p);
        if (div) this.renderPeerPage(view, p, div);
      }
    }
  }

  private rebuildTranslationHighlights() {
    this.clearAllOwnHighlights();
    this.liveTrRanges.clear();
    const ov = this.activeOverlayForTranslation();
    const doc = this.doc;
    if (!ov || !doc) return;

    const trView = this.host.isSplit() ? this.host.right : this.host.left;
    const badgeLayerMap = this.ensureLayerMap(this.trBadgeLayers, trView);
    const pageBadges = new Map<number, HTMLElement[]>();

    for (const ann of this.items) {
      if (ann.deleted || ann.side !== "translation") continue;
      if (ann.language && ann.language !== doc.language) continue;
      const spans: AnnotationSpan[] = ann.spans?.length
        ? ann.spans
        : ann.segment && ann.range && ann.range.length === 2
          ? [{ segment: ann.segment, range: [ann.range[0]!, ann.range[1]!] }]
          : [];
      if (!spans.length) continue;

      const color = normalizeColor(ann.color);
      const kind = normalizeKind(ann.kind);
      const groupName = highlightNameFor(kind, color);
      const annRanges: Range[] = [];
      let allStale = true;

      for (const [index, sp] of spans.entries()) {
        const blockNum = Number(sp.segment);
        const el = ov.block(blockNum);
        const block = el?.isConnected ? el : null;
        const text = block ? collectBlockPieces(block).text : doc.items.get(blockNum);
        if (text === undefined) continue;
        const resolved = relocateAnnotationSpan(text, sp, ann.text, index, spans.length);
        if (resolved.stale) continue;
        allStale = false;
        if (!block) continue;
        const domRange = blockOffsetsToRange(block, ...resolved.range);
        if (domRange) {
          annRanges.push(domRange);
          this.addHighlightRange(groupName, domRange);
          if (ann.id === this.flashId) this.addHighlightRange("ann-flash", domRange);
        }
      }

      this.staleIds.delete(ann.id);
      if (allStale && (spans.some((sp) => doc.items.has(Number(sp.segment))) || spans.some((sp) => !doc.blocks[Number(sp.segment)]))) {
        this.staleIds.add(ann.id);
      }

      if (annRanges.length) {
        this.liveTrRanges.set(ann.id, annRanges);
        if (ann.comment?.trim()) {
          const lastRange = annRanges[annRanges.length - 1]!;
          const rects = lastRange.getClientRects();
          const lastRect = rects[rects.length - 1];
          const firstSeg = Number(spans[spans.length - 1]!.segment);
          const page = doc.blocks[firstSeg]?.page ?? ann.page;
          const pageDiv = trView.pageDiv(page);
          const size = trView.pageSize(page) ?? doc.pages[page - 1];
          if (lastRect && pageDiv && size) {
            const pageBox = pageDiv.getBoundingClientRect();
            const pt = pageUnits(pageBox, size, lastRect.right, lastRect.top);
            const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
            const badge = h("button.ann-badge.ann-skip", {
              type: "button",
              class: `ann-c-${color}`,
              dataset: { annId: ann.id },
              title: ann.comment.trim(),
              "aria-label": "查看批注",
              style: { left: px(pt.x), top: px(pt.y) },
            }, icon("message", 11));
            const arr = pageBadges.get(page) ?? [];
            arr.push(badge);
            pageBadges.set(page, arr);
          }
        }
      }
    }

    // Mount translation badges cleanly on trView pages (separate layer from original badges).
    for (const { page, div } of trView.pageDivs()) {
      const list = pageBadges.get(page);
      if (!list?.length) {
        badgeLayerMap.get(page)?.remove();
        badgeLayerMap.delete(page);
        continue;
      }
      let layer = badgeLayerMap.get(page);
      if (!layer) {
        layer = document.createElement("div");
        layer.className = "ann-badges-layer ann-tr-badges";
        badgeLayerMap.set(page, layer);
      }
      if (layer.parentElement !== div) div.appendChild(layer);
      layer.replaceChildren(...list);
    }
  }

  // ------------------------------------------------ split-mode peer cues

  private renderPeerPage(view: PdfView, page: number, div: HTMLElement) {
    const map = this.ensureLayerMap(this.peerLayers, view);
    if (!this.host.isSplit() || !this.doc) {
      map.get(page)?.remove();
      map.delete(page);
      return;
    }
    const targetSide = view === this.host.left ? "translation" : "original";
    const anns = this.items.filter((a) => !a.deleted && a.side === targetSide && a.page === page && a.segment);
    if (!anns.length) {
      map.get(page)?.remove();
      map.delete(page);
      return;
    }

    const px = (n: number) => `calc(var(--total-scale-factor) * ${n}px)`;
    const frag = document.createDocumentFragment();
    for (const ann of anns) {
      const b = this.doc.blocks[Number(ann.segment)];
      if (!b) continue;
      const color = normalizeColor(ann.color);
      const tip = targetSide === "translation" ? "对应译文段落有批注（点击查看）" : "对应原文段落有批注（点击查看）";
      const cue = h("button.ann-peer.ann-skip", {
        type: "button",
        class: `ann-c-${color}`,
        dataset: { annId: ann.id },
        title: ann.comment ? `${tip}\n${ann.comment}` : tip,
        "aria-label": tip,
        style: {
          left: px(Math.max(2, b.x - 6)),
          top: px(b.y),
          height: px(Math.max(8, b.h)),
        },
      });
      frag.appendChild(cue);
    }

    let layer = map.get(page);
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "ann-peer-layer";
      map.set(page, layer);
    }
    if (layer.parentElement !== div) div.appendChild(layer);
    layer.replaceChildren(frag);
  }

  // ------------------------------------------------------ CSS.highlights

  private addHighlightRange(name: string, r: Range) {
    const list = this.ownRanges.get(name) ?? [];
    list.push(r);
    this.ownRanges.set(name, list);
    if (!this.suspended) {
      getGlobalHighlight(name, name === "ann-flash" ? 12 : 1)?.add(r);
    }
  }

  private clearHighlightGroup(name: string) {
    const list = this.ownRanges.get(name);
    if (!list) return;
    const hl = getGlobalHighlight(name, name === "ann-flash" ? 12 : 1);
    if (hl) for (const r of list) hl.delete(r);
    this.ownRanges.delete(name);
  }

  private clearAllOwnHighlights() {
    for (const [name, list] of this.ownRanges) {
      const hl = getGlobalHighlight(name, name === "ann-flash" ? 12 : 1);
      if (hl) for (const r of list) hl.delete(r);
    }
    this.ownRanges.clear();
  }

  private clearAllDOM() {
    this.clearAllOwnHighlights();
    this.liveTrRanges.clear();
    for (const m of [this.origLayers, this.origBadgeLayers, this.trBadgeLayers, this.peerLayers]) {
      for (const pageMap of m.values()) {
        for (const el of pageMap.values()) el.remove();
        pageMap.clear();
      }
      m.clear();
    }
  }

  private ensureLayerMap(store: Map<PdfView, Map<number, HTMLElement>>, view: PdfView): Map<number, HTMLElement> {
    let m = store.get(view);
    if (!m) {
      m = new Map();
      store.set(view, m);
    }
    return m;
  }

  // ---------------------------------------------------- hit testing & UI

  private hitTestView(view: PdfView, clientX: number, clientY: number): { ann: Annotation; rect: DOMRect } | null {
    const el = document.elementFromPoint(clientX, clientY);
    if (!el || !view.el.contains(el)) return null;

    const trBlock = el.closest<HTMLElement>(".tr-block[data-id]");
    if (trBlock) {
      const seg = trBlock.dataset.id;
      for (let i = this.items.length - 1; i >= 0; i--) {
        const ann = this.items[i]!;
        if (ann.deleted || ann.side !== "translation") continue;
        const matchesSeg = ann.segment === seg || ann.spans?.some((s) => s.segment === seg);
        if (!matchesSeg) continue;
        for (const r of this.liveTrRanges.get(ann.id) ?? []) {
          for (const cr of r.getClientRects()) {
            if (clientX >= cr.left - 2 && clientX <= cr.right + 2 && clientY >= cr.top - 2 && clientY <= cr.bottom + 2) {
              return { ann, rect: cr };
            }
          }
        }
      }
      return null;
    }

    const pageEl = el.closest<HTMLElement>(".page[data-page-number]");
    const page = Number(pageEl?.dataset.pageNumber);
    if (!pageEl || !page || !this.host.showsOriginal(view)) return null;
    const size = view.pageSize(page) ?? this.doc?.pages[page - 1];
    if (!size) return null;
    const pageBox = pageEl.getBoundingClientRect();
    const pt = pageUnits(pageBox, size, clientX, clientY);
    for (let i = this.items.length - 1; i >= 0; i--) {
      const ann = this.items[i]!;
      if (ann.deleted || ann.side !== "original" || ann.page !== page || !ann.rects?.length) continue;
      if (hitTestPageRects(ann.rects as PageRect4[], pt.x, pt.y, 2)) {
        const b = boundingPageBox(ann.rects as PageRect4[])!;
        const scaleX = pageBox.width / size.w;
        const scaleY = pageBox.height / size.h;
        return {
          ann,
          rect: new DOMRect(pageBox.left + b.x * scaleX, pageBox.top + b.y * scaleY, b.w * scaleX, b.h * scaleY),
        };
      }
    }
    return null;
  }

  private async saveUpdate(paperId: string, annId: string, patch: Partial<Pick<Annotation, "kind" | "color" | "comment">>) {
    const key = JSON.stringify([paperId, annId]);
    const save = async (): Promise<true | undefined> => {
      const prev = this.items.find((item) => item.id === annId);
      if (!prev || this.paperId !== paperId) return;
      const saved = await run(() => AnnotationsService.save(paperId, { ...prev, ...patch }));
      if (!saved || this.paperId !== paperId) return;
      this.upsertLocal(saved);
      this.refreshAll();
      this.host.onChanged(paperId, this.items, { kind: "update", item: saved, prev }, this.staleIds);
      return true;
    };
    const pending = this.updates.get(key);
    const update = (pending ?? Promise.resolve()).then(save, save);
    this.updates.set(key, update);
    try {
      return await update;
    } finally {
      if (this.updates.get(key) === update) this.updates.delete(key);
    }
  }

  private openAnnotationEditor(ann: Annotation, anchorRect: DOMRect) {
    const id = this.paperId;
    if (!id) return;
    this.hideTooltip();

    let color = normalizeColor(ann.color);
    let kind = normalizeKind(ann.kind);
    const saveKey = formatShortcut({ mod: true, key: "Enter" });
    const ta = h("textarea.ann-comment-input", {
      rows: 3,
      placeholder: `添加批注内容（Markdown，${saveKey} 保存）…`,
    });
    ta.value = ann.comment ?? "";

    const saveUpdate = async (next: Partial<Pick<Annotation, "kind" | "color" | "comment">>, closeAfter = false) => {
      const patch = { comment: ta.value.trim(), ...next };
      const saved = await this.saveUpdate(id, ann.id, patch);
      if (saved && closeAfter && this.editEl.contains(ta)) this.closeEditor();
    };

    const deleteCurrent = async () => {
      await this.updates.get(JSON.stringify([id, ann.id]));
      const prev = this.items.find((item) => item.id === ann.id);
      if (!prev || this.paperId !== id) return;
      const ok = await run(() => AnnotationsService.delete(id, ann.id).then(() => true));
      if (!ok || this.paperId !== id) return;
      this.items = this.items.filter((x) => x.id !== ann.id);
      this.closeEditor();
      this.refreshAll();
      this.host.onChanged(id, this.items, { kind: "delete", item: prev, prev }, this.staleIds);
    };

    const swatches = h("div.ann-swatches");
    const kindBtn = h("button.ann-style-btn", {
      type: "button",
      title: "切换高亮 / 下划线",
      onclick: () => {
        kind = kind === "underline" ? "highlight" : "underline";
        renderControls();
        void saveUpdate({ kind });
      },
    });
    const renderControls = () => {
      swatches.replaceChildren(
        ...ANNOTATION_COLORS.map((c) =>
          h("button.ann-swatch", {
            type: "button",
            class: c === color ? "active" : "",
            title: ANNOTATION_COLOR_META[c].label,
            style: `--sw: ${ANNOTATION_COLOR_META[c].swatch}`,
            onclick: () => {
              color = c;
              renderControls();
              void saveUpdate({ color });
            },
          }),
        ),
      );
      kindBtn.textContent = kind === "underline" ? "下划线" : "高亮";
      kindBtn.classList.toggle("active", kind === "underline");
    };
    renderControls();

    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isIME(e)) {
        e.preventDefault();
        void saveUpdate({ comment: ta.value.trim() }, true);
      }
    });

    this.showPopoverBox(
      anchorRect,
      h(
        "div.ann-pop-inner",
        h(
          "div.ann-pop-head",
          swatches,
          kindBtn,
          iconButton("trash", "删除划线", () => void deleteCurrent(), "danger"),
        ),
        this.staleIds.has(ann.id) ? h("div.ann-stale-warn", "对应译文段落已变动，无法精确定位") : null,
        ta,
        h(
          "div.ann-pop-actions",
          h("button", { type: "button", onclick: () => this.closeEditor() }, "关闭"),
          h("button.primary", { type: "button", onclick: () => void saveUpdate({ comment: ta.value.trim() }, true) }, `保存 (${saveKey})`),
        ),
      ),
    );
    ta.focus();
  }

  private showPopoverBox(anchorRect: DOMRect, content: HTMLElement) {
    this.editEl.replaceChildren(content);
    this.editEl.hidden = false;
    this.editLayer ??= openLayer(this.editEl, () => this.closeEditor());
    const size = { w: this.editEl.offsetWidth || 280, h: this.editEl.offsetHeight || 160 };
    const { x, y } = popoverPlace(anchorRect, this.host.readerEl.getBoundingClientRect(), size);
    this.editEl.style.left = `${x}px`;
    this.editEl.style.top = `${y}px`;
  }

  closeEditor() {
    if (this.editEl.hidden) return;
    this.editEl.hidden = true;
    this.editEl.replaceChildren();
    this.editLayer?.();
    this.editLayer = null;
  }

  private showTooltip(ann: Annotation, anchorRect: DOMRect) {
    if (this.tooltipId === ann.id && !this.tooltipEl.hidden) return;
    this.tooltipId = ann.id;
    const text = ann.comment?.trim() || "";
    const stale = this.staleIds.has(ann.id);
    const parts: HTMLElement[] = [];
    if (stale) parts.push(h("div.ann-stale-warn", "对应段落已变动（失效）"));
    if (text) parts.push(h("div.ann-tooltip-body", text));
    this.tooltipEl.replaceChildren(...parts);
    this.tooltipEl.hidden = false;
    const size = { w: this.tooltipEl.offsetWidth || 200, h: this.tooltipEl.offsetHeight || 40 };
    const { x, y } = popoverPlace(anchorRect, this.host.readerEl.getBoundingClientRect(), size);
    this.tooltipEl.style.left = `${x}px`;
    this.tooltipEl.style.top = `${y}px`;
  }

  hideTooltip() {
    if (this.tooltipEl.hidden) return;
    this.tooltipEl.hidden = true;
    this.tooltipId = null;
  }

  private upsertLocal(saved: Annotation) {
    const idx = this.items.findIndex((x) => x.id === saved.id);
    if (idx >= 0) this.items[idx] = saved;
    else {
      this.items.push(saved);
      this.items.sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }
  }
}

export function formatAnnotationError(err: unknown): string {
  return errorMessage(err);
}
