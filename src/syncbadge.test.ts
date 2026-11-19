import { describe, expect, it } from "vitest";
import type { SyncInfo } from "./mygo";
import { syncClick, syncIndicator } from "./syncbadge";

const info = (over: Partial<SyncInfo> = {}): SyncInfo => ({
  running: false,
  done: 0,
  total: 0,
  file: "",
  lastSync: "",
  lastError: "",
  lastErrorAt: "",
  summary: "",
  changed: 0,
  quitting: false,
  ...over,
});
const rel = (iso: string) => `rel(${iso})`;
const abs = (iso: string) => `abs(${iso})`;
const show = (enabled: boolean, i: SyncInfo | null) => syncIndicator(enabled, i, rel, abs);

describe("syncIndicator", () => {
  it("is hidden while syncing is off, whatever the status", () => {
    expect(show(false, null).visible).toBe(false);
    expect(show(false, info({ lastError: "x" })).visible).toBe(false);
    expect(show(false, info({ running: true })).visible).toBe(false);
  });

  it("shows before the status is known", () => {
    const s = show(true, null);
    expect(s.visible).toBe(true);
    expect(s.state).toBe("never");
  });

  it("says no sync has happened yet", () => {
    const s = show(true, info());
    expect(s).toMatchObject({ visible: true, state: "never", text: "尚未同步" });
    expect(s.title).toContain("还没有同步过");
  });

  it("shows the time and result of the last sync", () => {
    const s = show(true, info({ lastSync: "T1", summary: "文库已是最新" }));
    expect(s.state).toBe("idle");
    expect(s.text).toBe("已同步 · rel(T1)");
    expect(s.title).toContain("上次同步：rel(T1)（abs(T1)）");
    expect(s.title).toContain("文库已是最新");
  });

  it("shows progress while syncing, and wins over an old failure", () => {
    const s = show(true, info({ running: true, done: 3, total: 10, file: "a.pdf", lastError: "old" }));
    expect(s.state).toBe("running");
    expect(s.text).toBe("正在同步 3/10");
    expect(s.title).toContain("3 / 10");
    expect(s.title).toContain("a.pdf");
    expect(show(true, info({ running: true })).text).toBe("正在同步…");
  });

  it("turns to failure with the reason, even if an earlier sync went well", () => {
    const s = show(true, info({ lastSync: "T1", lastError: "401 Unauthorized", lastErrorAt: "T2" }));
    expect(s.state).toBe("error");
    expect(s.text).toBe("同步失败");
    expect(s.title).toContain("401 Unauthorized");
    expect(s.title).toContain("rel(T2)");
    expect(s.title).toContain("设置");
  });

  it("copes with a failure that has no time", () => {
    expect(show(true, info({ lastError: "boom" })).title).toBe("同步失败：boom\n点击打开同步设置");
  });
});

describe("syncClick", () => {
  it("syncs from rest, opens the settings after a failure, waits while running", () => {
    expect(syncClick("idle")).toBe("sync");
    expect(syncClick("never")).toBe("sync");
    expect(syncClick("error")).toBe("settings");
    expect(syncClick("running")).toBe("none");
  });
});
