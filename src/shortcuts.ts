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
import { formatAriaShortcut, formatShortcut, isMac } from "./platform";
import { isIME } from "./ui";

export type Command =
  | "quickOpen"
  | "closeTab"
  | "reopenTab"
  | "prevTab"
  | "nextTab"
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
  "quickOpen",
  "closeTab",
  "reopenTab",
  "prevTab",
  "nextTab",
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
  /** Whether the primary command modifier is held (⌘ on macOS, Ctrl on Windows/Linux). */
  mod: boolean;
  alt?: boolean;
  shift?: boolean;
  /** The shortcut as the menu shows it, for tooltips (resolved dynamically by platform). */
  readonly label: string;
  /** The shortcut as aria-keyshortcuts writes it (resolved dynamically by platform). */
  readonly aria: string;
}

function shortcut(spec: { key: string; mod: boolean; alt?: boolean; shift?: boolean }): Shortcut {
  return {
    ...spec,
    get label() {
      return formatShortcut(spec);
    },
    get aria() {
      return formatAriaShortcut(spec);
    },
  };
}

/** SHORTCUTS are the commands' keys, those of their menu items. */
export const SHORTCUTS: Partial<Record<Command, Shortcut>> = {
  quickOpen: shortcut({ key: "p", mod: true }),
  closeTab: shortcut({ key: "w", mod: true }),
  reopenTab: shortcut({ key: "t", mod: true, shift: true }),
  prevTab: shortcut({ key: "[", mod: true, shift: true }),
  nextTab: shortcut({ key: "]", mod: true, shift: true }),
  assistant: shortcut({ key: "a", mod: true, alt: true }),
  notes: shortcut({ key: "n", mod: true, alt: true }),
  search: shortcut({ key: "k", mod: true }),
  viewOriginal: shortcut({ key: "1", mod: true, alt: true }),
  viewTranslated: shortcut({ key: "2", mod: true, alt: true }),
  viewSplit: shortcut({ key: "3", mod: true, alt: true }),
  viewHover: shortcut({ key: "4", mod: true, alt: true }),
  find: shortcut({ key: "f", mod: true }),
  findNext: shortcut({ key: "g", mod: true }),
  findPrevious: shortcut({ key: "g", mod: true, shift: true }),
  back: shortcut({ key: "[", mod: true }),
  forward: shortcut({ key: "]", mod: true }),
  previousPage: shortcut({ key: "PageUp", mod: false }),
  nextPage: shortcut({ key: "PageDown", mod: false }),
  translate: shortcut({ key: "t", mod: true }),
  newChat: shortcut({ key: "n", mod: true }),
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
 * isPrimaryMod reports whether e carries the platform's primary shortcut
 * modifier:
 * - macOS: ⌘, or Ctrl outside text fields (so macOS Emacs caret keys ⌃F/⌃N/⌃K
 *   keep working inside inputs).
 * - Windows / Linux: Ctrl without Meta, including inside text fields (app
 *   commands do not overlap standard editing shortcuts Ctrl+C/V/X/A/Z).
 */
function isPrimaryMod(e: Pick<ShortcutEvent, "metaKey" | "ctrlKey">, editable: boolean): boolean {
  if (isMac()) return e.metaKey || (e.ctrlKey && !editable);
  return e.ctrlKey && !e.metaKey;
}

/**
 * shortcutKey says which command a key event is the shortcut of, and what
 * to do with it; undefined for other keys, which go on as they would.
 * On macOS Ctrl counts for ⌘ except in a text field, where macOS's ctrl keys
 * move the caret (⌃F, ⌃N, ⌃K, ⌃T); on Windows/Linux Ctrl is the primary
 * modifier everywhere (including inside text fields). A command's key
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
  const mod = isPrimaryMod(e, editable);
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

/** tabNumberKey recognizes ⌘1…⌘9 (Ctrl+1…Ctrl+9 on Windows/Linux) for jumping to the N-th tab (9 = last). */
export function tabNumberKey(e: ShortcutEvent): { index: number; run: boolean; keep: boolean } | undefined {
  const editable = isEditable(e.target);
  const mod = isPrimaryMod(e, editable);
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
