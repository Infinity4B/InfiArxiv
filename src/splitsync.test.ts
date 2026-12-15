import { describe, expect, it, vi } from "vitest";
import type { ViewState } from "./pdfview";
import {
  SplitScrollSync,
  findPageMetric,
  mapScrollPosition,
  sameScrollScale,
  wheelScrollDelta,
  type PageMetric,
  type ScrollLayout,
  type SyncableView,
} from "./splitsync";

function makeLayout(opts: {
  pages?: number;
  pageW?: number;
  pageH?: number;
  gap?: number;
  topPad?: number;
  bottomPad?: number;
  clientWidth?: number;
  clientHeight?: number;
} = {}): ScrollLayout {
  const count = opts.pages ?? 5;
  const w = opts.pageW ?? 600;
  const h = opts.pageH ?? 800;
  const gap = opts.gap ?? 14;
  const topPad = opts.topPad ?? 12;
  const bottomPad = opts.bottomPad ?? 40;
  const clientWidth = opts.clientWidth ?? 700;
  const clientHeight = opts.clientHeight ?? 900;
  const left = Math.max(0, (clientWidth - w) / 2);
  const pages: PageMetric[] = [];
  const byPage = new Map<number, PageMetric>();
  for (let i = 0; i < count; i++) {
    const m: PageMetric = {
      page: i + 1,
      div: {} as HTMLElement,
      top: topPad + i * (h + gap),
      height: h,
      left,
      width: w,
    };
    pages.push(m);
    byPage.set(m.page, m);
  }
  const scrollHeight = topPad + count * h + Math.max(0, count - 1) * gap + bottomPad;
  const scrollWidth = Math.max(clientWidth, w);
  return {
    pages,
    page: (n) => byPage.get(n),
    clientWidth,
    clientHeight,
    maxScrollTop: Math.max(0, scrollHeight - clientHeight),
    maxScrollLeft: Math.max(0, scrollWidth - clientWidth),
  };
}

interface FakeSyncView extends SyncableView {
  el: {
    scrollTop: number;
    scrollLeft: number;
    clientWidth: number;
    clientHeight: number;
  };
  document: unknown;
  isReady: boolean;
  scale: number;
  fitsWidth: boolean;
  layout: ScrollLayout | null;
  scrollWrites: { top: number; left: number }[];
  setViewStateCalls: { state: ViewState; live?: boolean }[];
  onScrollWrite: (() => void) | null;
}

function makeFakeView(opts: {
  layout?: ScrollLayout | null;
  scale?: number;
  fitsWidth?: boolean;
  isReady?: boolean;
  truncateScroll?: boolean;
} = {}): FakeSyncView {
  const layout = opts.layout === undefined ? makeLayout() : opts.layout;
  let _scrollTop = 0;
  let _scrollLeft = 0;
  const scrollWrites: { top: number; left: number }[] = [];
  const setViewStateCalls: { state: ViewState; live?: boolean }[] = [];

  const view: FakeSyncView = {
    el: {
      get scrollTop() {
        return _scrollTop;
      },
      set scrollTop(v: number) {
        const clamped = Math.max(0, Math.min(v, view.layout?.maxScrollTop ?? v));
        _scrollTop = opts.truncateScroll ? Math.trunc(clamped) : clamped;
        scrollWrites.push({ top: _scrollTop, left: _scrollLeft });
        view.onScrollWrite?.();
      },
      get scrollLeft() {
        return _scrollLeft;
      },
      set scrollLeft(v: number) {
        const clamped = Math.max(0, Math.min(v, view.layout?.maxScrollLeft ?? v));
        _scrollLeft = opts.truncateScroll ? Math.trunc(clamped) : clamped;
        scrollWrites.push({ top: _scrollTop, left: _scrollLeft });
        view.onScrollWrite?.();
      },
      get clientWidth() {
        return view.layout?.clientWidth ?? 700;
      },
      get clientHeight() {
        return view.layout?.clientHeight ?? 900;
      },
    },
    document: { numPages: layout?.pages.length ?? 0 },
    isReady: opts.isReady ?? true,
    scale: opts.scale ?? 1,
    fitsWidth: opts.fitsWidth ?? true,
    layout,
    scrollWrites,
    setViewStateCalls,
    onScrollWrite: null,
    get viewState(): ViewState {
      const l = view.layout;
      const p = l ? findPageMetric(l.pages, _scrollTop) : null;
      return {
        scale: view.scale,
        fit: view.fitsWidth,
        page: p?.page ?? 1,
        top: p && p.height > 0 ? Math.max(0, (_scrollTop - p.top) / p.height) : 0,
        x: p && l && p.width > 0 ? (_scrollLeft + l.clientWidth / 2 - p.left) / p.width : 0.5,
      };
    },
    scrollLayout() {
      return view.layout;
    },
    setViewState: vi.fn(async (state: ViewState, live?: boolean) => {
      setViewStateCalls.push({ state, live });
    }),
  };
  return view;
}

