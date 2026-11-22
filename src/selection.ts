// Multi-selection state and batch-translation planning for the library list:
// pure logic kept apart from the DOM so every interaction can be tested.

import type { LibraryPaper, Task } from "./mygo";
import { isActive } from "./state";
import type { ToastKind } from "./toastflow";

/** SelectionState holds the library's multi-selection: the selected paper
 * IDs, and the anchor paper from which Shift-click extends a range. */
export interface SelectionState {
  readonly ids: ReadonlySet<string>;
  readonly anchor: string | null;
}

/** emptySelection has no selected papers and no range anchor. */
export const emptySelection: SelectionState = { ids: new Set(), anchor: null };

/** clearSelection drops every selected paper and the range anchor. */
export function clearSelection(): SelectionState {
  return emptySelection;
}

/** anchorAt clears the multi-selection while keeping id as the anchor for a
 * following Shift-click (as after a plain click or opening a paper). */
export function anchorAt(id: string | null): SelectionState {
  return id === null ? emptySelection : { ids: new Set(), anchor: id };
}

/** toggleSelect adds id when absent or removes it when present (⌘-click). */
export function toggleSelect(state: SelectionState, id: string): SelectionState {
  const ids = new Set(state.ids);
  if (ids.has(id)) {
    ids.delete(id);
    if (ids.size === 0) return emptySelection;
    return { ids, anchor: state.anchor === id ? null : state.anchor };
  }
  ids.add(id);
  return { ids, anchor: id };
}

/**
 * rangeSelect selects every visible paper between the anchor and target
 * inclusive (⇧-click). With additive set (⌘⇧-click), the range is added to
 * the existing selection; otherwise it replaces it. If the stored anchor is
 * absent from visible, fallbackAnchor is tried before starting at target.
 */
export function rangeSelect(
  state: SelectionState,
  visible: readonly string[],
  target: string,
  fallbackAnchor: string | null = null,
  additive = false,
): SelectionState {
  const ti = visible.indexOf(target);
  if (ti < 0) return state;
  let anchor = state.anchor !== null && visible.includes(state.anchor) ? state.anchor : null;
  if (anchor === null && fallbackAnchor !== null && visible.includes(fallbackAnchor)) anchor = fallbackAnchor;
  if (anchor === null) anchor = target;
  const ai = visible.indexOf(anchor);
  const lo = Math.min(ai, ti);
  const hi = Math.max(ai, ti);
  const ids = additive ? new Set(state.ids) : new Set<string>();
  for (let i = lo; i <= hi; i++) ids.add(visible[i]!);
  return { ids, anchor };
}

/** selectAll selects every visible paper, keeping the current anchor if visible. */
export function selectAll(state: SelectionState, visible: readonly string[]): SelectionState {
  if (visible.length === 0) return emptySelection;
  const anchor = state.anchor !== null && visible.includes(state.anchor) ? state.anchor : visible[0]!;
  return { ids: new Set(visible), anchor };
}

/** pruneSelection drops any selected IDs (and anchor) no longer in visible,
 * so batch actions never touch hidden or deleted papers. */
export function pruneSelection(state: SelectionState, visible: readonly string[]): SelectionState {
  if (state.ids.size === 0 && state.anchor === null) return state;
  const shown = new Set(visible);
  let changed = false;
  const ids = new Set<string>();
  for (const id of state.ids) {
    if (shown.has(id)) ids.add(id);
    else changed = true;
  }
  const anchor = state.anchor !== null && shown.has(state.anchor) ? state.anchor : null;
  if (anchor !== state.anchor) changed = true;
  if (!changed) return state;
  return ids.size === 0 && anchor === null ? emptySelection : { ids, anchor };
}

/** orderedSelection returns the selected IDs in their visible list order. */
export function orderedSelection(state: SelectionState, visible: readonly string[]): string[] {
  if (state.ids.size === 0) return [];
  return visible.filter((id) => state.ids.has(id));
}

/** dragTargets returns the paper IDs carried when dragging paperId: the whole
 * selection in visible order if paperId is part of a multi-selection, else
 * just [paperId]. */
export function dragTargets(state: SelectionState, visible: readonly string[], paperId: string): string[] {
  if (state.ids.size > 1 && state.ids.has(paperId)) return orderedSelection(state, visible);
  return [paperId];
}

