// The app's commands that have an item in the menu bar (menubar.go), their
// shortcuts, and telling which a key event is. Without the DOM, for the
// tests.
//
// The page has the first look at every key the window gets: WebKit hands
// the menu bar a key only when the page did not take it (preventDefault).
// So the page takes a command's shortcut itself, and keeps it from the
// menu even when the command does not apply; a click on the item comes as
// a menu:command event. Each runs the command once, by one path.

import { isEditable } from "./keys";
import { isIME } from "./ui";

export type Command =
  | "closeTab"
  | "reopenTab"
  | "prevTab"
  | "nextTab"
  | "sidebar"
  | "assistant"
  | "notes"
  | "search"
  | "viewOriginal"
  | "viewTranslated"
  | "viewSplit"
  | "viewHover"
  | "night"
  | "find"
  | "findNext"
  | "findPrevious"
  | "back"
  | "forward"
  | "previousPage"
  | "nextPage"
  | "goToPage"
  | "outline"
  | "translate"
  | "newChat";

export const COMMANDS: readonly Command[] = [
  "closeTab",
  "reopenTab",
  "prevTab",
  "nextTab",
  "sidebar",
  "assistant",
  "notes",
  "search",
  "viewOriginal",
  "viewTranslated",
  "viewSplit",
  "viewHover",
  "night",
  "find",
  "findNext",
  "findPrevious",
  "back",
  "forward",
  "previousPage",
  "nextPage",
  "goToPage",
  "outline",
  "translate",
  "newChat",
];

interface Shortcut {
  /** The key, as keyName names it. */
  key: string;
  /** Whether ⌘ is held; ctrl counts for it, except in a text field. */
  mod: boolean;
  alt?: boolean;
  shift?: boolean;
  /** The shortcut as the menu shows it, for tooltips. */
  label: string;
  /** The shortcut as aria-keyshortcuts writes it. */
  aria: string;
}

/** SHORTCUTS are the commands' keys, those of their menu items. */
export const SHORTCUTS: Partial<Record<Command, Shortcut>> = {
  closeTab: { key: "w", mod: true, label: "⌘W", aria: "Meta+W" },
  reopenTab: { key: "t", mod: true, shift: true, label: "⇧⌘T", aria: "Shift+Meta+T" },
  prevTab: { key: "[", mod: true, shift: true, label: "⇧⌘[", aria: "Shift+Meta+[" },
  nextTab: { key: "]", mod: true, shift: true, label: "⇧⌘]", aria: "Shift+Meta+]" },
  sidebar: { key: "s", mod: true, alt: true, label: "⌥⌘S", aria: "Alt+Meta+S" },
  assistant: { key: "a", mod: true, alt: true, label: "⌥⌘A", aria: "Alt+Meta+A" },
  notes: { key: "n", mod: true, alt: true, label: "⌥⌘N", aria: "Alt+Meta+N" },
  search: { key: "k", mod: true, label: "⌘K", aria: "Meta+K" },
  viewOriginal: { key: "1", mod: true, alt: true, label: "⌥⌘1", aria: "Alt+Meta+1" },
  viewTranslated: { key: "2", mod: true, alt: true, label: "⌥⌘2", aria: "Alt+Meta+2" },
  viewSplit: { key: "3", mod: true, alt: true, label: "⌥⌘3", aria: "Alt+Meta+3" },
  viewHover: { key: "4", mod: true, alt: true, label: "⌥⌘4", aria: "Alt+Meta+4" },
  find: { key: "f", mod: true, label: "⌘F", aria: "Meta+F" },
  findNext: { key: "g", mod: true, label: "⌘G", aria: "Meta+G" },
  findPrevious: { key: "g", mod: true, shift: true, label: "⇧⌘G", aria: "Shift+Meta+G" },
  back: { key: "[", mod: true, label: "⌘[", aria: "Meta+[" },
  forward: { key: "]", mod: true, label: "⌘]", aria: "Meta+]" },
  previousPage: { key: "PageUp", mod: false, label: "Page Up", aria: "PageUp" },
  nextPage: { key: "PageDown", mod: false, label: "Page Down", aria: "PageDown" },
  translate: { key: "t", mod: true, label: "⌘T", aria: "Meta+T" },
  newChat: { key: "n", mod: true, label: "⌘N", aria: "Meta+N" },
};

/** withShortcut is label with the command's shortcut after it, as a
 * tooltip says it: "查找 (⌘F)". */
export function withShortcut(label: string, command: Command): string {
  const s = SHORTCUTS[command];
  return s ? `${label} (${s.label})` : label;
}

export type ShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode" | "target"
>;

/**
 * keyName is the key of an event as SHORTCUTS name it: a letter lower
 * case, a digit, punctuation, or the name of a key such as PageDown. Where
 * the character is not the key's own, it goes by the key's place: ⌥ types
 * another one (ß for S), a layout without Latin letters others (с), an
 * input method's key says "Process", and digits sit under ⇧ in French. A
 * layout's own letter on a punctuation key, such as ü in German, is that
 * letter.
 */
