// Split-view scroll synchronization (#164): keeps the original and translation
// panes locked on the same frame during wheel/trackpad scrolling, and syncs
// non-wheel scrolling (scrollbar, keyboard, find, jump) synchronously without
// extra rAF/await hops when both panes are ready at the same scale.
import type { ViewState } from "./pdfview";

/** Pixel height of one line for DOM_DELTA_LINE wheel events (matches zoom.ts). */
const WHEEL_LINE_PX = 20;
/** Fraction of the viewport scrolled for one DOM_DELTA_PAGE wheel step. */
const WHEEL_PAGE_RATIO = 0.875;
const WHEEL_FALLBACK_PAGE_PX = 400;

/** Cached layout box of one PDF page inside its scrolling container. */
export interface PageMetric {
  page: number;
  div: HTMLElement;
  top: number;
  height: number;
  left: number;
  width: number;
}

/** Cached vertical/horizontal layout geometry of a PdfView's pages. */
export interface ScrollLayout {
  readonly pages: readonly PageMetric[];
  page(n: number): PageMetric | undefined;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly maxScrollTop: number;
  readonly maxScrollLeft: number;
}

/** Minimal surface of a PdfView needed by SplitScrollSync (keeps unit tests DOM-free). */
export interface SyncableView {
  readonly el: {
    scrollTop: number;
    scrollLeft: number;
    clientWidth: number;
    clientHeight: number;
  };
  readonly document: unknown;
  readonly isReady: boolean;
  readonly scale: number;
  readonly fitsWidth: boolean;
  readonly viewState: ViewState;
  scrollLayout(): ScrollLayout | null;
  setViewState(s: ViewState, live?: boolean): Promise<void>;
}

/** wheelScrollDelta converts a WheelEvent's deltas into CSS pixels according
 * to deltaMode (0 = pixel, 1 = line, 2 = page). */
export function wheelScrollDelta(
  e: { deltaX: number; deltaY: number; deltaMode: number },
  viewportWidth: number,
  viewportHeight: number,
): { dx: number; dy: number } {
  if (e.deltaMode === 1) {
    return { dx: e.deltaX * WHEEL_LINE_PX, dy: e.deltaY * WHEEL_LINE_PX };
  }
  if (e.deltaMode === 2) {
    const px = viewportWidth > 0 ? viewportWidth * WHEEL_PAGE_RATIO : WHEEL_FALLBACK_PAGE_PX;
    const py = viewportHeight > 0 ? viewportHeight * WHEEL_PAGE_RATIO : WHEEL_FALLBACK_PAGE_PX;
    return { dx: e.deltaX * px, dy: e.deltaY * py };
  }
  return { dx: e.deltaX, dy: e.deltaY };
}

/** findPageMetric returns the first page whose bottom (top + height) is
 * strictly greater than y, matching linear scan in O(log N) time. */
export function findPageMetric(pages: readonly PageMetric[], y: number): PageMetric | null {
  let lo = 0;
  let hi = pages.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const p = pages[mid]!;
    if (p.top + p.height > y) hi = mid;
    else lo = mid + 1;
  }
  return lo < pages.length ? pages[lo]! : null;
}

function clamp(v: number, max: number): number {
  return Math.max(0, Math.min(v, Math.max(0, max)));
}

/** sameScrollScale reports whether `to` already matches `from`'s zoom mode
 * so scrolling can sync positions directly without rescaling `to`. */
export function sameScrollScale(
  from: { scale: number; fitsWidth: boolean },
  to: { scale: number; fitsWidth: boolean },
): boolean {
  if (from.fitsWidth) return to.fitsWidth;
  return !to.fitsWidth && Math.abs(to.scale - from.scale) <= to.scale * 1e-3;
}

/** mapScrollPosition maps (fromTop, fromLeft) in `fromLayout` to the matching
 * scroll coordinates in `toLayout` using page-relative fractions. Top padding,
 * inter-page gaps, and bottom padding preserve their pixel offsets so scrolling
 * across page boundaries stays continuous without jumps. */