describe("wheelScrollDelta", () => {
  it("converts pixel, line, and page deltaModes into CSS pixels", () => {
    expect(wheelScrollDelta({ deltaX: 5, deltaY: 40, deltaMode: 0 }, 700, 900)).toEqual({ dx: 5, dy: 40 });
    expect(wheelScrollDelta({ deltaX: -1, deltaY: 3, deltaMode: 1 }, 700, 900)).toEqual({ dx: -20, dy: 60 });
    expect(wheelScrollDelta({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 700, 800)).toEqual({ dx: 0, dy: 700 });
    expect(wheelScrollDelta({ deltaX: 1, deltaY: -1, deltaMode: 2 }, 0, 0)).toEqual({ dx: 400, dy: -400 });
  });
});

describe("findPageMetric", () => {
  it("matches linear scan at every position including boundaries and gaps", () => {
    const layout = makeLayout({ pages: 4, pageH: 800, gap: 14, topPad: 12 });
    const linear = (y: number) => layout.pages.find((p) => p.top + p.height > y) ?? null;
    for (const y of [0, 11, 12, 500, 811, 812, 818, 825, 826, 1626, 2440, 3253, 3254, 4000]) {
      expect(findPageMetric(layout.pages, y)).toBe(linear(y));
    }
    expect(findPageMetric([], 0)).toBeNull();
  });
});

describe("mapScrollPosition", () => {
  it("maps identically at equal scale including top padding and inter-page gaps", () => {
    const a = makeLayout({ pages: 5, pageW: 600, pageH: 800 });
    const b = makeLayout({ pages: 5, pageW: 600, pageH: 800 });
    for (const y of [0, 5, 12, 40, 412, 812, 819, 826, 1650, a.maxScrollTop]) {
      expect(mapScrollPosition(a, y, 0, b)).toEqual({ top: y, left: 0 });
    }
  });

  it("maps proportionally across different pane widths in fit-width mode", () => {
    const wide = makeLayout({ pages: 5, pageW: 600, pageH: 800, clientWidth: 620 });
    const narrow = makeLayout({ pages: 5, pageW: 450, pageH: 600, clientWidth: 470 });
    // Halfway down page 2 on wide: top=12+814=826, mid=826+400=1226.
    // On narrow: page 2 top=12+614=626, mid=626+300=926.
    expect(mapScrollPosition(wide, 1226, 0, narrow)).toEqual({ top: 926, left: 0 });
    // Top of document maps back to 0, not clamped to topPad (12).
    expect(mapScrollPosition(wide, 0, 0, narrow)).toEqual({ top: 0, left: 0 });
    // 6px above page 2 in the 14px gap maps to 6px above page 2 on narrow.
    expect(mapScrollPosition(wide, 820, 0, narrow)).toEqual({ top: 620, left: 0 });
  });

  it("maps horizontal pan around page center when zoomed wider than viewport", () => {
    const a = makeLayout({ pages: 3, pageW: 1200, pageH: 1600, clientWidth: 600 });
    const b = makeLayout({ pages: 3, pageW: 1200, pageH: 1600, clientWidth: 500 });
    // On a: scrollLeft=300 -> center is at x=600 (0.5 of 1200).
    // On b: center 0.5 of 1200 is x=600 -> scrollLeft = 600 - 250 = 350.
    expect(mapScrollPosition(a, 100, 300, b)).toEqual({ top: 100, left: 350 });
  });
});

describe("sameScrollScale", () => {
  it("matches fit-width mode or identical explicit scales", () => {
    expect(sameScrollScale({ scale: 1.2, fitsWidth: true }, { scale: 0.9, fitsWidth: true })).toBe(true);
    expect(sameScrollScale({ scale: 1.2, fitsWidth: true }, { scale: 1.2, fitsWidth: false })).toBe(false);
    expect(sameScrollScale({ scale: 1.5, fitsWidth: false }, { scale: 1.5005, fitsWidth: false })).toBe(true);
    expect(sameScrollScale({ scale: 1.5, fitsWidth: false }, { scale: 1.8, fitsWidth: false })).toBe(false);
  });
});

describe("SplitScrollSync", () => {
  it("updates both sides scrollTop synchronously in a single wheel handler call", () => {
    const left = makeFakeView();
    const right = makeFakeView();
    const sync = new SplitScrollSync(left, right);
    sync.setActive(true);

    const handled = sync.handleWheel(left, 0, 40);
    expect(handled).toBe(true);
    // Both scrollTop values are already updated before handleWheel returns.
    expect(left.el.scrollTop).toBe(40);
    expect(right.el.scrollTop).toBe(40);
    expect(sync.driver).toBe(left);
    expect(right.setViewStateCalls).toHaveLength(0);

    // Wheeling on the right pane drives both panes too.
    expect(sync.handleWheel(right, 0, 60)).toBe(true);
    expect(right.el.scrollTop).toBe(100);
    expect(left.el.scrollTop).toBe(100);
    expect(sync.driver).toBe(right);
  });

  it("prevents feedback loops from both synchronous and asynchronous follower scroll events", () => {
    const left = makeFakeView();
    const right = makeFakeView();
    const sync = new SplitScrollSync(left, right);
    sync.setActive(true);

    // Simulate synchronous scroll callbacks fired immediately on scrollTop write.
    left.onScrollWrite = () => sync.follow(left);
    right.onScrollWrite = () => sync.follow(right);

    expect(sync.handleWheel(left, 0, 120)).toBe(true);
    expect(left.el.scrollTop).toBe(120);
    expect(right.el.scrollTop).toBe(120);
    // Each pane was written exactly once: no echo back from follower to driver.
    expect(left.scrollWrites).toEqual([{ top: 120, left: 0 }]);
    expect(right.scrollWrites).toEqual([{ top: 120, left: 0 }]);

    // Simulate the queued asynchronous browser scroll events firing afterwards.
    left.scrollWrites.length = 0;
    right.scrollWrites.length = 0;
    sync.follow(right); // follower must never drive driver
    sync.follow(left); // driver's own post-wheel scroll event is a no-op
    expect(left.scrollWrites).toEqual([]);
    expect(right.scrollWrites).toEqual([]);

    // Even if follower's scrollTop drifts externally, its scroll event must not drive left.
    right.onScrollWrite = null;
    right.el.scrollTop = 500;
    sync.follow(right);
    expect(left.el.scrollTop).toBe(120);
    expect(left.scrollWrites).toEqual([]);
  });

  it("accumulates subpixel wheel deltas when scrollTop truncates to integers", () => {
    const left = makeFakeView({ truncateScroll: true });
    const right = makeFakeView({ truncateScroll: true });
    const sync = new SplitScrollSync(left, right);
    sync.setActive(true);

    sync.handleWheel(left, 0, 0.4);
    expect(left.el.scrollTop).toBe(0);
    sync.handleWheel(left, 0, 0.4);
    expect(left.el.scrollTop).toBe(0);
    sync.handleWheel(left, 0, 0.4);
    expect(left.el.scrollTop).toBe(1);
    expect(right.el.scrollTop).toBe(1);
    // The post-wheel scroll event must not lose the remaining 0.2px fraction.
    sync.follow(left);
    sync.handleWheel(left, 0, 0.4);
    sync.handleWheel(left, 0, 0.4);
    expect(left.el.scrollTop).toBe(2);
    expect(right.el.scrollTop).toBe(2);
  });

  it("syncs non-wheel scrolls (scrollbar/keyboard/jump) synchronously via follow without setViewState", () => {
    const left = makeFakeView();
    const right = makeFakeView();
    const sync = new SplitScrollSync(left, right);
    sync.setActive(true);
    sync.setDriver(left);

    left.el.scrollTop = 350;
    sync.follow(left);
    // Updated synchronously without rAF or async setViewState.
    expect(right.el.scrollTop).toBe(350);
    expect(right.setViewStateCalls).toHaveLength(0);

    // Follower's scroll event does not drive left back.
    left.scrollWrites.length = 0;
    sync.follow(right);
    expect(left.scrollWrites).toEqual([]);
  });

  it("falls back to setViewState when scale differs or views are not ready", () => {
    const left = makeFakeView({ scale: 1.5, fitsWidth: false });
    const right = makeFakeView({ scale: 1.0, fitsWidth: false });
    const sync = new SplitScrollSync(left, right);
    sync.setActive(true);

    sync.followZoom(left);
    expect(right.setViewStateCalls).toHaveLength(1);
    expect(right.setViewStateCalls[0]!.state.scale).toBe(1.5);

    // When right is not ready yet, handleWheel returns false so native scroll proceeds.
    right.isReady = false;
    expect(sync.handleWheel(left, 0, 40)).toBe(false);
  });

  it("leaves native wheel untouched when split mode is inactive", () => {
    const left = makeFakeView();
    const right = makeFakeView();
    const sync = new SplitScrollSync(left, right);
    sync.setActive(false);

    expect(sync.handleWheel(left, 0, 40)).toBe(false);
    expect(left.el.scrollTop).toBe(0);
    expect(right.el.scrollTop).toBe(0);
  });
});

it.each([600, 1050])("centres both panes with a %ipx follower and no scroll echo", width => {
  const a = makeFakeView({ layout: makeLayout({ clientWidth: 600 }), fitsWidth: true });
  const b = makeFakeView({ layout: makeLayout({ clientWidth: width, pageH: width * 4 / 3, pageW: width }), fitsWidth: true });
  const sync = new SplitScrollSync(a, b);
  sync.setActive(true);
  sync.setDriver(a);
  a.el.scrollTop = 826 + 200 - 450;
  b.onScrollWrite = () => sync.follow(b);
  sync.followFloat(a, { page: 2, pageW: 600, pageH: 800, box: { x: 50, y: 100, w: 500, h: 200 } });
  sync.follow(a);
  expect(a.el.scrollTop).toBe(576);
  expect(b.el.scrollTop).toBeCloseTo(b.layout!.page(2)!.top + width / 3 - 450);
  expect(b.setViewStateCalls).toEqual([]);
});
