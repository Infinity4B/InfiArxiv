import { describe, expect, it } from "vitest";
import { captionFromLines, classifyFloatJumpTarget, computeCropBox, extractTargetLabel, figureCaption,
  solveFloatBounds, type CropInput } from "./linkpreview";
import { computeCenteredScroll } from "./splitsync";

const link = (dest: string | unknown[], text = "") => ({ dest, text, pre: "", post: "", label: "" });
const rect = (y: number, h = 1, x = 60, w = 480) => ({ x, y, w, h });
const caption = (text: string, y: number, x = 60, w = 480) => ({ kind: "caption", text, ...rect(y, 20, x, w) });
const input: CropInput = { pageW: 600, pageH: 800, targetX: 60, targetY: 100, kind: "table",
  blocks: [caption("Table 1: Results", 100)] };

describe("internal float targets", () => {
  for (const dest of ["figure.2", "subfigure.1a", "figure*.1", "fig:arch", "figure.caption.7",
    "table.4", "table*.2", "tab:results", "tbl:1", "subtable.1a", "table.caption.6"]) {
    it(dest, () => expect(classifyFloatJumpTarget(link(dest))).toBe(/^(sub)?f/.test(dest) ? "figure" : "table"));
  }

  it.each(["section.1", "section*.1", "subsection.1", "appendix.A", "chapter.2", "cite.foo", "bib.1",
    "equation.1", "AMS.1", "Hfootnote.1", "algorithm.1", "lstlisting.1", "lot", "lof", "theorem.1", "lemma.1"])(
    "ignores %s even with misleading context", dest => expect(classifyFloatJumpTarget(link(dest, "Figure 2"))).toBeNull());

  it.each(["Figure 2", "Fig. 2", "Table 4", "图 2", "表 4", "Table F.1", "Figure S1"])("reads %s", text => {
    expect(classifyFloatJumpTarget(link([1], text))).toBe(/^(Table|表)/.test(text) ? "table" : "figure");
    expect(extractTargetLabel(link("custom", text))).toBe(text.split(" ")[1]);
  });

  it("ignores hyperref counters and uses the nearest matching caption", () => {
    const label = extractTargetLabel(link("figure.caption.7"));
    expect(label).toBeNull();
    expect(extractTargetLabel(link("figure*.1"))).toBe("1");
    expect(extractTargetLabel({ ...link("figure.caption.7"), pre: "Figure ", label: "5" })).toBe("5");
    const blocks = [caption("Figure 7: Next", 460), caption("Figure 5: First", 220)];
    expect(figureCaption({ ...input, kind: "figure", label, blocks })).toBe(blocks[1]);
  });
});

describe("physical bounds", () => {
  it.each(["<b>Figure 1 Overview.</b>", "<b>Table 1 Harness</b>", "Figure F.1: Results", "Table A.1: Measurements",
    "Figure S4 Simulation", "<c=#233456><i>Figure</i> <u>1</u></c>: <code>Demo</code>"])("finds %s", text => {
    const kind = text.includes("Table") ? "table" : "figure";
    const block = { ...caption(text, 670), kind: "text" };
    expect(figureCaption({ ...input, blocks: [block], kind, label: text.includes("S4") ? "S4" : null })).toBe(block);
  });

  it.each(["Table 3 ablates the model", "Figure 12 compares results"])("rejects prose %s", text => {
    expect(figureCaption({ ...input, kind: text.startsWith("T") ? "table" : "figure",
      blocks: [{ ...caption(text, 100), kind: "text" }] })).toBeNull();
  });

  it("recovers raw appendix captions", () => {
    expect(captionFromLines([{ top: 101, bottom: 110, x0: 10, x1: 90, text: "Table F.1: Test", size: 9 }], 100)?.h).toBe(9);
  });

  it("keeps booktabs and both subtables across sparse rows and stops at the next plot", () => {
    const blocks = [...input.blocks, { ...rect(147, 10), kind: "heading", text: "0 Native" },
      caption("(a) First", 130), caption("(b) Second", 300), caption("Figure 3: Plot", 700)];
    const visuals = [125, 145, 280, 330, 530].map(y => rect(y));
    visuals.push(rect(542, 150), rect(699));
    expect(solveFloatBounds({ ...input, blocks, visuals })).toEqual(rect(100, 431));
  });

  it("walks upwards from a bottom caption without hypcap", () => {
    expect(solveFloatBounds({ ...input, blocks: [caption("Table 1: Test", 360)], targetY: 358,
      visuals: [rect(39), rect(80), rect(100), rect(350)] })).toEqual(rect(80, 300));
  });

  it("isolates side-by-side minipages", () => {
    const blocks = [caption("Table 3: Left", 100, 60, 220), caption("Table 4: Right", 100, 320, 220)];
    const visuals = [rect(130, 1, 60, 220), rect(240, 1, 60, 220), rect(130, 1, 320, 220), rect(350, 1, 320, 220)];
    expect(solveFloatBounds({ ...input, blocks, visuals, label: "3" })).toEqual(rect(100, 141, 60, 220));
    expect(solveFloatBounds({ ...input, blocks, visuals, label: "4" })).toEqual(rect(100, 251, 320, 220));
  });

  it("stops a borderless table at prose", () => {
    const blocks = [...input.blocks, ...[125, 139, 153].map(y => ({ ...rect(y, 10), kind: "text" })),
      { ...rect(180, 100), kind: "text" }];
    expect(solveFloatBounds({ ...input, blocks })).toEqual(rect(100, 63));
  });

  it("keeps a tall hypcap image's true top and caption, trimming only the preview", () => {
    const d = { ...input, kind: "figure" as const, blocks: [caption("Figure 10: Detail", 690)], visuals: [rect(86, 600)] };
    expect(solveFloatBounds(d)).toEqual(rect(86, 624));
    expect(computeCropBox(d).h).toBeCloseTo(544);
    expect(solveFloatBounds({ ...d, blocks: [caption("Figure 1: A", 200)], targetY: 197,
      visuals: [rect(39), rect(75, 115)] })?.y).toBe(75);
  });
});

describe("centred scrolling in measured page pixels", () => {
  const viewport = { clientWidth: 450, clientHeight: 600, maxScrollLeft: 350, maxScrollTop: 1550 };
  const scroll = (box: ReturnType<typeof rect>, top = 1000, width = 800) =>
    computeCenteredScroll(box, input, { top, left: 0, width, height: 800 * 96 / 72 }, viewport);

  it("centres across page boundaries and horizontally on a zoomed right column", () => {
    expect(scroll(rect(30, 90, 360, 90))).toEqual({ scrollTop: 800, scrollLeft: 315 });
    expect(scroll(rect(30, 90), 0, 450)).toEqual({ scrollTop: 0, scrollLeft: 0 });
    expect(scroll(rect(740, 40)).scrollTop).toBe(1550);
  });
  it("shows top and left margins for oversize boxes", () => {
    expect(scroll(rect(60, 630))).toEqual({ scrollTop: 1056, scrollLeft: 56 });
  });
});