export function mapScrollPosition(
  fromLayout: ScrollLayout,
  fromTop: number,
  fromLeft: number,
  toLayout: ScrollLayout,
): { top: number; left: number } | null {
  if (fromLayout.pages.length === 0 || toLayout.pages.length === 0) return null;
  const p = findPageMetric(fromLayout.pages, fromTop);
  let targetPage: PageMetric;
  let otherPage: PageMetric | undefined;
  let top: number;
  if (p) {
    targetPage = p;
    otherPage = toLayout.page(p.page);
    if (!otherPage) return null;
    if (fromTop < p.top) {
      // In top padding before page 1 or the fixed gap above page p.
      top = otherPage.top + (fromTop - p.top);
    } else {
      const frac = p.height > 0 ? (fromTop - p.top) / p.height : 0;
      top = otherPage.top + frac * otherPage.height;
    }
  } else {
    // Past the bottom of the last page (bottom padding).
    targetPage = fromLayout.pages[fromLayout.pages.length - 1]!;
    otherPage = toLayout.page(targetPage.page) ?? toLayout.pages[toLayout.pages.length - 1]!;
    top = otherPage.top + otherPage.height + (fromTop - (targetPage.top + targetPage.height));
  }
  const xFrac = targetPage.width > 0 ? (fromLeft + fromLayout.clientWidth / 2 - targetPage.left) / targetPage.width : 0.5;
  const left = otherPage.left + xFrac * otherPage.width - toLayout.clientWidth / 2;
  return {
    top: clamp(top, toLayout.maxScrollTop),
    left: clamp(left, toLayout.maxScrollLeft),
  };
}

/** SplitScrollSync coordinates scrolling between two PdfViews in split mode.
 *
 * - Wheel / trackpad scrolling (including macOS momentum events): `handleWheel`
 *   updates both the driven view and the follower view synchronously in the
 *   same event handler and returns true so the caller calls `preventDefault()`,
 *   guaranteeing both panes paint the new position in the same frame.
 * - Non-wheel scrolling (scrollbar drag, keyboard, find, jump): `follow`
 *   updates the follower synchronously when both views are ready and at the
 *   same zoom mode, falling back to `setViewState` only when loading or zooming.
 * - Loop prevention: only `driver` drives its partner; a `syncing` guard blocks
 *   synchronous re-entrant scroll events, and `lastWheel` skips the redundant
 *   scroll event that follows a wheel update. */
export class SplitScrollSync<T extends SyncableView = SyncableView> {
  private active = false;
  private currentDriver: T | null = null;
  private syncing = false;
  private lastWheel: { view: T; top: number; left: number } | null = null;
  private wheelAck: { view: T; top: number; left: number } | null = null;

  constructor(
    private readonly left: T,
    private readonly right: T,
  ) {}

  get driver(): T | null {
    return this.currentDriver;
  }

  private other(view: T): T {
    return view === this.left ? this.right : this.left;
  }

  /** Enables or disables split synchronization. */
  setActive(on: boolean) {
    if (this.active === on) return;
    this.active = on;
    if (!on) this.clearTransient();
  }

  /** Marks which pane the user is currently driving. */
  setDriver(view: T | null) {
    if (this.currentDriver !== view) {
      this.currentDriver = view;
      this.clearTransient();
    }
  }

  /** Clears driver and transient wheel state (e.g. on programmatic jump or reset). */
  reset() {
    this.currentDriver = null;
    this.clearTransient();
  }

  private clearTransient() {
    this.lastWheel = null;
    this.wheelAck = null;
  }