/** encodeDragPapers serializes one or more paper IDs for dataTransfer. */
export function encodeDragPapers(ids: readonly string[]): string {
  if (ids.length === 0) return "";
  return ids.length === 1 ? ids[0]! : JSON.stringify(ids);
}

/** decodeDragPapers reads paper IDs serialized by encodeDragPapers, accepting
 * both a single plain ID and a JSON array of IDs (deduplicated, in order). */
export function decodeDragPapers(raw: string): string[] {
  if (!raw) return [];
  if (raw.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of parsed) {
          if (typeof item === "string" && item && !seen.has(item)) {
            seen.add(item);
            out.push(item);
          }
        }
        return out;
      }
    } catch {
      // Fall through to treating raw as a single ID.
    }
  }
  return [raw];
}

type ShiftKeyEvent = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "isComposing" | "keyCode">;

/** shiftMoveTarget returns the row index Shift+Arrow / Shift+Home / Shift+End
 * extends selection to from current in a list of n rows, or undefined. */
export function shiftMoveTarget(e: ShiftKeyEvent, current: number, n: number): number | undefined {
  if (e.isComposing || e.keyCode === 229 || n === 0) return undefined;
  if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return undefined;
  const last = n - 1;
  const at = Math.min(Math.max(current, 0), last);
  switch (e.key) {
    case "ArrowDown":
      return current < 0 ? 0 : Math.min(at + 1, last);
    case "ArrowUp":
      return current < 0 ? last : Math.max(at - 1, 0);
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return undefined;
  }
}

export interface BatchTranslateItem {
  paper: LibraryPaper;
  mode: "start" | "resume";
}

export interface BatchTranslatePlan {
  /** Papers to queue now, in display order. */
  todo: BatchTranslateItem[];
  /** Papers already completely translated into the target language. */
  done: LibraryPaper[];
  /** Papers already queued or translating into the target language. */
  active: LibraryPaper[];
}

/**
 * planBatchTranslate splits selected papers into those that need translation
 * (fresh start, or resume for partial/review translations), those already
 * completely translated in target, and those already active in the queue.
 */
export function planBatchTranslate(
  selected: readonly LibraryPaper[],
  target: string,
  allTasks: readonly Task[],
): BatchTranslatePlan {
  const activeIds = new Set(allTasks.filter((t) => t.target === target && isActive(t)).map((t) => t.paperId));
  const todo: BatchTranslateItem[] = [];
  const done: LibraryPaper[] = [];
  const active: LibraryPaper[] = [];
  for (const paper of selected) {
    if (activeIds.has(paper.id)) {
      active.push(paper);
      continue;
    }
    const tr = paper.translations.find((t) => t.language === target);
    if (!tr) {
      todo.push({ paper, mode: "start" });
    } else if (tr.partial || tr.review) {
      todo.push({ paper, mode: "resume" });
    } else {
      done.push(paper);
    }
  }
  return { todo, done, active };
}

export interface BatchTranslateCounts {
  queued: number;
  skippedDone: number;
  skippedActive: number;
  failed: number;
  firstError?: string;
}

/** batchTranslateSummary words the outcome of queueing a batch of papers for
 * translation into one toast, or null when nothing happened. */
export function batchTranslateSummary(c: BatchTranslateCounts): { message: string; kind: ToastKind } | null {
  const notes: string[] = [];
  if (c.skippedDone > 0) notes.push(`跳过 ${c.skippedDone} 篇已有译文`);
  if (c.skippedActive > 0) notes.push(`${c.skippedActive} 篇已在队列中`);
  if (c.failed > 0) notes.push(`${c.failed} 篇失败`);
  if (c.queued > 0) {
    const suffix = notes.length ? `（${notes.join("，")}）` : "";
    return {
      message: `已将 ${c.queued} 篇论文加入翻译队列${suffix}`,
      kind: c.failed > 0 ? "info" : "success",
    };
  }
  if (c.failed > 0) {
    const detail = c.firstError ? `：${c.firstError}` : "";
    return {
      message: c.failed === 1 ? `加入翻译队列失败${detail}` : `${c.failed} 篇论文加入翻译队列失败${detail}`,
      kind: "error",
    };
  }
  if (notes.length > 0) {
    return { message: notes.join("，"), kind: "info" };
  }
  return null;
}
