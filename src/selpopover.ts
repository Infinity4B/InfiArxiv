// The selection's popover in the reader (#137): which view a press that
// may select began in, where the popover goes over the selection, and
// whether the selection is still in sight to show it again after a scroll.

/** Something that holds nodes, as a view's element does. */
interface Holder {
  contains(node: Node | null): boolean;
}

/** A box in client coordinates, as getBoundingClientRect gives. */
interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
}

/** pressedView returns the view whose pages a press went to: the one of
 * views whose element holds target. A press on a view's own element is on
 * its scroll bar, which starts a scroll, not a selection; so is none. */
export function pressedView<V extends { el: Holder }>(views: readonly V[], target: Node | null): V | null {
  for (const v of views) if (target !== v.el && v.el.contains(target)) return v;
  return null;
}

/** SelectPress remembers the view a press of the primary button began in,
 * to look there for a selection once the button comes up, wherever it
 * comes up: a drag may end past the view's edge, over the toolbar, the
 * other side of the split, the assistant or outside the window. A control
 * click opens the context menu, which offers the selection itself. */
export class SelectPress<V> {
  private view: V | null = null;

  /** down starts a press, in view or in none. */
  down(view: V | null, e: Pick<MouseEvent, "button" | "ctrlKey">) {
    this.view = e.button === 0 && !e.ctrlKey ? view : null;
  }

  /** up ends the press, returning the view it began in, if it may have
   * selected there. */
  up(e: Pick<MouseEvent, "button">): V | null {
    const view = e.button === 0 ? this.view : null;
    this.view = null;
    return view;
  }

  /** reset clears any in-progress press (e.g. when a tab hides). */
  reset() {
    this.view = null;
  }
}

/** popoverPlace puts the popover, of size (w, h), above the middle of the
 * selection's box, or below it where the toolbar would cover it, kept 8px
 * inside the reader at the sides. The place is relative to the reader,
 * host, which the popover is laid out in. */
export function popoverPlace(sel: Rect, host: Pick<Rect, "left" | "top" | "width">, size: { w: number; h: number }): { x: number; y: number } {
  let x = sel.left + sel.width / 2 - size.w / 2 - host.left;
  x = Math.max(8, Math.min(x, host.width - size.w - 8));
  let y = sel.top - host.top - size.h - 8;
  if (y < 48) y = sel.bottom - host.top + 8;
  return { x, y };
}

/** inSight reports whether any of the selection's box shows in the view's. */
export function inSight(sel: Omit<Rect, "width">, box: Omit<Rect, "width">): boolean {
  return sel.bottom > box.top && sel.top < box.bottom && sel.right > box.left && sel.left < box.right;
}