  /** Handles a non-zoom wheel event on `view` in split mode. Returns true when
   * both views were updated synchronously (caller should preventDefault). */
  handleWheel(view: T, dx: number, dy: number): boolean {
    if (!this.active) return false;
    if (dx === 0 && dy === 0) return false;
    const other = this.other(view);
    if (!view.document || !other.document || !view.isReady || !other.isReady) return false;
    const fromLayout = view.scrollLayout();
    const toLayout = other.scrollLayout();
    if (!fromLayout || !toLayout) return false;

    this.currentDriver = view;
    const c = view.el;
    const oc = other.el;

    // Read all scroll positions BEFORE any writes to avoid read-after-write
    // layout/scroll flushes inside WebKit.
    const beforeTop = c.scrollTop;
    const beforeLeft = c.scrollLeft;
    const canMapSync = sameScrollScale(view, other);
    const otherBeforeTop = canMapSync ? oc.scrollTop : 0;
    const otherBeforeLeft = canMapSync ? oc.scrollLeft : 0;

    // Carry subpixel precision from the previous wheel step when scrollTop was
    // truncated by the browser (e.g. 1x DPR), without reading back after write.
    const baseTop =
      this.lastWheel && this.lastWheel.view === view && Math.abs(beforeTop - this.lastWheel.top) <= 1
        ? this.lastWheel.top
        : beforeTop;
    const baseLeft =
      this.lastWheel && this.lastWheel.view === view && Math.abs(beforeLeft - this.lastWheel.left) <= 1
        ? this.lastWheel.left
        : beforeLeft;

    const wantTop = clamp(baseTop + dy, fromLayout.maxScrollTop);
    const wantLeft = clamp(baseLeft + dx, fromLayout.maxScrollLeft);
    const target = canMapSync ? mapScrollPosition(fromLayout, wantTop, wantLeft, toLayout) : null;

    this.syncing = true;
    try {
      if (Math.abs(beforeTop - wantTop) >= 0.01) c.scrollTop = wantTop;
      if (Math.abs(beforeLeft - wantLeft) >= 0.01) c.scrollLeft = wantLeft;

      if (canMapSync) {
        if (target) {
          if (Math.abs(otherBeforeTop - target.top) >= 0.5) oc.scrollTop = target.top;
          if (Math.abs(otherBeforeLeft - target.left) >= 0.5) oc.scrollLeft = target.left;
        }
      } else {
        void other.setViewState(view.viewState);
      }
      this.lastWheel = { view, top: wantTop, left: wantLeft };
      this.wheelAck = this.lastWheel;
    } finally {
      this.syncing = false;
    }
    return true;
  }

  /** Syncs the partner pane when `view` scrolls via a non-wheel path
   * (scrollbar, keyboard, find, jump). Synchronous when ready and same scale. */
  follow(view: T) {
    if (!this.active || this.currentDriver !== view || this.syncing) return;
    const curTop = view.el.scrollTop;
    const curLeft = view.el.scrollLeft;
    if (
      this.wheelAck &&
      this.wheelAck.view === view &&
      Math.abs(curTop - this.wheelAck.top) <= 1 &&
      Math.abs(curLeft - this.wheelAck.left) <= 1
    ) {
      this.wheelAck = null;
      return;
    }
    this.clearTransient();

    const other = this.other(view);
    if (view.document && other.document && view.isReady && other.isReady && sameScrollScale(view, other)) {
      const fromLayout = view.scrollLayout();
      const toLayout = other.scrollLayout();
      if (fromLayout && toLayout) {
        const target = mapScrollPosition(fromLayout, curTop, curLeft, toLayout);
        if (target) {
          const oc = other.el;
          // Read both axes before writing to avoid read-after-write flush.
          const otherTop = oc.scrollTop;
          const otherLeft = oc.scrollLeft;
          this.syncing = true;
          try {
            if (Math.abs(otherTop - target.top) >= 0.5) oc.scrollTop = target.top;
            if (Math.abs(otherLeft - target.left) >= 0.5) oc.scrollLeft = target.left;
          } finally {
            this.syncing = false;
          }
          return;
        }
      }
    }
    void other.setViewState(view.viewState);
  }

  /** Syncs scale and position to the partner pane after a pinch / ⌘-wheel zoom. */
  followZoom(view: T) {
    this.currentDriver = view;
    this.clearTransient();
    if (!this.active) return;
    void this.other(view).setViewState(view.viewState);
  }
}
