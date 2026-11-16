// Zooming a PDF view: the scale limits, the pinch and ⌘-wheel input, the
// point that stays under the pointer, and the bursts of resizes the view
// fits its width over. Without the DOM, for the tests.

export const MIN_SCALE = 0.3;
export const MAX_SCALE = 5;

/** The factor of one zoom step, as the toolbar's buttons and ⌘+ / ⌘− take. */
export const ZOOM_STEP = 1.15;

export function clampScale(s: number): number {
  return Math.max(MIN_SCALE, Math.min(s, MAX_SCALE));
}

/** wheelZoomFactor turns a wheel event with ⌘ or ctrl held into a zoom
 * factor. WebKit and Chromium send a trackpad's pinch as such events, with
 * small deltas: they zoom smoothly. A mouse wheel's notch, larger, zooms
 * by at most a toolbar step. Up (negative) zooms in. */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
  // Lines and pages, which some mice report, in pixels.
  const px = deltaMode === 1 ? deltaY * 20 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const f = Math.exp(-px / 100);
  return Math.max(1 / ZOOM_STEP, Math.min(f, ZOOM_STEP));
}

export interface Point {
  x: number;
  y: number;
}

/** A page's box in the scrolled content of its view. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** pagePoint is where a point of the content lies on a page, as fractions
 * of the page's width and height: what stays the same as the page scales. */
export function pagePoint(page: Box, at: Point): Point {
  return {
    x: page.width ? (at.x - page.left) / page.width : 0,
    y: page.height ? (at.y - page.top) / page.height : 0,
  };
}

/** anchoredScroll is the scroll position that puts a point of a page
 * (pagePoint), now laid out at `page`, back at `offset` from the view's
 * top left corner: the point under the pointer stays under it as the view
 * zooms. Pages keep fixed gaps between them and centre when narrower than
 * the view, so the content does not scale as one; the page does. Clamped
 * to what the view can scroll to. */
export function anchoredScroll(f: Point, page: Box, offset: Point, max: Point): Point {
  const clamp = (v: number, m: number) => Math.max(0, Math.min(v, Math.max(0, m)));
  return {
    x: clamp(page.left + f.x * page.width - offset.x, max.x),
    y: clamp(page.top + f.y * page.height - offset.y, max.y),
  };
}

type Frame = (fn: () => void) => unknown;
type Timer = (fn: () => void, ms: number) => unknown;
type Clear = (id: unknown) => void;

/** PinchInput gathers a pinch, from WebKit's gesture events or from wheel
 * events with ctrl (or ⌘) held, into one zoom a frame: it keeps the scale
 * the gesture is heading to, so that steps too small for pdf.js, which
 * rounds scales to hundredths, add up instead of being lost, and zooms
 * towards it about the latest pointer position. A gesture under way
 * takes no wheel events, in case the system sends both for one pinch. */
export class PinchInput {
  /** The scale the input is heading to; null between gestures. */
  private target: number | null = null;
  private origin: Point = { x: 0, y: 0 };
  private frame: unknown = null;
  private idle: unknown = null;
  /** The scale the gesture events report, relative to its start; 0 when
   * no gesture is under way. */
  private gesture = 0;

  constructor(
    private current: () => number,
    private apply: (scale: number, origin: Point) => void,
    private opts: { frame?: Frame; timer?: Timer; clear?: Clear; settleMs?: number } = {},
  ) {}

  /** wheel takes a wheel event; it returns whether it zooms, and the
   * event is then the view's, not the page's. */
  wheel(e: { deltaY: number; deltaMode: number; ctrlKey: boolean; metaKey: boolean; clientX: number; clientY: number }): boolean {
    if (!e.ctrlKey && !e.metaKey) return false;
    if (!this.gesture) this.add(wheelZoomFactor(e.deltaY, e.deltaMode), { x: e.clientX, y: e.clientY });
    return true;
  }

  gestureStart() {
    this.gesture = 1;
  }

  /** gestureChange takes the scale a gesture event reports, since its start. */
  gestureChange(scale: number, at: Point) {
    if (!this.gesture || !(scale > 0)) return;
    const f = scale / this.gesture;
    this.gesture = scale;
    this.add(f, at);
  }

  gestureEnd() {
    this.gesture = 0;
  }

  private add(factor: number, at: Point) {
    if (!(factor > 0) || factor === 1) return;
    const frame = this.opts.frame ?? requestAnimationFrame;
    const timer = this.opts.timer ?? setTimeout;
    const clear = this.opts.clear ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
    this.target = clampScale((this.target ?? this.current()) * factor);
    this.origin = at;
    if (this.frame === null) {
      this.frame = frame(() => {
        this.frame = null;
        if (this.target !== null) this.apply(this.target, this.origin);
      });
    }
    // Once the input rests, the next starts from the view's own scale,
    // which a button or another view may have changed since.
    if (this.idle !== null) clear(this.idle);
    this.idle = timer(() => {
      this.idle = null;
      if (this.frame === null) this.target = null;
    }, this.opts.settleMs ?? 300);
  }
}

/** Burst follows a run of changes that come quickly one after another,
 * such as a window's size as the user drags its edge: hit tells whether a
 * change starts a run, and settle runs once no change has come for a while. */
export class Burst {
  private timer: unknown = null;

  constructor(
    private ms: number,
    private settle: () => void,
    private opts: { timer?: Timer; clear?: Clear } = {},
  ) {}

  hit(): boolean {
    const first = this.timer === null;
    this.stop();
    this.timer = (this.opts.timer ?? setTimeout)(() => {
      this.timer = null;
      this.settle();
    }, this.ms);
    return first;
  }

  /** stop ends the run without settling it. */
  stop() {
    if (this.timer === null) return;
    (this.opts.clear ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }
}
