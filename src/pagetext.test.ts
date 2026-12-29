import { describe, expect, it } from "vitest";
import type { TextItem } from "./layout";
import { glyphsOf, hexOf, inkItems, monoName, OPS, paintOf, rulesOf, visualBoundsOf, type Glyph } from "./pagetext";

// The viewport of a US Letter page at scale 1: PDF space to top-left.
const T = [1, 0, 0, -1, 0, 792];
const M = 0, L = 1, C = 2, Z = 4;

/** An operator list, from [op, args] pairs. */
function list(...ops: [number, unknown?][]) {
  return { fns: ops.map((o) => o[0]), args: ops.map((o) => o[1] ?? null) };
}
/** constructPath for a path painted by op (fill by default). */
const path = (data: number[], op: number = OPS.fill): [number, unknown] => [OPS.constructPath, [op, [new Float32Array(data)], null]];
/** A rectangle's path: x, y, w, h. */
const rect = (x: number, y: number, w: number, h: number) => [M, x, y, L, x + w, y, L, x + w, y + h, L, x, y + h, Z];
const rules = (o: ReturnType<typeof list>) => rulesOf(o.fns, o.args, T).map((r) => [r.x0, r.x1, r.y0, r.y1].map((n) => Math.round(n * 100) / 100));

describe("rulesOf", () => {
  it("knows pdf.js's operators", async () => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    for (const [name, n] of Object.entries(OPS)) expect(pdfjs.OPS[name as keyof typeof pdfjs.OPS], name).toBe(n);
  });

  it("finds filled thin rectangles and stroked lines, in top-left page units", () => {
    expect(rules(list(path(rect(100, 500, 120, 0.4))))).toEqual([[100, 220, 291.6, 292]]);
    // A stroked line takes the line width, from setLineWidth or setGState.
    expect(rules(list([OPS.setLineWidth, [0.5]], path([M, 100, 500, L, 220, 500], OPS.stroke)))).toEqual([[100, 220, 291.75, 292.25]]);
    expect(rules(list([OPS.setGState, [[["LW", 0.4]]]], path([M, 100, 500, L, 220, 500], OPS.stroke)))).toEqual([[100, 220, 291.8, 292.2]]);
    // Each straight subpath of a path on its own.
    expect(rules(list(path([...rect(100, 500, 50, 0.4), ...rect(200, 400, 30, 0.4)])))).toEqual([
      [100, 150, 291.6, 292],
      [200, 230, 391.6, 392],
    ]);
  });

  it("leaves out what is no thin horizontal rule, or is not painted", () => {
    // Too thick; taller than wide; curved; only ending a path (a clip's).
    expect(rules(list(path(rect(100, 500, 120, 4)), path(rect(100, 500, 0.4, 20)), path([M, 100, 500, C, 120, 501, 140, 501, 160, 500]))))
      .toEqual([]);
    expect(rules(list(path(rect(100, 500, 120, 0.4), 28)))).toEqual([]);
    // Rotated or skewed.
    expect(rules(list([OPS.transform, [0, 1, -1, 0, 0, 0]], path(rect(100, 500, 120, 0.4))))).toEqual([]);
    // In an annotation's appearance: a link's border.
    expect(rules(list([OPS.beginAnnotation, []], path(rect(100, 500, 120, 0.4)), [OPS.endAnnotation]))).toEqual([]);
  });

  it("follows the transform through save and restore, and into forms", () => {
    expect(rules(list(
      [OPS.save],
      [OPS.transform, [2, 0, 0, 2, 10, 0]],
      [OPS.setLineWidth, [0.2]],
      path([M, 50, 250, L, 100, 250], OPS.stroke),
      [OPS.restore],
      // The width and the transform are back.
      path([M, 50, 250, L, 100, 250], OPS.stroke),
      // A form's matrix.
      [OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 100, 100], [0, 0, 300, 300]]],
      path(rect(0, 0, 60, 0.4)),
      [OPS.paintFormXObjectEnd],
      path(rect(0, 0, 60, 0.4)),
    ))).toEqual([
      [110, 210, 291.8, 292.2],
      [50, 100, 541.5, 542.5],
      [100, 160, 691.6, 692],
      [0, 60, 791.6, 792],
    ]);
  });

  it("keeps what the clip shows: a form's bbox, a clip path", () => {
    expect(rules(list(
      // A figure's form, 100 square: a path drawn past its edges.
      [OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 100, 100], [0, 0, 100, 100]]],
      path(rect(50, 50, 200, 0.4)),
      path(rect(20, 300, 50, 0.4)),
      [OPS.paintFormXObjectEnd],
      // A clip path, until restored.
      [OPS.save],
      [OPS.clip],
      path(rect(300, 300, 50, 50), 28),
      path(rect(320, 320, 100, 0.4)),
      path(rect(320, 400, 100, 0.4)),
      [OPS.restore],
      path(rect(320, 400, 100, 0.4)),
    ))).toEqual([
      [150, 200, 641.6, 642],
      [320, 350, 471.6, 472],
      [320, 420, 391.6, 392],
    ]);
  });
});

