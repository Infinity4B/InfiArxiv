import { describe, expect, it } from "vitest";
import { OPS, rulesOf } from "./pagetext";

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
