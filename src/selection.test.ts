import { describe, expect, it } from "vitest";
import type { LibraryPaper, Task } from "./mygo";
import {
  anchorAt,
  batchTranslateSummary,
  clearSelection,
  decodeDragPapers,
  dragTargets,
  emptySelection,
  encodeDragPapers,
  orderedSelection,
  planBatchTranslate,
  pruneSelection,
  rangeSelect,
  selectAll,
  shiftMoveTarget,
  toggleSelect,
} from "./selection";

const visible = ["a", "b", "c", "d", "e"];

const shiftKey = (k: string, mods: Partial<Record<"shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "isComposing", boolean>> & { keyCode?: number } = {}) => ({
  key: k,
  shiftKey: true,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 0,
  ...mods,
});

function paper(id: string, translations: LibraryPaper["translations"] = []): LibraryPaper {
  return {
    id,
    title: `Paper ${id}`,
    authors: [],
    abstract: "",
    categories: [],
    file: "paper.pdf",
    starred: false,
    addedAt: "2026-01-01T00:00:00Z",
    translations,
  };
}

function task(paperId: string, target: string, status: string): Task {
  return {
    id: `t-${paperId}`,
    paperId,
    title: `Paper ${paperId}`,
    source: "en",
    target,
    status,
    message: "",
    percent: 0,
    model: "m",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("toggleSelect", () => {
  it("adds papers one by one and moves the anchor to the added paper", () => {
    let s = toggleSelect(emptySelection, "b");
    expect([...s.ids]).toEqual(["b"]);
    expect(s.anchor).toBe("b");

    s = toggleSelect(s, "d");
    expect([...s.ids]).toEqual(["b", "d"]);
    expect(s.anchor).toBe("d");
  });

  it("removes a selected paper and clears to emptySelection when the last goes", () => {
    let s = toggleSelect(toggleSelect(emptySelection, "b"), "d");
    s = toggleSelect(s, "d");
    expect([...s.ids]).toEqual(["b"]);
    expect(s.anchor).toBeNull();

    s = toggleSelect(s, "b");
    expect(s).toBe(emptySelection);
    expect(s.ids.size).toBe(0);
    expect(s.anchor).toBeNull();
  });

  it("keeps the anchor when removing a different paper", () => {
    const s1 = toggleSelect(toggleSelect(emptySelection, "a"), "c");
    const s2 = toggleSelect(s1, "a");
    expect([...s2.ids]).toEqual(["c"]);
    expect(s2.anchor).toBe("c");
  });
});

describe("rangeSelect", () => {
  it("selects a forward or backward range from the anchor, keeping the anchor fixed", () => {
    const anchored = anchorAt("b");
    const fwd = rangeSelect(anchored, visible, "d");
    expect([...fwd.ids]).toEqual(["b", "c", "d"]);
    expect(fwd.anchor).toBe("b");

    // Re-aiming Shift-click replaces the range from the same anchor.
    const back = rangeSelect(fwd, visible, "a");
    expect([...back.ids]).toEqual(["a", "b"]);
    expect(back.anchor).toBe("b");
  });

  it("falls back to fallbackAnchor when no anchor is set, or to target alone", () => {
    const fromOpen = rangeSelect(emptySelection, visible, "d", "b");
    expect([...fromOpen.ids]).toEqual(["b", "c", "d"]);
    expect(fromOpen.anchor).toBe("b");

    const single = rangeSelect(emptySelection, visible, "c", null);
    expect([...single.ids]).toEqual(["c"]);
    expect(single.anchor).toBe("c");

    const missingFallback = rangeSelect(emptySelection, visible, "c", "missing");
    expect([...missingFallback.ids]).toEqual(["c"]);
    expect(missingFallback.anchor).toBe("c");
  });

  it("unions the range with existing selection when additive (⌘⇧-click)", () => {
    let s = toggleSelect(emptySelection, "a");
    s = toggleSelect(s, "c");
    s = rangeSelect(s, visible, "e", null, true);
    expect(orderedSelection(s, visible)).toEqual(["a", "c", "d", "e"]);
    expect(s.anchor).toBe("c");
  });

  it("is a no-op when target is not in the visible list", () => {
    const s = toggleSelect(emptySelection, "a");
    expect(rangeSelect(s, visible, "z")).toBe(s);
  });
});

describe("clearSelection, selectAll, pruneSelection", () => {
  it("clears everything", () => {
    expect(clearSelection()).toBe(emptySelection);
    expect(anchorAt(null)).toBe(emptySelection);
    expect(anchorAt("b").ids.size).toBe(0);
    expect(anchorAt("b").anchor).toBe("b");
  });

  it("selects all visible papers", () => {
    const s = selectAll(anchorAt("c"), visible);
    expect(orderedSelection(s, visible)).toEqual(visible);
    expect(s.anchor).toBe("c");

    expect(selectAll(s, [])).toBe(emptySelection);
  });

  it("prunes hidden or deleted IDs and preserves identity when nothing changed", () => {
    const s = rangeSelect(anchorAt("b"), visible, "d");
    expect(pruneSelection(s, visible)).toBe(s);

    const pruned = pruneSelection(s, ["a", "c", "e"]);
    expect([...pruned.ids]).toEqual(["c"]);
    expect(pruned.anchor).toBeNull();

    expect(pruneSelection(s, ["a", "e"])).toBe(emptySelection);
  });
});

describe("dragTargets and drag encoding", () => {
  it("drags all selected papers in visible order when dragging a selected row", () => {
    let s = toggleSelect(emptySelection, "d");
    s = toggleSelect(s, "a");
    s = toggleSelect(s, "c");
    expect(dragTargets(s, visible, "c")).toEqual(["a", "c", "d"]);
  });

  it("drags only the grabbed row when dragging an unselected row or a single selection", () => {
    const multi = rangeSelect(anchorAt("a"), visible, "c");
    expect(dragTargets(multi, visible, "e")).toEqual(["e"]);

    const single = toggleSelect(emptySelection, "b");
    expect(dragTargets(single, visible, "b")).toEqual(["b"]);
  });

  it("round-trips single and multiple IDs, deduplicating on decode", () => {
    expect(encodeDragPapers([])).toBe("");
    expect(encodeDragPapers(["p1"])).toBe("p1");
    expect(decodeDragPapers("p1")).toEqual(["p1"]);

    const encoded = encodeDragPapers(["p1", "p2", "p3"]);
    expect(decodeDragPapers(encoded)).toEqual(["p1", "p2", "p3"]);
    expect(decodeDragPapers('["p1","p2","p1",""]')).toEqual(["p1", "p2"]);
    expect(decodeDragPapers("")).toEqual([]);
    expect(decodeDragPapers("[not-json")).toEqual(["[not-json"]);
  });
});

describe("shiftMoveTarget", () => {
  it("moves with Shift+Arrow, Shift+Home and Shift+End", () => {
    expect(shiftMoveTarget(shiftKey("ArrowDown"), 1, 4)).toBe(2);
    expect(shiftMoveTarget(shiftKey("ArrowDown"), 3, 4)).toBe(3);
    expect(shiftMoveTarget(shiftKey("ArrowUp"), 1, 4)).toBe(0);
    expect(shiftMoveTarget(shiftKey("ArrowUp"), 0, 4)).toBe(0);
    expect(shiftMoveTarget(shiftKey("Home"), 2, 4)).toBe(0);
    expect(shiftMoveTarget(shiftKey("End"), 0, 4)).toBe(3);
    expect(shiftMoveTarget(shiftKey("ArrowDown"), -1, 4)).toBe(0);
    expect(shiftMoveTarget(shiftKey("ArrowUp"), -1, 4)).toBe(3);
  });

  it("ignores non-shift, extra modifiers, IME, and empty lists", () => {
    expect(shiftMoveTarget(shiftKey("ArrowDown", { shiftKey: false }), 0, 4)).toBeUndefined();
    expect(shiftMoveTarget(shiftKey("ArrowDown", { metaKey: true }), 0, 4)).toBeUndefined();
    expect(shiftMoveTarget(shiftKey("ArrowDown", { isComposing: true }), 0, 4)).toBeUndefined();
    expect(shiftMoveTarget(shiftKey("ArrowDown", { keyCode: 229 }), 0, 4)).toBeUndefined();
    expect(shiftMoveTarget(shiftKey("ArrowDown"), 0, 0)).toBeUndefined();
  });
});

describe("planBatchTranslate and batchTranslateSummary", () => {
  it("classifies fresh, partial/review, done, and active papers in order", () => {
    const pFresh = paper("1");
    const pPartial = paper("2", [{ language: "zh-Hans", partial: true, review: false, message: "", model: "m", createdAt: "" }]);
    const pReview = paper("3", [{ language: "zh-Hans", partial: false, review: true, message: "missing", model: "m", createdAt: "" }]);
    const pDone = paper("4", [{ language: "zh-Hans", partial: false, review: false, message: "", model: "m", createdAt: "" }]);
    const pActive = paper("5");
    const pOtherLang = paper("6", [{ language: "ja", partial: false, review: false, message: "", model: "m", createdAt: "" }]);

    const plan = planBatchTranslate(
      [pFresh, pPartial, pReview, pDone, pActive, pOtherLang],
      "zh-Hans",
      [task("5", "zh-Hans", "queued"), task("1", "ja", "running"), task("2", "zh-Hans", "failed")],
    );

    expect(plan.todo.map((x) => [x.paper.id, x.mode])).toEqual([
      ["1", "start"],
      ["2", "resume"],
      ["3", "resume"],
      ["6", "start"],
    ]);
    expect(plan.done.map((p) => p.id)).toEqual(["4"]);
    expect(plan.active.map((p) => p.id)).toEqual(["5"]);
  });

  it("summarizes queued, skipped, and failed counts", () => {
    expect(batchTranslateSummary({ queued: 3, skippedDone: 0, skippedActive: 0, failed: 0 })).toEqual({
      message: "已将 3 篇论文加入翻译队列",
      kind: "success",
    });
    expect(batchTranslateSummary({ queued: 2, skippedDone: 1, skippedActive: 1, failed: 0 })).toEqual({
      message: "已将 2 篇论文加入翻译队列（跳过 1 篇已有译文，1 篇已在队列中）",
      kind: "success",
    });
    expect(batchTranslateSummary({ queued: 2, skippedDone: 0, skippedActive: 0, failed: 1 })).toEqual({
      message: "已将 2 篇论文加入翻译队列（1 篇失败）",
      kind: "info",
    });
    expect(batchTranslateSummary({ queued: 0, skippedDone: 0, skippedActive: 0, failed: 2, firstError: "无段落" })).toEqual({
      message: "2 篇论文加入翻译队列失败：无段落",
      kind: "error",
    });
    expect(batchTranslateSummary({ queued: 0, skippedDone: 0, skippedActive: 0, failed: 0 })).toBeNull();
  });
});
