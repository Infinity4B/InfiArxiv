import { describe, expect, it } from "vitest";
import type { Block } from "./mygo";
import { blockAtPoint, pageUnits, paragraphBlocks, paragraphHead } from "./pairing";

const block = (id: number, page: number, x: number, y: number, w: number, h: number, next?: number): Block => ({
  id, page, x, y, w, h, size: 10, lines: 1, kind: "text", text: "", next,
});

/** prevOf reverses the blocks' next links, as TranslationDoc.prev does. */
const prevOf = (blocks: Block[]) => new Map(blocks.filter((b) => b.next !== undefined).map((b) => [b.next!, b.id]));

describe("blockAtPoint", () => {
  const page = [block(0, 1, 50, 50, 200, 100), block(1, 1, 60, 60, 80, 20), block(2, 1, 300, 50, 200, 300)];

  it("finds the block whose box holds the point", () => {
    expect(blockAtPoint(page, 400, 200)).toBe(2);
    expect(blockAtPoint(page, 100, 120)).toBe(0);
  });

  it("takes the smallest of the boxes that overlap there", () => {
    expect(blockAtPoint(page, 70, 70)).toBe(1);
  });

  it("counts the edges of a box as in it", () => {
    expect(blockAtPoint(page, 50, 50)).toBe(0);
    expect(blockAtPoint(page, 250, 150)).toBe(0);
  });

  it("finds nothing between the boxes, or on an empty page", () => {
    expect(blockAtPoint(page, 275, 100)).toBeNull();
    expect(blockAtPoint(page, 100, 10)).toBeNull();
    expect(blockAtPoint([], 100, 100)).toBeNull();
  });

  it("passes over the blocks it is told not to take", () => {
    expect(blockAtPoint(page, 70, 70, (b) => b.id !== 1)).toBe(0);
    expect(blockAtPoint(page, 70, 70, () => false)).toBeNull();
  });
});

describe("paragraphBlocks", () => {
  // A paragraph from the foot of column one (0) on to column two (3) and
  // over the page (5); 1, 2 and 4 stand alone.
  const blocks = [
    block(0, 1, 50, 600, 200, 100, 3),
    block(1, 1, 50, 50, 200, 100),
    block(2, 1, 300, 50, 200, 100),
    block(3, 1, 300, 200, 200, 100, 5),
    block(4, 2, 50, 50, 200, 50),
    block(5, 2, 50, 120, 200, 100),
  ];
  const prev = prevOf(blocks);

  it("goes back to the paragraph's first block", () => {
    expect(paragraphHead(prev, 5)).toBe(0);
    expect(paragraphHead(prev, 3)).toBe(0);
    expect(paragraphHead(prev, 0)).toBe(0);
    expect(paragraphHead(prev, 4)).toBe(4);
  });

  it("lists the whole paragraph from any of its blocks, across columns and pages", () => {
    for (const id of [0, 3, 5]) expect(paragraphBlocks(blocks, prev, id)).toEqual([0, 3, 5]);
  });

  it("lists a paragraph in one block alone", () => {
    expect(paragraphBlocks(blocks, prev, 1)).toEqual([1]);
    expect(paragraphBlocks(blocks, prev, 4)).toEqual([4]);
  });

  it("does not loop on a chain that points back", () => {
    const looped = [block(0, 1, 0, 0, 10, 10, 1), block(1, 1, 0, 20, 10, 10, 0)];
    const p = prevOf(looped);
    expect(paragraphBlocks(looped, p, 0)).toEqual([0, 1]);
    expect(paragraphBlocks(looped, p, 1)).toEqual([0, 1]);
  });

  it("stops at a link to a block that is not there", () => {
    const broken = [block(0, 1, 0, 0, 10, 10, 7)];
    expect(paragraphBlocks(broken, prevOf(broken), 0)).toEqual([0]);
    expect(paragraphBlocks(broken, prevOf(broken), 3)).toEqual([]);
  });
});

describe("pageUnits", () => {
  const size = { w: 612, h: 792 };

  it("finds the point in the page's units, whatever its zoom", () => {
    expect(pageUnits({ left: 100, top: 50, width: 612, height: 792 }, size, 406, 446)).toEqual({ x: 306, y: 396 });
    expect(pageUnits({ left: 100, top: 50, width: 1224, height: 1584 }, size, 712, 842)).toEqual({ x: 306, y: 396 });
  });

  it("finds a point off the page outside its bounds", () => {
    const at = pageUnits({ left: 0, top: -500, width: 612, height: 792 }, size, -10, 400);
    expect(at.x).toBeLessThan(0);
    expect(at.y).toBeGreaterThan(size.h);
  });

  it("finds the corner of a page not laid out yet", () => {
    expect(pageUnits({ left: 10, top: 10, width: 0, height: 0 }, size, 20, 20)).toEqual({ x: 0, y: 0 });
  });
});
