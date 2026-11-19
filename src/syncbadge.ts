// The sync indicator at the foot of the sidebar: what it shows and what a
// click does, from how syncing goes. The page (main.ts) only draws it.
import type { SyncInfo } from "./mygo";

/** SyncState is how the indicator looks: syncing, failed, or at rest with
 * a sync done ("idle") or none yet ("never"). */
export type SyncState = "idle" | "never" | "running" | "error";

export interface SyncIndicator {
  /** visible is false when syncing is off: nothing shows then. */
  visible: boolean;
  state: SyncState;
  /** text is the short label beside the icon; it must fit a narrow sidebar. */
  text: string;
  /** title is the tooltip and the accessible name: the time and result. */
  title: string;
}

const HIDDEN: SyncIndicator = { visible: false, state: "never", text: "", title: "" };

/** syncIndicator tells what the indicator shows. enabled is the sync
 * setting; info is the last status (null before it is known); rel and abs
 * write a time as "3 分钟前" and as a full date. */
export function syncIndicator(
  enabled: boolean,
  info: SyncInfo | null,
  rel: (iso: string) => string,
  abs: (iso: string) => string = (iso) => iso,
): SyncIndicator {
  if (!enabled) return HIDDEN;
  if (!info) return { visible: true, state: "never", text: "同步", title: "同步文库\n点击立即同步" };
  const when = (iso: string) => `${rel(iso)}（${abs(iso)}）`;
  if (info.running) {
    const progress = info.total ? ` ${info.done} / ${info.total}` : "";
    const file = info.total && info.file ? ` · ${info.file}` : "";
    return {
      visible: true,
      state: "running",
      text: info.total ? `正在同步 ${info.done}/${info.total}` : "正在同步…",
      title: `正在同步…${progress}${file}`,
    };
  }
  if (info.lastError) {
    const at = info.lastErrorAt ? `${when(info.lastErrorAt)} ` : "";
    return {
      visible: true,
      state: "error",
      text: "同步失败",
      title: `${at}同步失败：${info.lastError}\n点击打开同步设置`,
    };
  }
  if (info.lastSync) {
    const done = info.summary ? ` · ${info.summary}` : "";
    return {
      visible: true,
      state: "idle",
      text: `已同步 · ${rel(info.lastSync)}`,
      title: `上次同步：${when(info.lastSync)}${done}\n点击立即同步`,
    };
  }
  return { visible: true, state: "never", text: "尚未同步", title: "还没有同步过\n点击立即同步" };
}

/** syncClick is what a click on the indicator does: sync now; show why a
 * sync failed, in the settings; or nothing while one runs. */
export function syncClick(state: SyncState): "sync" | "settings" | "none" {
  if (state === "running") return "none";
  return state === "error" ? "settings" : "sync";
}