export function keyName(e: Pick<KeyboardEvent, "key" | "code">): string {
  const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
  const digit = /^Digit([0-9])$/.exec(e.code)?.[1];
  if (digit !== undefined && !/^[0-9]$/.test(e.key)) return digit;
  if (e.code === "BracketLeft" && (e.key === "[" || e.key === "{")) return "[";
  if (e.code === "BracketRight" && (e.key === "]" || e.key === "}")) return "]";
  if (/^[\x21-\x7e]$/.test(e.key)) return e.key.toLowerCase();
  if (letter) return letter.toLowerCase();
  const byPlace = e.key === "Process" || e.key === "Unidentified" || (e.key.length === 1 && !/\p{L}/u.test(e.key));
  if (!byPlace) return e.key;
  return e.code === "BracketLeft" ? "[" : e.code === "BracketRight" ? "]" : e.key;
}

/** Whether a command's key is typing in a text field: the field keeps it
 * (the page keys, which move its caret), or nothing gets it (back and
 * forward, which would leave a half-typed question). */
const TYPING: Partial<Record<Command, "field" | "none">> = {
  back: "none",
  forward: "none",
  previousPage: "field",
  nextPage: "field",
};

/** What the page does with a key: run says to carry out command; keep says
 * to take the key (preventDefault), so that the menu bar does not get it
 * either. A plain key, such as Page Down, is taken only if the command
 * ran: otherwise the view, the field or the input method has it. */
interface KeyAction {
  command: Command;
  run: boolean;
  keep: boolean;
}

/**
 * shortcutKey says which command a key event is the shortcut of, and what
 * to do with it; undefined for other keys, which go on as they would.
 * Ctrl counts for ⌘, as for the reader's zoom, except in a text field,
 * where macOS's ctrl keys move the caret (⌃F, ⌃N, ⌃K, ⌃T). A command's key
 * under an input method, or typed in a field where it is typing (TYPING),
 * is not run; the others' keys are kept from the menu, which would run
 * them, and the field's own left to it.
 */
export function shortcutKey(e: ShortcutEvent): KeyAction | undefined {
  // ⌃Tab / ⌃⇧Tab switch tabs everywhere (including inside text inputs).
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
    const command: Command = e.shiftKey ? "prevTab" : "nextTab";
    return { command, run: !isIME(e), keep: true };
  }
  const editable = isEditable(e.target);
  const mod = e.metaKey || (e.ctrlKey && !editable);
  if (e.metaKey && e.ctrlKey) return undefined;
  const key = keyName(e);
  let command: Command | undefined;
  for (const c of COMMANDS) {
    const s = SHORTCUTS[c];
    if (!s || s.key !== key || s.mod !== mod || !!s.alt !== e.altKey || !!s.shift !== e.shiftKey) continue;
    if (!s.mod && (e.metaKey || e.ctrlKey)) continue;
    command = c;
    break;
  }
  if (!command) return undefined;
  // The page keys without ⌘ are also the field's, and the input method's,
  // which pages its candidates with them: those it does not run it leaves.
  const plain = !SHORTCUTS[command]!.mod;
  if (isIME(e) || (editable && TYPING[command] === "field")) return { command, run: false, keep: !plain };
  if (editable && TYPING[command] === "none") return { command, run: false, keep: true };
  return { command, run: true, keep: !plain };
}

/** tabNumberKey recognizes ⌘1…⌘9 for jumping to the N-th tab (⌘9 = last). */
export function tabNumberKey(e: ShortcutEvent): { index: number; run: boolean; keep: boolean } | undefined {
  const editable = isEditable(e.target);
  const mod = e.metaKey || (e.ctrlKey && !editable);
  if (!mod || (e.metaKey && e.ctrlKey) || e.altKey || e.shiftKey) return undefined;
  const key = keyName(e);
  if (!/^[1-9]$/.test(key)) return undefined;
  return { index: Number(key), run: !isIME(e), keep: true };
}

/**
 * CommandGate drops the menu's command that a key the page saw just now
 * would have sent: one the page took is never sent, but a key it left,
 * such as Page Down in a field, could reach the menu after all, if
 * nothing in the page used it.
 */
export class CommandGate {
  private keyed = new Map<Command, number>();

  constructor(private window = 500) {}

  /** key notes that the page saw the command's key at now (ms). */
  key(command: Command, now: number) {
    this.keyed.set(command, now);
  }

  /** menu reports whether the menu's command at now is to run. */
  menu(command: Command, now: number): boolean {
    const at = this.keyed.get(command);
    if (at === undefined || now - at > this.window) return true;
    this.keyed.delete(command);
    return false;
  }
}

/** isCommand tells the menu's commands from other strings. */
export function isCommand(s: string): s is Command {
  return (COMMANDS as readonly string[]).includes(s);
}

/** pageTurn is the page Page Down (dir 1) or Page Up (-1) turns to from
 * the page at the view's top, top the fraction of it above the view: the
 * next one, or the top of this one, if it is scrolled into, else the one
 * before. Undefined where there is none. */
export function pageTurn(page: number, top: number, total: number, dir: 1 | -1): number | undefined {
  if (total < 1) return undefined;
  if (dir > 0) return page < total ? page + 1 : undefined;
  if (top > 0.02) return page;
  return page > 1 ? page - 1 : undefined;
}
