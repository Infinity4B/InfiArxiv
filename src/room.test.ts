import { describe, expect, it } from "vitest";
import { atomsOf, runsOf, setBlock, type Metrics } from "./pdfexport";
import { leading, pageRooms, TIGHT, type Box, type Room } from "./room";
import paper from "./testdata/2306.14048.json";

// A stand-in font, as in pdfexport.test.ts: Chinese characters and
// full-width punctuation are 1 wide, everything else 0.5, close to Songti.
const wideRE = /[⺀-鿿豈-﫿　-〿＀-￯]/;
const font: Metrics = { width: (t) => [...t].reduce((w, ch) => w + (wideRE.test(ch) ? 1 : 0.5), 0), clean: (t) => t };

const blocks: (Box & { page: number })[] = paper.blocks;
const items = paper.items as Record<string, string>;
const page = (n: number) => blocks.filter((b) => b.page === n);
const block = (id: number) => blocks.find((b) => b.id === id)!;
const roomOf = (id: number) => pageRooms(page(block(id).page)).get(id)!;
/** The scale the export sets a block's translation at, in room. */
const scaleIn = (id: number, room: Room) => {
  const b = block(id);
  return setBlock(atomsOf(runsOf(items[id]!), font, font), b, room).size / b.size;
};

const intersects = (a: Room, b: Room) =>
  a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0 && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("rooms of 2306.14048", () => {
  // #9, #13 and #41 take as many lines in Chinese as in English, which a
  // line height of 1.32em does not fit in the paper's 1.1em; #43's
  // translation is twice as wide as "4 Heavy-Hitter Oracle".
  it.each([9, 13, 41, 43])("sets #%i at full size, or nearly", (id) => {
    const b = block(id);
    const n = setBlock(atomsOf(runsOf(items[id]!), font, font), b, roomOf(id)).lines.length;
    expect(n * b.size * leading(b).normal, "too tall for its box at 1.32em").toBeGreaterThan(b.h + 0.5);
    expect(scaleIn(id, roomOf(id))).toBeGreaterThanOrEqual(0.95);
  });

  it.each([9, 13, 43, 37, 45])("sets #%i at full size", (id) => {
    expect(scaleIn(id, roomOf(id))).toBe(1);
  });

  it("widens the heading to the edge of its column", () => {
    const r = roomOf(43);
    expect(r.x + r.w).toBeGreaterThan(500);
    expect(r.x + r.w).toBeLessThanOrEqual(Math.max(block(42).x + block(42).w, block(44).x + block(44).w));
  });

  it("keeps paragraphs of several lines as wide as they are", () => {
    for (const id of [9, 13, 41, 42]) expect(roomOf(id).w).toBe(block(id).w);
  });

  it("does not widen a listing's caption toward the figure beside it", () => {
    // Page 6: "Algorithm 1 H2 Eviction Algorithm", with Figure 3 to its
    // right, which is not a block.
    expect(roomOf(51).w).toBe(block(51).w);
  });

  it("never grows over another block, nor into another block's room", () => {
    for (const n of [2, 5, 6]) {
      const list = page(n);
      const rooms = pageRooms(list);
      for (const b of list) {
        const r = rooms.get(b.id)!;
        expect(r.x).toBe(b.x);
        expect(r.y).toBe(b.y);
        expect(r.w).toBeGreaterThanOrEqual(b.w);
        expect(r.h).toBeGreaterThanOrEqual(b.h);
        // Not past what the paper leaves below a paragraph.
        expect(r.h - b.h).toBeLessThanOrEqual(0.3 * b.size + 1e-9);
        for (const c of list) {
          if (c === b) continue;
          // Blocks that overlap already may still; what is added may not.
          const added = [
            { x: b.x, y: b.y + b.h, w: r.w, h: r.h - b.h },
            { x: b.x + b.w, y: b.y, w: r.w - b.w, h: b.h },
          ];
          for (const a of added) expect(intersects(a, c), `#${b.id} over #${c.id}`).toBe(false);
          const cr = rooms.get(c.id)!;
          if (!intersects(b, c)) {
            for (const a of added) expect(intersects(a, cr), `#${b.id} into #${c.id}'s room`).toBe(false);
          }
        }
      }
    }
  });

  it("keeps clear of the next block below", () => {
    // #41 is 4pt above #42: it may take only part of that.
    const r = roomOf(41);
    expect(r.y + r.h).toBeLessThanOrEqual(block(42).y - 0.2 * block(41).size + 1e-9);
    expect(r.h).toBeGreaterThan(block(41).h);
  });
});

describe("rooms in two columns", () => {
  // A letter page of two columns, 50–300 and 312–562.
  const para = (id: number, x: number, y: number, lines = 6): Box => ({ id, x, y, w: 250, h: lines * 11 - 1, size: 10, lines, kind: "text" });
  const heading = (id: number, x: number, y: number, w: number): Box => ({ id, x, y, w, h: 10, size: 10, lines: 1, kind: "heading" });

  it("widens a heading to its column's edge, not across the gutter", () => {
    const list = [para(1, 50, 100), heading(2, 50, 172, 90), para(3, 50, 190), para(4, 312, 100, 14)];
    const r = pageRooms(list).get(2)!;
    expect(r.x + r.w).toBe(300);
  });

  it("widens no further where the other column has nothing beside it", () => {
    // A figure, not a block, fills the right column beside the heading.
    const list = [para(1, 50, 100), heading(2, 50, 172, 90), para(3, 50, 190), para(4, 312, 400)];
    expect(pageRooms(list).get(2)!.x + pageRooms(list).get(2)!.w).toBe(300);
  });

  it("does not widen a heading in the right column off the page", () => {
    const list = [para(1, 50, 100, 20), para(3, 312, 100), heading(2, 312, 172, 90), para(4, 312, 190)];
    expect(pageRooms(list).get(2)!.x + pageRooms(list).get(2)!.w).toBe(562);
  });

  it("stops before a block beside it", () => {
    // A full-width paragraph near, and a short block in the gap beside.
    const list = [{ ...para(1, 50, 100), w: 512 }, heading(2, 50, 172, 90), { ...heading(5, 200, 172, 40), kind: "text" }, para(3, 50, 190)];
    const r = pageRooms(list).get(2)!;
    expect(r.x + r.w).toBeLessThanOrEqual(200 - 2 + 1e-9);
  });

  it("does not widen a heading with no paragraph near it", () => {
    const list = [heading(2, 50, 172, 90), para(3, 50, 300)];
    expect(pageRooms(list).get(2)!.w).toBe(90);
  });

  it("grows below only up to the next block, in its column", () => {
    const list = [para(1, 50, 100, 2), para(3, 50, 125), para(4, 312, 100)];
    const r = pageRooms(list).get(1)!;
    // 4pt to #3: it keeps 2pt of it.
    expect(r.y + r.h).toBeCloseTo(123);
    // #4, in the other column, is no bound.
    expect(pageRooms(list).get(4)!.h).toBeCloseTo(para(4, 312, 100).h + 3);
  });
});

describe("leading", () => {
  it("tightens prose toward the paper's line pitch, no closer than TIGHT", () => {
    expect(leading(block(41))).toEqual({ normal: 1.32, tight: TIGHT });
    // Double spaced: as far apart as the normal line height.
    expect(leading({ ...block(41), h: 3 * 24 })).toEqual({ normal: 1.32, tight: 1.32 });
    expect(leading(block(43)).normal).toBe(1.2);
  });
});
