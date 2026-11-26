// Small DOM helpers shared by the views.

import { strayFocus, tabStops, trapTab } from "./focustrap";
import type { Estimate, Totals } from "./mygo";
import { Countdown, countText, type ToastKind, ToastStack, toastLife } from "./toastflow";

type Child = Node | string | number | false | null | undefined | Child[];
type Attrs = Record<string, unknown> & {
  class?: string;
  /** Style properties; custom properties (`--name`) are set too. */
  style?: Partial<CSSStyleDeclaration> | Record<`--${string}`, string> | string;
  dataset?: Record<string, string>;
};

/** setStyle sets el's style from an object. Custom properties go through
 * setProperty: assigned to el.style as fields, they are silently dropped. */
export function setStyle(el: HTMLElement, style: Record<string, string>) {
  for (const [k, v] of Object.entries(style)) {
    if (k.startsWith("--")) el.style.setProperty(k, v);
    else (el.style as unknown as Record<string, string>)[k] = v;
  }
}

/** h builds an element: h("button.primary", { onclick }, "Save"). */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K | `${K}.${string}` | `${K}#${string}`,
  attrs?: Attrs | Child,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(name as K);
  for (const part of rest) {
    if (part.startsWith(".")) el.classList.add(...part.slice(1).split("."));
    else if (part.startsWith("#")) el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs as Child);
  } else if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.classList.add(...String(v).split(/\s+/).filter(Boolean));
      else if (k === "style" && typeof v === "object") setStyle(el, v as Record<string, string>);
      else if (k === "dataset") Object.assign(el.dataset, v as Record<string, string>);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
      else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el: Element, ...children: Child[]) {
  el.replaceChildren();
  append(el, children);
}

/** setText sets an element's text or title, leaving it untouched when it
 * is the same: what updates in place does not churn the page. */
export function setText(el: { textContent: string | null; title: string }, key: "textContent" | "title", value: string) {
  if (el[key] !== value) el[key] = value;
}

/** Inline SVG icons (Lucide-style strokes). */
const paths: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/>',
  library: '<path d="M4 19.5V5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2.5Z"/><path d="M8 7h6"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  settings:
    '<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  languages: '<path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  star: '<path d="m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
  upload: '<path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 21h14"/>',
  external: '<path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  columns: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  pointer: '<path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.13 1.58a2 2 0 0 0-1.43 1.43l-1.58 6.13a.5.5 0 0 1-.95.06z"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  sparkles: '<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  book: '<path d="M2 4h7a3 3 0 0 1 3 3v14a2 2 0 0 0-2-2H2z"/><path d="M22 4h-7a3 3 0 0 0-3 3v14a2 2 0 0 1 2-2h8z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  // The translation tasks: a list, its first item ticked off.
  tasks: '<rect x="3" y="4" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4"/><path d="M13 5h8"/><path d="M13 12h8"/><path d="M13 19h8"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
  cloud: '<path d="M17.5 19H8a5 5 0 1 1 1.2-9.86A6 6 0 0 1 20.7 11 4 4 0 0 1 17.5 19Z"/>',
  contrast: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  sort: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff:
    '<path d="M10.7 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.7 2.7"/><path d="M6.6 6.6A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
  download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>',
  tag: '<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/><circle cx="7.5" cy="7.5" r="1"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  chevronUp: '<path d="m18 15-6-6-6 6"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  note: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M8 13h8"/><path d="M8 17h5"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
  highlighter: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
};

