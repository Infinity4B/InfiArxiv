// The divider between split view's two sides (#80): dragged, or moved with
// the arrow keys while focused, it sets how much of the stage the original
// takes; a double click halves it again. The ratio is remembered.
import { h } from "./ui";
import { SPLIT_RATIO, clampRatio, ratioAt, ratioKey, splitMemory } from "./viewmemory";

export class SplitDivider {
  readonly el: HTMLElement;
  private value = splitMemory.ratio;

  /** stage is the element whose width is split; changed is told when the
   * ratio comes to rest, after a drag, a key or a reset. */
  constructor(private stage: HTMLElement, private changed: () => void) {
    this.el = h("div.split-divider", {
      role: "separator",
      tabindex: "0",
      title: "拖动调整原文与译文宽度，双击还原",
      "aria-orientation": "vertical",
      "aria-label": "调整原文与译文宽度",
      "aria-valuemin": String(SPLIT_RATIO.min * 100),
      "aria-valuemax": String(SPLIT_RATIO.max * 100),
    });
    this.apply(this.value);
    this.el.addEventListener("pointerdown", (e) => this.drag(e));
    this.el.addEventListener("dblclick", () => this.set(SPLIT_RATIO.initial));
    this.el.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const r = ratioKey(this.value, e.key, e.shiftKey);
      if (r === undefined) return;
      e.preventDefault();
      this.set(r);
    });
  }

  get ratio(): number {
    return this.value;
  }

  /** set moves the divider, remembers where, and tells. */
  private set(r: number) {
    r = clampRatio(r);
    if (r === this.value) return;
    this.apply(r);
    splitMemory.ratio = r;
    this.changed();
  }

  /** apply lays the stage out at a ratio (see .reader-stage.split). */
  private apply(r: number) {
    this.value = r;
    this.stage.style.setProperty("--split", String(r));
    const pct = Math.round(r * 100);
    this.el.setAttribute("aria-valuenow", String(pct));
    this.el.setAttribute("aria-valuetext", `原文 ${pct}%，译文 ${100 - pct}%`);
  }

  /** drag follows the pointer until it is let go. As for the side panels
   * (main.ts), the body is marked while it lasts: the views fit their new
   * widths once, as it ends, not every frame (PdfView.resized). */
  private drag(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = this.el;
    handle.setPointerCapture(e.pointerId);
    handle.focus({ preventScroll: true });
    const start = this.value;
    document.body.classList.add("resizing");
    handle.classList.add("dragging");
    const move = (ev: PointerEvent) => {
      const r = this.stage.getBoundingClientRect();
      this.apply(ratioAt(ev.clientX, r.left, r.width));
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointercancel", up);
      handle.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      handle.classList.remove("dragging");
      if (this.value === start) return;
      splitMemory.ratio = this.value;
      this.changed();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
    handle.addEventListener("pointercancel", up, { once: true });
  }
}
