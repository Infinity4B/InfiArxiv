import { describe, expect, it } from "vitest";
import { cleanTitle, currentEntry, destPoint, flattenOutline, type OutlineNode } from "./outline";

const ref = { num: 12, gen: 0 };
const node = (title: string, dest: OutlineNode["dest"], items: OutlineNode[] = [], extra: Partial<OutlineNode> = {}): OutlineNode => ({
  title,
  dest,
  url: null,
  items,
  ...extra,
});

describe("flattenOutline", () => {
  it("lists a paper's sections in order, each at its depth", () => {
    const outline = [
      node("1 Introduction", "section.1"),
      node("2 Method", "section.2", [node("2.1 Model", "subsection.2.1", [node("Loss", "subsubsection.2.1.1")]), node("2.2 Training", "subsection.2.2")]),
      node("References", [ref, { name: "XYZ" }, 72, 700, null], [], { bold: true }),
    ];
    expect(flattenOutline(outline).map((e) => [e.title, e.depth, e.dest])).toEqual([
      ["1 Introduction", 0, "section.1"],
      ["2 Method", 0, "section.2"],
      ["2.1 Model", 1, "subsection.2.1"],
      ["Loss", 2, "subsubsection.2.1.1"],
      ["2.2 Training", 1, "subsection.2.2"],
      ["References", 0, [ref, { name: "XYZ" }, 72, 700, null]],
    ]);
    expect(flattenOutline(outline).at(-1)!.bold).toBe(true);
  });

  it("is empty for a PDF without an outline", () => {
    expect(flattenOutline(null)).toEqual([]);
    expect(flattenOutline([])).toEqual([]);
  });

  it("keeps an entry that goes nowhere only to head others", () => {
    const outline = [node("Appendix", null, [node("A Proofs", "appendix.A")]), node("Notes", null), node("Empty dest", [])];
    expect(flattenOutline(outline).map((e) => [e.title, e.depth, e.dest])).toEqual([
      ["Appendix", 0, null],
      ["A Proofs", 1, "appendix.A"],
    ]);
  });

  it("gives an untitled entry's place to those under it", () => {
    const outline = [node("  ", "x", [node("Abstract", "abs"), node("Body", "body")])];
    expect(flattenOutline(outline).map((e) => [e.title, e.depth])).toEqual([
      ["Abstract", 0],
      ["Body", 0],
    ]);
  });

  it("keeps a link to the web", () => {
    const [e] = flattenOutline([node("Code", null, [], { url: "https://github.com/x/y" })]);
    expect(e).toMatchObject({ title: "Code", dest: null, url: "https://github.com/x/y" });
  });
});

describe("cleanTitle", () => {
  it("reads a title as one line", () => {
    expect(cleanTitle("3\tExperi\u00adments\r\n and\u0000 Results ")).toBe("3 Experiments and Results");
  });
});

describe("destPoint", () => {
  it("reads the top left a destination shows", () => {
    expect(destPoint([ref, { name: "XYZ" }, 72, 640.5, 0])).toEqual({ x: 72, y: 640.5 });
    expect(destPoint([ref, { name: "XYZ" }, null, null, null])).toEqual({ x: null, y: null });
    expect(destPoint([ref, { name: "FitH" }, 500])).toEqual({ x: null, y: 500 });
    expect(destPoint([ref, { name: "FitBH" }, 480])).toEqual({ x: null, y: 480 });
    expect(destPoint([ref, { name: "FitV" }, 30])).toEqual({ x: 30, y: null });
    expect(destPoint([ref, { name: "FitR" }, 10, 100, 300, 400])).toEqual({ x: 10, y: 400 });
    expect(destPoint([ref, { name: "Fit" }])).toEqual({ x: null, y: null });
    expect(destPoint([3])).toEqual({ x: null, y: null });
  });
});

describe("currentEntry", () => {
  const entries = [
    { at: { page: 1, y: 0.3 } }, // 1 Introduction
    { at: { page: 2, y: 0.1 } }, // 2 Method
    { at: { page: 2, y: 0.1 } }, // 2.1 Model, where 2 starts
    { at: { page: 2, y: 0.7 } }, // 2.2 Training
    { at: null }, // a heading that goes nowhere
    { at: { page: 5, y: 0 } }, // References
  ];

  it("finds the section the reader is in", () => {
    expect(currentEntry(entries, { page: 1, y: 0.1 })).toBe(-1);
    expect(currentEntry(entries, { page: 1, y: 0.3 })).toBe(0);
    expect(currentEntry(entries, { page: 1, y: 0.9 })).toBe(0);
    expect(currentEntry(entries, { page: 2, y: 0.4 })).toBe(2);
    expect(currentEntry(entries, { page: 3, y: 0 })).toBe(3);
    expect(currentEntry(entries, { page: 9, y: 0.5 })).toBe(5);
  });

  it("goes by place, not by order, in an outline out of order", () => {
    const shuffled = [{ at: { page: 6, y: 0 } }, { at: { page: 2, y: 0 } }, { at: { page: 4, y: 0.5 } }];
    expect(currentEntry(shuffled, { page: 5, y: 0 })).toBe(2);
    expect(currentEntry(shuffled, { page: 3, y: 0 })).toBe(1);
  });

  it("finds none in an outline whose places are unknown", () => {
    expect(currentEntry([{ at: null }, {}], { page: 3, y: 0 })).toBe(-1);
  });
});
