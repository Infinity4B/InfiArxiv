import { describe, expect, it } from "vitest";
import { interruptedText, taskNotice, tasksBadge } from "./taskflow";

describe("taskNotice", () => {
  const done = { status: "completed", message: "已完成 40 段，共 8 个请求" };

  it("tells of a task that completes, with what it took", () => {
    expect(taskNotice({ status: "running" }, done, "Paper A", "1.2万 tokens")).toEqual({
      kind: "success",
      message: "翻译完成：Paper A\n1.2万 tokens",
      action: "open",
    });
    expect(taskNotice({ status: "running" }, done, "Paper A")?.message).toBe("翻译完成：Paper A");
  });

  it("tells of one left to check, with why", () => {
    const n = taskNotice({ status: "running" }, { status: "review", message: "3 段未能翻译，已保留原文" }, "Paper A");
    expect(n).toEqual({ kind: "info", message: "翻译完成（需检查）：Paper A\n3 段未能翻译，已保留原文", action: "open" });
  });

  it("tells of a failure with the error, offering the log", () => {
    const n = taskNotice({ status: "running" }, { status: "failed", message: "401 Unauthorized" }, "Paper A");
    expect(n).toEqual({ kind: "error", message: "翻译失败：Paper A\n401 Unauthorized", action: "log" });
  });

  it("says nothing on progress, on a task first seen, or on other changes", () => {
    expect(taskNotice({ status: "completed" }, done, "Paper A")).toBeNull();
    expect(taskNotice(undefined, done, "Paper A")).toBeNull();
    expect(taskNotice({ status: "queued" }, { status: "running", message: "" }, "Paper A")).toBeNull();
    expect(taskNotice({ status: "running" }, { status: "cancelled", message: "已取消" }, "Paper A")).toBeNull();
    expect(taskNotice({ status: "running" }, { status: "interrupted", message: "" }, "Paper A")).toBeNull();
  });
});

describe("tasksBadge", () => {
  it("shows nothing without active or interrupted tasks", () => {
    const b = tasksBadge([{ status: "completed" }, { status: "failed" }, { status: "cancelled" }]);
    expect(b).toMatchObject({ shown: false, text: "", warn: false, title: "翻译任务" });
  });

  it("counts the active tasks", () => {
    const b = tasksBadge([{ status: "queued" }, { status: "preparing" }, { status: "running" }, { status: "completed" }]);
    expect(b).toMatchObject({ shown: true, active: 3, text: "3", warn: false, title: "翻译任务 · 3 个进行中" });
  });

  it("marks interrupted tasks with a dot of their own", () => {
    expect(tasksBadge([{ status: "interrupted" }, { status: "interrupted" }])).toMatchObject({
      shown: true,
      text: "",
      warn: true,
      title: "翻译任务 · 2 个被中断",
    });
    expect(tasksBadge([{ status: "running" }, { status: "interrupted" }])).toMatchObject({
      shown: true,
      text: "1",
      warn: true,
      title: "翻译任务 · 1 个进行中 · 1 个被中断",
    });
  });
});

describe("interruptedText", () => {
  it("names how many were interrupted", () => {
    expect(interruptedText(0)).toBe("");
    expect(interruptedText(2)).toBe("有 2 个翻译被中断");
  });
});