export function icon(name: keyof typeof paths | string, size = 16): SVGSVGElement {
  const wrap = document.createElement("span");
  wrap.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] ?? ""}</svg>`;
  return wrap.firstElementChild as SVGSVGElement;
}

/** iconButton is a square button with an icon and a tooltip. */
export function iconButton(name: string, title: string, onclick: (e: MouseEvent) => void, cls = ""): HTMLButtonElement {
  return h("button.icon-btn", { title, "aria-label": title, onclick, class: cls }, icon(name));
}

/** ToastAction is a button on a toast; it runs, then the toast goes. */
interface ToastAction {
  label: string;
  run: () => void;
}

/** Toast is what toast returns: calling it dismisses the toast sooner, and
 * update changes its message, as for progress. */
export interface Toast {
  (): void;
  update(message: string): void;
}

interface Shown {
  el: HTMLElement;
  text: HTMLElement;
  count: HTMLElement;
  clock: Countdown;
  timer?: ReturnType<typeof setTimeout>;
  hovered: boolean;
  focused: boolean;
  /** returnFocus had focus before it came into the toast. */
  returnFocus?: HTMLElement;
}

const toastStack = new ToastStack();
const shownToasts = new Map<number, Shown>();
let toastHost: HTMLElement | null = null;
const liveRegions: Partial<Record<"polite" | "assertive", HTMLElement>> = {};

/** announce has a screen reader read message: errors at once, the rest
 * when it is idle. */
function announce(kind: ToastKind, message: string) {
  const mode = kind === "error" ? "assertive" : "polite";
  const region = (liveRegions[mode] ??= document.body.appendChild(
    h("div.sr-only", { "aria-live": mode, "aria-atomic": "true" }),
  ));
  // Emptied first, so a message repeated is read again.
  region.textContent = "";
  setTimeout(() => (region.textContent = message), 50);
}

/** scheduleToast counts the toast down from what is left, unless the
 * pointer or focus is on it. */
function scheduleToast(id: number, s: Shown) {
  clearTimeout(s.timer);
  if (s.hovered || s.focused) {
    s.clock.pause(performance.now());
    return;
  }
  const left = s.clock.start(performance.now());
  if (Number.isFinite(left)) s.timer = setTimeout(() => leaveToast(id), left);
}

/** leaveToast takes the toast away, however many it stands for. */
function leaveToast(id: number) {
  const s = shownToasts.get(id);
  if (!s) return;
  shownToasts.delete(id);
  toastStack.remove(id);
  clearTimeout(s.timer);
  if (s.el.contains(document.activeElement) && s.returnFocus?.isConnected) s.returnFocus.focus();
  s.el.classList.add("leaving");
  setTimeout(() => s.el.remove(), 300);
}

/** toast shows a message at the bottom of the window for ms milliseconds,
 * Infinity for until closed; errors stay until closed whatever ms says.
 * Each has a close button, waits while the pointer or focus is on it, and
 * an error's text can be copied. action, if given, is a button that runs
 * it and dismisses the toast. A message already showing is counted (×N)
 * instead of shown twice, and at most MAX_TOASTS show. The function it
 * returns dismisses it sooner. */
export function toast(message: string, kind: ToastKind = "info", ms = 3200, action?: ToastAction): Toast {
  toastHost ??= document.body.appendChild(h("div.toasts"));
  const host = toastHost;
  const life = toastLife(kind, ms);
  const { entry, folded, evicted } = toastStack.add(kind, message, !action);
  for (const e of evicted) leaveToast(e.id);
  const id = entry.id;
  let s = shownToasts.get(id);
  if (folded && s) {
    // Counted where it is: moving it would lose the pointer or focus on it.
    s.count.textContent = countText(entry.count);
    // The repeat gets the longer of what is left and its own time.
    s.clock.reset(Math.max(s.clock.remaining(performance.now()), life), performance.now());
  } else {
    const text = h("span.toast-text", message);
    const count = h("span.toast-count", "");
    const el = h(
      "div.toast",
      {
        class: kind,
        onmouseenter: () => ((cur.hovered = true), scheduleToast(id, cur)),
        onmouseleave: () => ((cur.hovered = false), scheduleToast(id, cur)),
        onfocusin: (e: FocusEvent) => {
          if (!cur.focused && e.relatedTarget instanceof HTMLElement && !el.contains(e.relatedTarget)) {
            cur.returnFocus = e.relatedTarget;
          }
          cur.focused = true;
          scheduleToast(id, cur);
        },
        onfocusout: (e: FocusEvent) => {
          if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
          cur.focused = false;
          scheduleToast(id, cur);
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== "Escape" || isIME(e)) return;
          // Esc in a toast closes it, and nothing under it.
          e.preventDefault();
          e.stopPropagation();
          leaveToast(id);
        },
      },
      text,
      count,
      action &&
        h(
          "button.toast-action",
          {
            onclick: () => {
              action.run();
              leaveToast(id);
            },
          },
          action.label,
        ),
      kind === "error" &&
        iconButton("copy", "复制", (e) => {
          const btn = e.currentTarget as HTMLButtonElement;
          void navigator.clipboard.writeText(text.textContent ?? "").then(
            () => {
              btn.replaceChildren(icon("check"));
              btn.title = "已复制";
              setTimeout(() => (btn.replaceChildren(icon("copy")), (btn.title = "复制")), 1500);
            },
            () => (btn.title = "复制失败"),
          );
        }, "toast-btn"),
      iconButton("x", "关闭", () => leaveToast(id), "toast-btn"),
    );
    const cur: Shown = { el, text, count, clock: new Countdown(life), hovered: false, focused: false };
    s = cur;
    shownToasts.set(id, cur);
    host.appendChild(el);
  }
  scheduleToast(id, s);
  announce(kind, message);
  let done = false;
  const dismiss = (() => {
    if (done) return;
    done = true;
    if (toastStack.release(id)) return leaveToast(id);
    const cur = shownToasts.get(id);
    const left = toastStack.entries.find((e) => e.id === id);
    if (cur && left) cur.count.textContent = countText(left.count);
  }) as Toast;
  dismiss.update = (m: string) => {
    const cur = shownToasts.get(id);
    const e = toastStack.entries.find((x) => x.id === id);
    if (!cur || !e || done) return;
    e.message = m;
    setText(cur.text, "textContent", m);
  };
  return dismiss;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** run awaits fn and shows its error, if any, as a toast. */
export async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    toast(errorMessage(err), "error", 6000);
    return undefined;
  }
}

/**
 * isIME reports whether a key event belongs to an input method, such as Enter
 * picking a candidate or Esc dismissing them, so it must not submit or close.
 * WebKit (Safari, WKWebView) fires compositionend before the keydown of that
 * key, so isComposing is already false there; keyCode 229 still marks it.
 */
export function isIME(e: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return e.isComposing || e.keyCode === 229;
}

let dialogIds = 0;

/** topOverlay is the topmost dialog's overlay; dialogs are added to the end
 * of the body. */
function topOverlay(): Element | undefined {
  const overlays = document.querySelectorAll(".overlay");
  return overlays[overlays.length - 1];
}

/**
 * modal opens a dialog and returns a function that closes it. Esc, a click
 * on the overlay or the close button close it, after beforeClose, if given,
 * agrees; the function returned closes it regardless. Esc closes only the
 * topmost dialog.
 *
 * The topmost dialog keeps the keyboard: it takes focus when it opens (the
 * first element with autofocus, else the first tab stop of the body, else
 * the dialog itself; the caller may move it after), Tab and Shift+Tab go
 * round its tab stops, and focus that lands behind it is brought back.
 * Toasts are the exception: they sit outside every dialog and may hold
 * focus, and Tab from one goes back into the dialog. Closed, the dialog
 * gives focus back to what had it before. describedBy, if given, is the
 * element in body that says what the dialog asks.
 */
export function modal(
  title: string,
  body: Node,
  opts: {
    width?: number;
    onClose?: () => void;
    beforeClose?: () => boolean | Promise<boolean>;
    describedBy?: HTMLElement;
  } = {},
) {
  const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  const close = () => {
    if (!overlay.isConnected) return;
    const hadFocus = overlay.contains(document.activeElement);
    overlay.remove();
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("focusin", onFocusIn);
    const lost = hadFocus || !document.activeElement || document.activeElement === document.body;
    if (lost && opener?.isConnected) opener.focus({ preventScroll: true });
    opts.onClose?.();
  };
  let asking = false;
  const requestClose = async () => {
    if (!opts.beforeClose) return close();
    if (asking) return;
    asking = true;
    try {
      if ((await opts.beforeClose()) && overlay.isConnected) close();
    } finally {
      asking = false;
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (topOverlay() !== overlay) return;
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const stops = tabStops(dialog);
      const i = trapTab(stops.indexOf(document.activeElement as HTMLElement), stops.length, e.shiftKey);
      if (i === undefined) return;
      e.preventDefault();
      (stops[i] ?? dialog).focus();
      return;
    }
    if (e.key !== "Escape" || isIME(e)) return;
    void requestClose();
  };
  // Focus can land behind the dialog without Tab: a click is caught by the
  // overlay, but a view drawn again under it may focus one of its own.
  const onFocusIn = (e: FocusEvent) => {
    const t = e.target;
    if (topOverlay() !== overlay || !(t instanceof Element)) return;
    const place = {
      inDialog: dialog.contains(t),
      inToast: t.closest(".toasts") !== null,
      afterDialog: (overlay.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !overlay.contains(t),
    };
    if (place.inDialog) lastFocus = t as HTMLElement;
    else if (strayFocus(place)) focusFirst();
  };
  const titleId = `dialog-title-${++dialogIds}`;
  const content = h("div.modal-body", body);
  const dialog = h(
    "div.modal",
    {
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": titleId,
      tabindex: -1,
      style: { width: `${opts.width ?? 640}px` },
    },
    h("div.modal-head", h("h2", { id: titleId }, title), iconButton("x", "关闭", () => void requestClose())),
    content,
  );
  if (opts.describedBy) {
    opts.describedBy.id ||= `${titleId}-desc`;
    dialog.setAttribute("aria-describedby", opts.describedBy.id);
  }
  // Focus brought back goes where it was in the dialog, if it still can.
  let lastFocus: HTMLElement | null = null;
  const focusFirst = () => {
    if (lastFocus?.isConnected && dialog.contains(lastFocus)) return lastFocus.focus();
    const auto = content.querySelector<HTMLElement>("[autofocus]");
    (auto ?? tabStops(content)[0] ?? dialog).focus();
  };
  const overlay = h("div.overlay", { onmousedown: (e: MouseEvent) => e.target === overlay && void requestClose() }, dialog);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKey);
  document.addEventListener("focusin", onFocusIn);
  focusFirst();
  return close;
}

/** confirmDialog asks the user to confirm an action, named okLabel; it
 * resolves true when they do. danger marks an action that cannot be undone. */
export function confirmDialog(title: string, message: Node | string, okLabel: string, danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
      close();
    };
    const ok = h("button.primary", { class: danger ? "danger" : "", onclick: () => finish(true) }, okLabel);
    const text = h("div.confirm-text", message);
    const close = modal(title, h("div.confirm", text, h("div.actions", h("button", { onclick: () => finish(false) }, "取消"), ok)), {
      width: 400,
      onClose: () => finish(false),
      describedBy: text,
    });
    ok.focus();
  });
}

type Choice<T extends string> = { label: string; value: T; kind?: "primary" | "danger" };

/**
 * choose asks a question with a few answers and resolves with the one
 * picked, or with cancel when the dialog is dismissed. The button for focus
 * takes the keyboard focus, so Enter picks it.
 */
export function choose<T extends string>(
  title: string,
  message: string,
  choices: Choice<T>[],
  cancel: T,
  focus: T = cancel,
): Promise<T> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: T) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    const buttons = choices.map((c) => h("button", { class: c.kind ?? "", onclick: () => finish(c.value) }, c.label));
    const text = h("div.confirm-text", message);
    const close = modal(title, h("div.confirm", text, h("div.actions", buttons)), {
      width: 400,
      onClose: () => finish(cancel),
      describedBy: text,
    });
    buttons[choices.findIndex((c) => c.value === focus)]?.focus();
  });
}

export function relTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const d = new Date(iso);
  const t = d.getTime();
  if (Number.isNaN(t)) return "";
  const s = (now - t) / 1000;
  if (s >= 0 && s < 60) return "刚刚";
  if (s >= 60 && s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s >= 3600 && s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function shortAuthors(authors: string[] | undefined, n = 3): string {
  if (!authors?.length) return "";
  return authors.length > n ? `${authors.slice(0, n).join(", ")} 等` : authors.join(", ");
}

const count = (n: number) => n.toLocaleString("en-US");

function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(2)}M`;
}

