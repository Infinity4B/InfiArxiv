// The library list's keyboard and the placing of a category dragged among
// the others: the decisions, kept apart from the page so they can be tested.

import { isIME } from "./ui";

type ListKeyEvent = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "isComposing" | "keyCode">;

/** What a key does to the focused row of a list of papers. */
export type ListAction = { move: number } | "open" | "menu" | "delete";

/**
 * listAction says what a key pressed on row current of a list of n rows
 * does: ↑ and ↓ move to the previous and next row, stopping at the ends,
 * Home and End to the first and last; Enter and Space open the paper; the
 * context-menu key and Shift+F10 open its menu; Delete and ⌘⌫ ask to
 * delete it, as in the Finder. It is undefined for other keys, which go on
 * as usual.
 */
export function listAction(e: ListKeyEvent, current: number, n: number): ListAction | undefined {
  if (isIME(e) || n === 0) return undefined;
  const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
  if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)) return "menu";
  if (e.key === "Backspace" && e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey) return "delete";
  if (!plain) return undefined;
  const last = n - 1;
  const at = Math.min(Math.max(current, 0), last);
  switch (e.key) {
    case "ArrowDown":
      return { move: current < 0 ? 0 : Math.min(at + 1, last) };
    case "ArrowUp":
      return { move: current < 0 ? last : Math.max(at - 1, 0) };
    case "Home":
      return { move: 0 };
    case "End":
      return { move: last };
    case "Enter":
    case " ":
      return "open";
    case "Delete":
      return "delete";
    default:
      return undefined;
  }
}

/**
 * rovingRow is the row of a list drawn again, ids in their new order, that
 * takes the list's one tab stop: the row that had it, by its paper, while
 * it is still there; else the one that came after it, at its old index
 * (or the last, as when the last row went); else the open paper's row;
 * else the first. It is -1 for an empty list.
 */
export function rovingRow(ids: readonly string[], had: string | null, hadIndex: number, open: string | null): number {
  if (ids.length === 0) return -1;
  if (had !== null) {
    const i = ids.indexOf(had);
    if (i >= 0) return i;
    if (hadIndex >= 0) return Math.min(hadIndex, ids.length - 1);
  }
  const o = open === null ? -1 : ids.indexOf(open);
  return o >= 0 ? o : 0;
}

/**
 * placeCategory is the categories, list, with moved put just before target,
 * or just after it when after is set: where a category dropped on the top
 * or bottom half of another goes. It is null when that leaves the order as
 * it is, so no insertion line is shown.
 */
export function placeCategory(list: readonly string[], moved: string, target: string, after: boolean): string[] | null {
  if (moved === target || !list.includes(moved) || !list.includes(target)) return null;
  const out = list.filter((c) => c !== moved);
  out.splice(out.indexOf(target) + (after ? 1 : 0), 0, moved);
  return out.every((c, i) => c === list[i]) ? null : out;
}
