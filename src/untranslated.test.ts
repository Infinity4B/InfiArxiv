import { describe, expect, it, vi } from "vitest";
import type { Block, Paragraphs, SegmentsInfo } from "./mygo";
import { jumpTop, nextUntranslated, untranslatedTitle } from "./untranslated";

// The doc's backend: the paragraphs it loads, and the segments it hears.
const backend = vi.hoisted(() => ({
  data: null as unknown as Paragraphs,
  segments: new Set<(e: SegmentsInfo) => void>(),
}));
vi.mock("katex", () => ({ default: { renderToString: (s: string) => s } }));
vi.mock("./mygo", () => ({
  TranslatorService: { paragraphs: async () => structuredClone(backend.data) },
  events: {
    translationSegments: {
      on: (l: (e: SegmentsInfo) => void) => (backend.segments.add(l), () => backend.segments.delete(l)),
    },
  },
}));
const { TranslationDoc } = await import("./overlay");

const block = (id: number, page: number): Block => ({ id, page, x: 72, y: 100 * id, w: 400, h: 60, size: 10, lines: 3, kind: "text", text: `p${id}` });
// Pages 1 to 3, two blocks each: 0 1 | 2 3 | 4 5.
const blocks = [0, 1, 2, 3, 4, 5].map((id) => block(id, Math.floor(id / 2) + 1));

describe("nextUntranslated", () => {
  it("starts at the page the view shows, and goes round", () => {
    expect(nextUntranslated([4, 1], blocks, { page: 1 })).toBe(1);
    expect(nextUntranslated([4, 1], blocks, { page: 2 })).toBe(4);
    expect(nextUntranslated([4, 1], blocks, { page: 3 })).toBe(4);
    expect(nextUntranslated([1], blocks, { page: 3 })).toBe(1);
  });

  it("goes on from the last jump while the view is about there", () => {
    expect(nextUntranslated([1, 2, 4], blocks, { page: 1, last: 1 })).toBe(2);
    expect(nextUntranslated([1, 2, 4], blocks, { page: 2, last: 2 })).toBe(4);
    expect(nextUntranslated([1, 2, 4], blocks, { page: 3, last: 4 })).toBe(1);
    // Two on one page: the second, not the first again.
    expect(nextUntranslated([4, 5], blocks, { page: 3, last: 4 })).toBe(5);
  });

  it("finds the next one ahead of a view scrolled away from the last jump", () => {
    expect(nextUntranslated([1, 5], blocks, { page: 3, last: 0 })).toBe(5);
  });

  it("goes on after a block translated since the jump to it", () => {
    expect(nextUntranslated([2, 4], blocks, { page: 1, last: 1 })).toBe(2);
  });

  it("finds none without untranslated blocks, or with unknown ones", () => {
    expect(nextUntranslated([], blocks, { page: 1 })).toBeUndefined();
    expect(nextUntranslated([99], blocks, { page: 1 })).toBeUndefined();
  });
});

describe("jumpTop", () => {
  it("leaves room above the block, within the page", () => {
    expect(jumpTop(448, 800)).toBeCloseTo(0.5);
    expect(jumpTop(10, 800)).toBe(0);
    expect(jumpTop(10, 0)).toBe(0);
  });
});

describe("untranslatedTitle", () => {
  it("tells what happened and what a click does", () => {
    expect(untranslatedTitle("3 段未能翻译，已保留原文")).toBe("3 段未能翻译，已保留原文。点击跳到下一处，页面上以虚线框标出。");
    expect(untranslatedTitle("")).toContain("部分段落未能翻译");
  });
});

describe("TranslationDoc.failed", () => {
  const load = async (data: Partial<Paragraphs>) => {
    backend.data = { pages: [{ w: 612, h: 792 }], blocks, items: [], failed: [], complete: true, appendix: false, ...data };
    return TranslationDoc.load("p", "zh-Hans");
  };
  const send = (ids: number[]) => {
    for (const l of backend.segments) l({ paperId: "p", language: "zh-Hans", items: ids.map((id) => ({ id, text: `译${id}` })) });
  };

  it("keeps the blocks left untranslated, not those translated", async () => {
    const doc = await load({ items: [{ id: 0, text: "译0" }], failed: [0, 2, 3] });
    expect([...doc.failed]).toEqual([2, 3]);
    expect(doc.pages).toHaveLength(1);
    doc.dispose();
  });

  it("drops a block as its translation arrives, and tells", async () => {
    const doc = await load({ failed: [2, 3] });
    const heard: number[][] = [];
    doc.on((ids) => heard.push(ids));
    send([2]);
    expect([...doc.failed]).toEqual([3]);
    expect(heard).toEqual([[2]]);
    doc.dispose();
  });

  it("takes the blocks a run left untranslated once it ends (sync)", async () => {
    // A new translation knows of none until it is done.
    const doc = await load({});
    const heard: number[][] = [];
    doc.on((ids) => heard.push(ids));
    send([0, 1, 4, 5]);
    backend.data = { ...backend.data, items: [0, 1, 4, 5].map((id) => ({ id, text: `译${id}` })), failed: [2, 3] };
    await doc.sync();
    expect([...doc.failed].sort()).toEqual([2, 3]);
    expect(heard.at(-1)!.sort()).toEqual([2, 3]);
    // 补译 translated one, missed the other.
    backend.data = { ...backend.data, items: [...backend.data.items, { id: 2, text: "译2" }], failed: [3] };
    await doc.sync();
    expect([...doc.failed]).toEqual([3]);
    expect(doc.items.get(2)).toBe("译2");
    expect(heard.at(-1)).toEqual([2]);
    // And then the last: no mark is left.
    backend.data = { ...backend.data, items: [...backend.data.items, { id: 3, text: "译3" }], failed: [] };
    await doc.sync();
    expect(doc.failed.size).toBe(0);
    doc.dispose();
  });

  it("tells nothing when a sync changes nothing, and nothing once disposed", async () => {
    const doc = await load({ failed: [1] });
    const heard: number[][] = [];
    doc.on((ids) => heard.push(ids));
    await doc.sync();
    expect(heard).toEqual([]);
    doc.dispose();
    backend.data = { ...backend.data, failed: [] };
    await doc.sync();
    expect([...doc.failed]).toEqual([1]);
  });

  it("tracks appendix flag on load and updates it on sync", async () => {
    const doc = await load({ appendix: false });
    expect(doc.appendix).toBe(false);
    backend.data = { ...backend.data, appendix: true };
    await doc.sync();
    expect(doc.appendix).toBe(true);
    doc.dispose();
  });
});