/** costText writes an amount with its currency sign; small amounts keep
 * two significant digits. */
function costText(v: number, currency = "CNY"): string {
  const sign = currency === "USD" ? "$" : "¥";
  const digits = v >= 1 ? 2 : Math.min(Math.max(2, 1 - Math.floor(Math.log10(v))), 6);
  return `${sign}${v.toFixed(digits)}`;
}

/** approxCount rounds a predicted count the way it is said: "12 万",
 * "3.4 万", "8,600". */
function approxCount(n: number): string {
  if (n >= 1e4) {
    const w = n / 1e4;
    return `${w < 10 ? String(Number(w.toFixed(1))) : Math.round(w)} 万`;
  }
  return count(n >= 1000 ? Math.round(n / 100) * 100 : n);
}

/** estimateText tells in a line what translating is predicted to take,
 * "预计约 12 万 tokens，约 ¥0.15", in the currency of the model's price, or
 * the tokens alone when it has none; "" with nothing to translate.
 * detailed tells input and output apart, to be read beside the usage. */
export function estimateText(e: Estimate | null | undefined, detailed = false): string {
  if (!e?.batches) return "";
  const cost = e.cost ? costText(e.cost, e.currency) : "";
  if (detailed) {
    const parts = [`翻译前预计：输入 ${count(e.inputTokens)}`, `输出 ${count(e.outputTokens)} tokens`];
    if (cost) parts.push(`费用约 ${cost}`);
    return parts.join(" · ");
  }
  return `预计约 ${approxCount(e.inputTokens + e.outputTokens)} tokens${cost ? `，约 ${cost}` : ""}`;
}

/** usageText describes the tokens a translation or an answer took and what
 * it cost, or "" when nothing was sent. compact keeps it to a few words. */
export function usageText(u: Totals | null | undefined, compact = false): string {
  if (!u?.requests) return "";
  if ((u.unreported ?? 0) >= u.requests) return compact ? "" : "服务未返回 token 用量";
  const cost = u.cost ? costText(u.cost, u.currency) : "";
  if (compact) return `${compactCount(u.inputTokens + u.outputTokens)} tokens${cost ? ` · ${cost}` : ""}`;
  const parts = [
    `输入 ${count(u.inputTokens)}${u.cachedTokens ? `（缓存命中 ${count(u.cachedTokens)}）` : ""}`,
    `输出 ${count(u.outputTokens)} tokens`,
  ];
  if (cost) parts.push(`费用约 ${cost}`);
  if (u.unreported) parts.push(`${u.unreported} 个请求未返回用量`);
  return parts.join(" · ");
}
