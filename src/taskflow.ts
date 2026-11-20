// What the app tells of translation tasks, apart from the page: the toast
// a task gets as it ends, the badge of the tasks button, and the prompt to
// go on with the tasks the last quit interrupted.

import type { Task } from "./mygo";
import type { ToastKind } from "./toastflow";

/** TaskNotice is the toast of a task that has just ended, with what its
 * button does: open the paper, or show the translation's log. */
export interface TaskNotice {
  kind: ToastKind;
  message: string;
  action: "open" | "log" | null;
}

/** taskNotice is what to tell as a task goes from prev to t, or null:
 * only a change of status that ends it, never its progress. title is the
 * paper's title as text, usage what the translation took ("" if unknown). */
export function taskNotice(prev: Pick<Task, "status"> | undefined, t: Pick<Task, "status" | "message">, title: string, usage = ""): TaskNotice | null {
  if (!prev || prev.status === t.status) return null;
  const tail = usage ? `\n${usage}` : "";
  switch (t.status) {
    case "completed":
      return { kind: "success", message: `翻译完成：${title}${tail}`, action: "open" };
    case "review":
      return { kind: "info", message: `翻译完成（需检查）：${title}\n${t.message}${tail}`, action: "open" };
    case "failed":
      return { kind: "error", message: `翻译失败：${title}\n${t.message}`, action: "log" };
  }
  return null;
}

/** TasksBadge is what the tasks button shows: how many tasks are under
 * way, and whether any were interrupted and wait to go on. */
export interface TasksBadge {
  active: number;
  interrupted: number;
  /** shown is whether there is a badge at all. */
  shown: boolean;
  /** text is the badge's text: the active count, or "" for a plain dot,
   * as for interrupted tasks alone. */
  text: string;
  /** warn marks interrupted tasks, with or without active ones. */
  warn: boolean;
  /** title is the button's tooltip. */
  title: string;
}

export function tasksBadge(list: readonly Pick<Task, "status">[]): TasksBadge {
  let active = 0;
  let interrupted = 0;
  for (const t of list) {
    if (t.status === "queued" || t.status === "preparing" || t.status === "running") active++;
    else if (t.status === "interrupted") interrupted++;
  }
  const parts = ["翻译任务"];
  if (active) parts.push(`${active} 个进行中`);
  if (interrupted) parts.push(`${interrupted} 个被中断`);
  return {
    active,
    interrupted,
    shown: active + interrupted > 0,
    text: active ? String(active) : "",
    warn: interrupted > 0,
    title: parts.join(" · "),
  };
}

/** interruptedText is the prompt at start for n interrupted tasks, or ""
 * for none. */
export function interruptedText(n: number): string {
  return n > 0 ? `有 ${n} 个翻译被中断` : "";
}