/** showText of glyphs: their unicode, a TJ's spacing as numbers. */
const show = (...parts: (string | number)[]): [number, unknown] => [OPS.showText, [parts.flatMap((p): unknown[] => (typeof p === "number" ? [p] : [...p].map((c) => ({ unicode: c }))))]];
const inks = (o: ReturnType<typeof list>) => paintOf(o.fns, o.args, T).glyphs.map((g) => `${g.text}${g.color}${g.heavy ? "!" : ""}`).join(" ");

describe("paintOf: the colours of glyphs", () => {
  it("reads every colour space as #rrggbb", () => {
    expect(hexOf(["#70AD47"])).toBe("#70ad47");
    expect(hexOf([0.5])).toBe("#808080");
    expect(hexOf([1, 0, 0])).toBe("#ff0000");
    expect(hexOf(new Float32Array([0, 1, 1, 0]))).toBe("#ff0000");
    expect(hexOf([0, 0, 0, 1])).toBe("#000000");
    // A pattern's, or none.
    expect(hexOf(["TilingPattern", {}])).toBe("");
    expect(hexOf([])).toBe("");
  });

  it("gives each glyph the fill colour, through save and restore and forms", () => {
    expect(inks(list(
      show("a"),
      [OPS.setFillRGBColor, ["#70ad47"]],
      show("b", -120, "c"),
      [OPS.save],
      [OPS.setFillGray, [0.5]],
      show("d"),
      [OPS.setFillCMYKColor, [0, 1, 1, 0]],
      show("e"),
      [OPS.restore],
      show("f"),
      [OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 0, 0], [0, 0, 100, 100]]],
      [OPS.setFillColor, [0, 0, 1]],
      [OPS.nextLineSetSpacingShowText, [0, 0, [{ unicode: "g" }]]],
      [OPS.paintFormXObjectEnd],
      show("h"),
    ))).toBe("a#000000 b#70ad47 c#70ad47 d#808080 e#ff0000 f#70ad47 g#0000ff h#70ad47");
  });

  it("takes a stroked glyph's colour from the stroke, and marks filled and stroked ones heavy", () => {
    expect(inks(list(
      [OPS.setFillRGBColor, ["#111111"]],
      [OPS.setStrokeRGBColor, ["#c00000"]],
      [OPS.setTextRenderingMode, [1]],
      show("a"),
      [OPS.setTextRenderingMode, [2]],
      show("b"),
      [OPS.save],
      [OPS.setTextRenderingMode, [3]],
      show("c"),
      [OPS.restore],
      show("d"),
      // Spaces are no glyphs of the text content's.
      show(" "),
    ))).toBe("a#c00000 b#111111! c d#111111!");
  });

  it("leaves out the glyphs of annotations", () => {
    expect(inks(list([OPS.beginAnnotation, []], show("a"), [OPS.endAnnotation], show("b")))).toBe("b#000000");
  });
});

