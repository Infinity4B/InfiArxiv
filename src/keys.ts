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

/**
 * menuStep says which item of a menu a key moves to from current (-1 for
 * none): ↓ and ↑ to the next and previous enabled item, round the ends,
 * Home and End to the first and last. It is undefined for other keys, and
 * when no item is enabled.
 */
export function menuStep(key: string, current: number, enabled: readonly boolean[]): number | undefined {
  const n = enabled.length;
  const first = enabled.indexOf(true);
  if (first < 0) return undefined;
  const last = enabled.lastIndexOf(true);
  const from = (start: number, dir: 1 | -1) => {
    for (let k = 0, i = start; k < n; k++, i = (i + dir + n) % n) if (enabled[i]) return i;
    return undefined;
  };
  switch (key) {
    case "Home":
      return first;
    case "End":
      return last;
    case "ArrowDown":
      return current < 0 ? first : from((current + 1) % n, 1);
    case "ArrowUp":
      return current < 0 ? last : from((current - 1 + n) % n, -1);
    default:
      return undefined;
  }
}

/**
 * menuKey moves focus between items, the elements of a menu, for an arrow,
 * Home or End key, skipping those enabled says no to, and reports whether
 * it did, so the key does nothing else. Enter and Space are the items'
 * own, as buttons.
 */
export function menuKey(
  e: KeyboardEvent,
  items: readonly HTMLElement[],
  enabled: (el: HTMLElement) => boolean = (el) => el.getAttribute("aria-disabled") !== "true",
): boolean {
  if (isIME(e) || e.metaKey || e.ctrlKey || e.altKey) return false;
  const i = menuStep(e.key, items.indexOf(document.activeElement as HTMLElement), items.map(enabled));
  if (i === undefined) return false;
  items[i]?.focus();
  return true;
}

let keyboardLast = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => (keyboardLast = true), true);
  window.addEventListener("pointerdown", () => (keyboardLast = false), true);
}

/** byKeyboard reports whether the last input was a key rather than the
 * pointer: a menu opened with the keyboard focuses its first item. */
export function byKeyboard(): boolean {
  return keyboardLast;
}

/**
 * navKey says whether a key goes back (⌘[) or forward (⌘]) in the
 * reader's history of jumps; ctrl counts for ⌘, as for the other reader
 * shortcuts. Not while typing, where the keys are the field's, nor for
 * an input method's keys. A layout that types other punctuation on those
 * keys, such as 【 in Chinese, still has them by position.
 */
export function navKey(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode" | "target">,
): "back" | "forward" | undefined {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || isIME(e) || isEditable(e.target)) return undefined;
  // A letter there is the layout's own key, such as ü in German.
  const byPlace = !/^[\x21-\x7e]$/.test(e.key) && !/\p{L}/u.test(e.key);
  const key = !byPlace ? e.key : e.code === "BracketLeft" ? "[" : e.code === "BracketRight" ? "]" : "";
  return key === "[" ? "back" : key === "]" ? "forward" : undefined;
}
