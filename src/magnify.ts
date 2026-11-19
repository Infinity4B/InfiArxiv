// The magnifier of a translation that is small or cut off in its box: where
// its popover goes.

/** A box in client coordinates. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Placement {
  left: number;
  top: number;
  /** The most the popover may be tall, in the room on the side it is put. */
  maxHeight: number;
}

/** placePopover puts a popover of size (w, h) beside an anchor, in a
 * viewport of view: below it if it fits there, else above it, else on the
 * side with more room, where it is no taller than that room and scrolls. It
 * stays inside the viewport by margin, and its left edge is the anchor's. */
export function placePopover(anchor: Box, size: { w: number; h: number }, view: { w: number; h: number }, gap = 6, margin = 8): Placement {
  const left = Math.max(margin, Math.min(anchor.left, view.w - size.w - margin));
  const below = view.h - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  if (size.h <= below || (size.h > above && below >= above)) {
    return { left, top: anchor.bottom + gap, maxHeight: Math.max(0, below) };
  }
  const h = Math.min(size.h, Math.max(0, above));
  return { left, top: anchor.top - gap - h, maxHeight: Math.max(0, above) };
}