describe("paintOf: frames", () => {
  const frames = (o: ReturnType<typeof list>) => paintOf(o.fns, o.args, T).frames.map((f) => [f.x0, f.y0, f.x1, f.y1].map(Math.round).concat(+f.fill, +f.shows, +!!f.image));

  it("finds boxes that show, white ones that only hide, lines down the page, and images", () => {
    expect(frames(list(
      [OPS.setFillRGBColor, ["#e7e6e6"]],
      path(rect(100, 500, 100, 80)),
      [OPS.setFillRGBColor, ["#ffffff"]],
      path(rect(110, 510, 50, 50)),
      // Stroked: it shows whatever its fill.
      [OPS.setStrokeRGBColor, ["#000000"]],
      [OPS.setLineWidth, [0]],
      path(rect(300, 500, 40, 40), OPS.stroke),
      // A line down the page, and one across it (a rule, no frame).
      [OPS.setFillRGBColor, ["#000000"]],
      path(rect(400, 400, 0.5, 100)),
      path(rect(400, 300, 100, 0.5)),
      // Too small: a plot's marker.
      path(rect(50, 50, 4, 4)),
      [OPS.save],
      [OPS.transform, [50, 0, 0, 40, 200, 100]],
      [OPS.paintImageXObject, ["img", 10, 10]],
      [OPS.restore],
    ))).toEqual([
      [100, 212, 200, 292, 1, 1, 0],
      [110, 232, 160, 282, 1, 0, 0],
      [300, 252, 340, 292, 0, 1, 0],
      [400, 292, 401, 392, 1, 1, 0],
      [200, 652, 250, 692, 0, 1, 1],
    ]);
  });

  it("keeps what the clip shows of a frame", () => {
    expect(frames(list(
      [OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 0, 0], [0, 0, 150, 800]]],
      [OPS.setFillRGBColor, ["#e6f3dc"]],
      path(rect(100, 500, 100, 80)),
      [OPS.paintFormXObjectEnd],
    ))).toEqual([[100, 212, 150, 292, 1, 1, 0]]);
  });
});

describe("visualBoundsOf", () => {
  const boxes = (o: ReturnType<typeof list>, t = T) => visualBoundsOf(o.fns, o.args, t, 612, 792);

  it.each([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject])(
    "maps image operator %i through a rotated, offset viewport", (op) => {
      expect(boxes(list([OPS.transform, [60, 0, 0, 40, 100, 200]], [op]), [0, 1, 1, 0, -20, -10]))
        .toEqual([{ x: 180, y: 90, w: 40, h: 60 }]);
    },
  );

  it("applies nested form matrices and CropBox offsets and restores the outer CTM", () => {
    expect(boxes(list(
      [OPS.paintFormXObjectBegin, [[2, 0, 0, 2, 50, 100], null]],
      [OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 10, 20], [0, 0, 100, 50]]],
      path(rect(-20, -10, 160, 80)),
      [OPS.paintFormXObjectEnd],
      [OPS.paintFormXObjectEnd],
      [OPS.paintFormXObjectBegin, [null, [310, 420, 390, 460]]],
      [OPS.paintFormXObjectEnd],
    ), [1, 0, 0, -1, -10, 812])).toEqual([
      { x: 60, y: 572, w: 200, h: 100 },
      { x: 300, y: 352, w: 80, h: 40 },
    ]);
  });

  it("keeps thin curves and merges adjacent marks, skipping transparent paint and page backgrounds", () => {
    expect(boxes(list(
      [OPS.paintFormXObjectBegin, [null, [0, 0, 612, 792]]],
      path(rect(1, 1, 610, 790)),
      path([M, 10, 100, C, 11, 102, 12, 104, 14, 100], OPS.stroke),
      path(rect(15, 100, 1, 2)),
      [OPS.setFillTransparent], path(rect(40, 100, 10, 20)),
      [OPS.setGState, [[["CA", 0]]]], path(rect(60, 100, 10, 20), OPS.stroke),
      [OPS.paintFormXObjectEnd],
    ))).toEqual([{ x: 10, y: 688, w: 6, h: 4 }]);
  });

  it("bounds shading by the active clip", () => {
    expect(boxes(list([OPS.clip], path(rect(20, 100, 90, 50), 28), [OPS.shadingFill])))
      .toEqual([{ x: 20, y: 642, w: 90, h: 50 }]);
  });
});

