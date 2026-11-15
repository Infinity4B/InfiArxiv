// Keyboard handling shared by the views: Esc for menus and popovers, and
// telling typing apart from shortcuts.

import { isIME } from "./ui";

type EscKey = Pick<KeyboardEvent, "key" | "isComposing" | "keyCode">;

/** Something focus goes back to; an element, kept loose for tests. */
type Focusable = { focus(): void; readonly isConnected: boolean };

interface Layer {
  close: () => void;
  /** The layer's element, to tell whether a dialog opened over it. */
  el?: unknown;
  /** What gets focus back when Esc closes the layer. */
  returnFocus?: Focusable | null;
}

/**
 * LayerStack keeps the transient layers that are open, menus and popovers,
 * in the order they opened. Esc closes the topmost one only: one press,
 * one layer.
 */
export class LayerStack {
  private layers: Layer[] = [];

  /** push adds a layer and returns a function that takes it off again
   * without closing it; call that from the layer's own close. */
  push(layer: Layer): () => void {
    this.layers.push(layer);
    return () => {
      const i = this.layers.indexOf(layer);
      if (i >= 0) this.layers.splice(i, 1);
    };
  }

  get size(): number {
    return this.layers.length;
  }

  /** escape closes the topmost layer for a plain Esc, unless covered says
   * something, such as a dialog, is over it. It reports whether it closed
   * one, so the key goes no further. */
  escape(e: EscKey, covered: (el: unknown) => boolean = () => false): boolean {
    if (e.key !== "Escape" || isIME(e)) return false;
    const top = this.layers[this.layers.length - 1];
    if (!top || (top.el !== undefined && covered(top.el))) return false;
    this.layers.pop();
    top.close();
    if (top.returnFocus?.isConnected) top.returnFocus.focus();
    return true;
  }
}

const layers = new LayerStack();
let listening = false;

/** coveredByDialog reports whether a dialog opened after el, and so sits
 * over it; dialogs are added to the end of the body. */
function coveredByDialog(el: unknown): boolean {
  if (!(el instanceof Node)) return false;
  for (const o of document.querySelectorAll(".overlay")) {
    if (el.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
  }
  return false;
}

/**
 * openLayer registers an open menu or popover, el, that Esc closes with
 * close, giving focus back to returnFocus. It returns a function that
 * takes the layer off; close must call it, however the layer closes.
 */
export function openLayer(el: HTMLElement, close: () => void, returnFocus?: HTMLElement | null): () => void {
  if (!listening) {
    listening = true;
    // Capturing on the window runs before every other Esc handler, the
    // dialogs' among them, so the key closes this layer and nothing else.
    window.addEventListener(
      "keydown",
      (e) => {
        if (!layers.escape(e, coveredByDialog)) return;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );
  }
  return layers.push({ el, close, returnFocus });
}

/** isEditable reports whether a key event's target takes typing. */
export function isEditable(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el?.tagName) return false;
  return el.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName.toUpperCase());
}

/**
 * peekKey says what a key event does to the hold-⌥ peek at the original:
 * true shows it, false hides it, undefined leaves it. ⌥ pressed while
 * typing is the user's, composing a character, so it never shows it; and
 * any sign that ⌥ is up hides it, wherever focus went.
 */
export function peekKey(e: Pick<KeyboardEvent, "type" | "key" | "altKey" | "target">): boolean | undefined {
  if (e.type === "keyup") return e.key === "Alt" ? false : undefined;
  if (e.type !== "keydown") return undefined;
  if (e.key === "Alt") return !isEditable(e.target);
  return e.altKey ? undefined : false;
}
