import { describe, expect, it } from "vitest";
import {
  boundingPageBox,
  clientRectsToPageRects,
  clientRectToPageRect,
  formatAnnotationNoteBlock,
  hitTestPageRects,
  mergeLineRects,
  pageRectToViewportRect,
  relocateAnnotationSpan,
  relocateSegmentRange,
  removeAnnotationFromNote,
  upsertAnnotationInNote,
} from "./annotationslogic";

describe("coordinate conversions", () => {
  const pageBox = { left: 100, top: 200, width: 1200, height: 1600, right: 1300, bottom: 1800 };
  const pageSize = { w: 600, h: 800 }; // scale = 2.0

  it("converts client rect to scale-1 page coords and back to viewport coords", () => {
    const pr = clientRectToPageRect({ left: 200, top: 400, right: 500, bottom: 440 }, pageBox, pageSize);
    expect(pr).toEqual([50, 100, 200, 120]);
    expect(pageRectToViewportRect(pr!, 2)).toEqual({ left: 100, top: 200, width: 300, height: 40 });
    expect(pageRectToViewportRect(pr!, 1.5)).toEqual({ left: 75, top: 150, width: 225, height: 30 });
  });

  it("merges fragmented rects on the same line while keeping separate lines apart", () => {
    const merged = mergeLineRects([
      [10, 100, 50, 114],
      [52, 101, 120, 114],
      [10, 120, 90, 134],
    ]);
    expect(merged).toEqual([
      [10, 100, 120, 114],
      [10, 120, 90, 134],
    ]);
    expect(boundingPageBox(merged)).toEqual({ x: 10, y: 100, w: 110, h: 34 });
    expect(hitTestPageRects(merged, 60, 108)).toBe(true);
    expect(hitTestPageRects(merged, 60, 117, 1)).toBe(false);
  });

  it("clamps rects to page bounds and drops zero-area rects", () => {
    const rects = clientRectsToPageRects(
      [
        { left: 50, top: 190, right: 300, bottom: 230 },
        { left: 400, top: 400, right: 400, bottom: 420 },
      ],
      pageBox,
      pageSize,
    );
    expect(rects).toEqual([[0, 0, 100, 15]]);
  });
});

describe("relocateSegmentRange", () => {
  it("keeps exact offsets when text matches", () => {
    const res = relocateSegmentRange("我们提出了一种高效的注意力机制用于长文本。", [7, 15], "高效的注意力机制");
    expect(res).toEqual({ range: [7, 15], relocated: false, stale: false });
  });

  it("handles formula placeholders inside range", () => {
    const res = relocateSegmentRange("复杂度从 \uFFFC 降低到线性。", [0, 9], "复杂度从 O(n^2) 降低");
    expect(res).toEqual({ range: [0, 9], relocated: false, stale: false });
  });

  it("relocates by exact text when offsets shifted after re-translation", () => {
    const res = relocateSegmentRange("在本节中，我们提出了一种高效的注意力机制用于长文本。", [2, 10], "高效的注意力机制");
    expect(res).toEqual({ range: [12, 20], relocated: true, stale: false });
  });

  it("relocates fuzzily when re-translation slightly reworded the span", () => {
    const res = relocateSegmentRange("本文介绍了多头自注意力的线性近似算法。", [0, 8], "多头自注意力近似算法");
    expect(res.relocated).toBe(true);
    expect(res.stale).toBe(false);
    expect(res.range[1]).toBeGreaterThan(res.range[0]);
  });

  it("marks stale instead of dropping when text no longer matches", () => {
    const res = relocateSegmentRange("完全无关的新段落内容。", [2, 8], "高效的注意力机制");
    expect(res).toEqual({ range: [2, 8], relocated: false, stale: true });
  });
});

describe("relocateAnnotationSpan", () => {
  it("uses the saved per-span text for a multi-block selection", () => {
    const quote = "第一段摘录 第二段摘录 第三段摘录";
    const spans = [
      { range: [0, 4], text: "第一段摘录" },
      { range: [0, 4], text: "第二段摘录" },
      { range: [0, 4], text: "第三段摘录" },
    ];
    expect(spans.map((span, i) => relocateAnnotationSpan(span.text!, span, quote, i, spans.length).stale)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("keeps unchanged historical multi-block spans valid without per-span text", () => {
    const quote = "第一段 第二段 第三段";
    const spans = [{ range: [0, 3] }, { range: [0, 3] }, { range: [0, 3] }];
    expect(spans.map((span, i) => relocateAnnotationSpan(["第一段", "第二段", "第三段"][i]!, span, quote, i, spans.length).stale)).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe("notes markdown annotation blocks", () => {
  const ann1 = { id: "a1", page: 3, text: "First line\nSecond line", comment: "重要结论" };
  const ann2 = { id: "a2", page: 5, text: "Another quote", comment: "" };

  it("creates ## 摘录 section and appends formatted blocks with boundary comments", () => {
    const r1 = upsertAnnotationInNote("# 我的笔记\n\n一些想法。", "2306.14048", ann1);
    expect(r1.status).toBe("inserted");
    expect(r1.text).toContain("## 摘录\n\n<!-- annotation:a1 -->");
    expect(r1.text).toContain("> First line\n> Second line\n> — [第 3 页](infiarxiv://paper/2306.14048?page=3&annotation=a1)\n\n重要结论");
    expect(r1.text).toContain("<!-- /annotation:a1 -->");

    // Inserts second block inside ## 摘录 even when another section follows.
    const withTrailing = `${r1.text}\n## 总结\n\n待补充。\n`;
    const r2 = upsertAnnotationInNote(withTrailing, "2306.14048", ann2);
    expect(r2.status).toBe("inserted");
    expect(r2.text.indexOf("<!-- annotation:a2 -->")).toBeLessThan(r2.text.indexOf("## 总结"));
  });

  it("updates untouched block on comment edit, and preserves manually edited block", () => {
    const initial = upsertAnnotationInNote("", "2306.14048", ann1).text;
    const editedAnn = { ...ann1, comment: "更新后的批注" };
    const updated = upsertAnnotationInNote(initial, "2306.14048", editedAnn, ann1);
    expect(updated.status).toBe("updated");
    expect(updated.text).toContain("更新后的批注");
    expect(updated.text).not.toContain("重要结论");

    // Simulate user manually editing inside the boundary.
    const manual = updated.text.replace("更新后的批注", "用户手写的额外补充");
    const blocked = upsertAnnotationInNote(manual, "2306.14048", { ...editedAnn, comment: "不应覆盖" }, editedAnn);
    expect(blocked.status).toBe("skipped-manual");
    expect(blocked.text).toBe(manual);
  });

  it("removes untouched block on delete and drops empty ## 摘录 heading", () => {
    const initial = upsertAnnotationInNote("# 笔记\n\n正文", "2306.14048", ann1).text;
    const removed = removeAnnotationFromNote(initial, "2306.14048", ann1);
    expect(removed.status).toBe("removed");
    expect(removed.text).toBe("# 笔记\n\n正文\n");
    expect(removed.text).not.toContain("## 摘录");

    // Manually edited block is not deleted automatically.
    const block = formatAnnotationNoteBlock("2306.14048", ann1).replace("重要结论", "手改保留");
    const manualNote = `## 摘录\n\n${block}\n`;
    const kept = removeAnnotationFromNote(manualNote, "2306.14048", ann1);
    expect(kept.status).toBe("skipped-manual");
    expect(kept.text).toBe(manualNote);
  });
});
