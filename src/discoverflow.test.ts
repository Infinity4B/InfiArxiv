import { describe, expect, it } from "vitest";
import { addedText, afterAdd, fetchStatus, libraryId, readLabel, syntaxHints, toggleLabel } from "./discoverflow";

describe("libraryId", () => {
  it("keeps new-style IDs", () => {
    expect(libraryId("2401.01234")).toBe("2401.01234");
  });

  it("replaces the slash of old-style IDs", () => {
    expect(libraryId("hep-th/9901001")).toBe("hep-th_9901001");
  });
});

describe("labels", () => {
  it("says 继续阅读 only for a paper in the library", () => {
    expect(readLabel(true)).toBe("继续阅读");
    expect(readLabel(false)).toBe("阅读");
  });

  it("offers to collapse an expanded abstract", () => {
    expect(toggleLabel(false)).toBe("展开摘要");
    expect(toggleLabel(true)).toBe("收起");
  });
});

describe("afterAdd", () => {
  it("opens the paper while the discover view is shown", () => {
    expect(afterAdd(null)).toBe("open");
  });

  it("leaves the paper being read open", () => {
    expect(afterAdd("2312.00001")).toBe("toast");
  });
});

describe("addedText", () => {
  it("tells a new paper from one already there", () => {
    expect(addedText("Attention", true)).toBe("已加入文献库：Attention");
    expect(addedText("Attention", false)).toBe("已在文献库中：Attention");
  });

  it("shortens a long title", () => {
    const t = addedText("x".repeat(60), true);
    expect(t).toBe(`已加入文献库：${"x".repeat(40)}…`);
  });
});

describe("fetchStatus", () => {
  it("says when a search found nothing", () => {
    expect(fetchStatus(0, 0, 0)).toEqual({ kind: "empty" });
  });

  it("offers more while some are left", () => {
    expect(fetchStatus(25, 100, 25)).toEqual({ kind: "more", shown: 25, total: 100 });
  });

  it("gives the count once all are shown", () => {
    expect(fetchStatus(100, 100, 25)).toEqual({ kind: "all", total: 100 });
    expect(fetchStatus(1, 1, 1)).toEqual({ kind: "all", total: 1 });
  });

  it("reports an error, for the first page or a later one", () => {
    expect(fetchStatus(0, 0, 0, "timeout")).toEqual({ kind: "error", message: "timeout" });
    expect(fetchStatus(25, 100, 0, "timeout")).toEqual({ kind: "error", message: "timeout" });
  });

  it("stops at a later page that brings nothing, rather than asking again on every scroll", () => {
    expect(fetchStatus(25, 100, 0).kind).toBe("error");
  });
});

describe("syntaxHints", () => {
  it("covers the fields the search passes to arXiv as they are", () => {
    const all = syntaxHints.map(([q]) => q).join(" ");
    for (const f of ["ti:", "au:", "abs:", "cat:", "AND"]) expect(all).toContain(f);
  });
});