describe("inkItems", () => {
  const item = (str: string): TextItem => ({ str, transform: [10, 0, 0, 10, 0, 0], width: 10 * str.length, fontName: "f" });
  const g = (text: string, color: string, heavy = false): Glyph => ({ text, color, heavy });

  it("gives items their glyphs' colours by their characters, once or for each", () => {
    const items = [item("Prev tool output:"), item(" "), item("grasp(“red cube”)")];
    inkItems(items, [
      ..."Prevtooloutput".split("").map((c) => g(c, "#000000", true)), g(":", "#000000"),
      ..."grasp(“".split("").map((c) => g(c, "#70ad47")), ..."redcube".split("").map((c) => g(c, "#c00000")), ..."”)".split("").map((c) => g(c, "#70ad47")),
    ]);
    expect(items[0]!.color).toBe("#000000");
    expect(items[0]!.heavy).toEqual([...Array(16).fill(true), false]);
    expect(items[1]!.color).toBeUndefined();
    expect((items[2]!.color as string[]).join(",")).toBe(
      [...Array(7).fill("#70ad47"), ...Array(8).fill("#c00000"), ...Array(2).fill("#70ad47")].join(","),
    );
    expect(items[2]!.heavy).toBe(false);
  });

  it("lines up a ligature written out, and finds its place again past a glyph the text left out", () => {
    const items = [item("figure"), item("ab")];
    inkItems(items, [g("ﬁ", "#ff0000"), g("g", "#ff0000"), g("u", "#ff0000"), g("r", "#ff0000"), g("e", "#ff0000"), g("•", "#000000"), g("a", "#0000ff"), g("b", "#0000ff")]);
    expect(items.map((i) => i.color)).toEqual(["#ff0000", "#0000ff"]);
  });

  it("glyphsOf matches paintOf().glyphs across save/restore and annotation scopes", () => {
    const fns = [
      OPS.setFillRGBColor,
      OPS.showText,
      OPS.save,
      OPS.setFillRGBColor,
      OPS.showText,
      OPS.beginAnnotation,
      OPS.showText,
      OPS.endAnnotation,
      OPS.restore,
      OPS.showText,
    ];
    const args = [
      ["#000000"],
      [[{ unicode: "A" }]],
      [],
      ["#6b80d6"],
      [[{ unicode: "B" }]],
      [],
      [[{ unicode: "X" }]],
      [],
      [],
      [[{ unicode: "C" }]],
    ];
    expect(glyphsOf(fns, args)).toEqual(paintOf(fns, args, [1, 0, 0, -1, 0, 100]).glyphs);
  });
});

describe("monoName", () => {
  it("knows the monospaced faces code is set in", () => {
    for (const n of ["AAAAAF+Consolas", "Consolas-Bold", "Menlo-Regular", "SFMono-Regular", "Courier", "CourierNewPSMT", "SFTT1000", "CMTT10", "LMMono10-Regular", "LMMono12-Regular", "Inconsolata-zi4r", "txtt", "NimbusMonL-Regu", "DejaVuSansMono", "SourceCodePro-Regular", "FiraCode-Regular", "JetBrainsMono-Regular"])
      expect(monoName(n), n).toBe(true);
    for (const n of ["Avenir-Book", "NimbusRomNo9L-Regu", "CMR10", "CMSS10", "Helvetica", "SFRM1000", "OptimisticDisp-Bd", "Monotype-Corsiva-Hack"]) expect(monoName(n), n).toBe(false);
  });
});
