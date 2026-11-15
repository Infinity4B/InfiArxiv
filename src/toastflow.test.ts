import { describe, expect, it } from "vitest";
import { Countdown, countText, MAX_TOASTS, quitSyncText, ToastStack, toastLife } from "./toastflow";

describe("toastLife", () => {
  it("keeps errors until closed, whatever time is asked", () => {
    expect(toastLife("error", 6000)).toBe(Infinity);
    expect(toastLife("error", 1500)).toBe(Infinity);
  });

  it("gives the rest the time asked, or until closed for none", () => {
    expect(toastLife("info", 3200)).toBe(3200);
    expect(toastLife("success", 1500)).toBe(1500);
    expect(toastLife("info", Infinity)).toBe(Infinity);
    expect(toastLife("info", 0)).toBe(Infinity);
  });
});

describe("Countdown", () => {
  it("counts down from when it starts", () => {
    const c = new Countdown(3000);
    expect(c.start(1000)).toBe(3000);
    expect(c.remaining(2000)).toBe(2000);
    expect(c.remaining(5000)).toBe(0);
  });

  it("keeps the time left while paused, and goes on from it", () => {
    const c = new Countdown(3000);
    c.start(0);
    c.pause(1200);
    expect(c.running).toBe(false);
    // However long the pointer stays, nothing is lost.
    expect(c.remaining(60_000)).toBe(1800);
    expect(c.start(60_000)).toBe(1800);
    expect(c.remaining(61_000)).toBe(800);
  });

  it("ignores a pause while paused and a start while running", () => {
    const c = new Countdown(1000);
    c.start(0);
    expect(c.start(400)).toBe(600);
    c.pause(500);
    c.pause(900);
    expect(c.remaining(900)).toBe(500);
  });

  it("sets the time anew on reset, counting on if it was", () => {
    const c = new Countdown(3000);
    c.start(0);
    expect(c.reset(5000, 2000)).toBe(5000);
    expect(c.remaining(3000)).toBe(4000);
    c.pause(3000);
    expect(c.reset(2000, 9000)).toBe(2000);
    expect(c.remaining(20_000)).toBe(2000);
  });

  it("never ends when the time is Infinity", () => {
    const c = new Countdown(Infinity);
    c.start(0);
    expect(c.remaining(1e12)).toBe(Infinity);
  });
});

describe("ToastStack", () => {
  it("folds a repeated message into the one showing", () => {
    const s = new ToastStack();
    const a = s.add("error", "翻译失败：网络错误");
    const b = s.add("error", "翻译失败：网络错误");
    expect(b.folded).toBe(true);
    expect(b.entry).toBe(a.entry);
    expect(b.entry.count).toBe(2);
    expect(s.entries).toHaveLength(1);
  });

  it("does not fold different kinds, different messages or toasts with an action", () => {
    const s = new ToastStack();
    s.add("info", "已复制");
    expect(s.add("success", "已复制").folded).toBe(false);
    expect(s.add("success", "已保存").folded).toBe(false);
    s.add("success", "已加入", false);
    expect(s.add("success", "已加入", false).folded).toBe(false);
    expect(s.add("success", "已加入").folded).toBe(false);
  });

  it("shows at most MAX_TOASTS, evicting the oldest", () => {
    const s = new ToastStack();
    const ids = Array.from({ length: MAX_TOASTS }, (_, i) => s.add("info", `m${i}`).entry.id);
    const r = s.add("info", "new");
    expect(r.evicted.map((e) => e.id)).toEqual([ids[0]]);
    expect(s.entries).toHaveLength(MAX_TOASTS);
    expect(s.entries.at(-1)).toBe(r.entry);
  });

  it("evicts errors last, and the new one never", () => {
    const s = new ToastStack(3);
    const e1 = s.add("error", "e1").entry;
    const e2 = s.add("error", "e2").entry;
    const i1 = s.add("info", "i1").entry;
    expect(s.add("error", "e3").evicted).toEqual([i1]);
    expect(s.add("info", "i2").evicted).toEqual([e1]);
    expect(s.has(e2.id)).toBe(true);
  });

  it("goes when every caller has dismissed it", () => {
    const s = new ToastStack();
    const { entry } = s.add("info", "正在生成 PDF…");
    s.add("info", "正在生成 PDF…");
    expect(s.release(entry.id)).toBe(false);
    expect(entry.count).toBe(1);
    expect(s.release(entry.id)).toBe(true);
    expect(s.has(entry.id)).toBe(false);
    expect(s.release(entry.id)).toBe(false);
  });

  it("starts anew after one was removed", () => {
    const s = new ToastStack();
    const a = s.add("error", "x").entry;
    s.remove(a.id);
    const b = s.add("error", "x");
    expect(b.folded).toBe(false);
    expect(b.entry.id).not.toBe(a.id);
  });
});

describe("countText", () => {
  it("shows ×N only for more than one", () => {
    expect(countText(1)).toBe("");
    expect(countText(3)).toBe("×3");
  });
});

describe("quitSyncText", () => {
  it("shows how far the sync got once it is known", () => {
    expect(quitSyncText({ done: 0, total: 0 })).toBe("正在同步文库，完成后退出…");
    expect(quitSyncText({ done: 3, total: 10 })).toBe("正在同步文库，完成后退出… 3 / 10");
  });
});
