import fontkit from "@pdf-lib/fontkit";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream, type PDFPage } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { Rect } from "./geom";
import { toRect, type PageLink } from "./links";
import { rulesOf } from "./pagetext";
import { exportPDF } from "./pdfexport";
import { parseOps, stripText, type Zone } from "./strip";

const fs = (await import("node:fs" as string)) as { readFileSync(path: URL): Uint8Array };
const liberation = fs.readFileSync(new URL("../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url));
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

/** Pages of 300 × 300: pdf.js's viewport transform at scale 1. */
const T = [1, 0, 0, -1, 0, 300];
const SIZE = 300;

/** A Type 1 font whose every glyph is half an em wide: at size 10, each
 * moves the text by 5. Without widths, a font the stripper cannot measure. */
function font(doc: PDFDocument, widths = true): PDFRef {
  const ctx = doc.context;
  return ctx.register(ctx.obj({
    Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding",
    ...(widths ? { FirstChar: 32, LastChar: 126, Widths: Array(95).fill(500) } : {}),
  }));
}

/** page adds a page that draws content with the font F1 (and G1, without widths). */
function page(doc: PDFDocument, content: string, extra: Record<string, unknown> = {}): PDFPage {
  const p = doc.addPage([SIZE, SIZE]);
  const ctx = doc.context;
  p.node.set(PDFName.of("Resources"), ctx.obj({ Font: { F1: font(doc), G1: font(doc, false) }, ...extra }));
  p.node.set(PDFName.of("Contents"), ctx.register(ctx.stream(content)));
  return p;
}

async function single(content: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  page(doc, content);
  return doc.save();
}

/** strip takes zones off a page of a PDF; others are all the page's blocks. */
async function strip(bytes: Uint8Array, zones: Zone[], others: Rect[] = zones.map((z) => z.own), pageNo = 1) {
  const doc = await PDFDocument.load(bytes);
  const found = stripText(doc.getPages()[pageNo - 1]!, T, zones, others);
  return { found, bytes: await doc.save(), doc };
}
const zone = (r: Rect): Zone => ({ area: r, own: r });

/** The text pdf.js finds on a page: each item with where it starts, in top-left units. */
async function text(bytes: Uint8Array, pageNo = 1): Promise<{ str: string; x: number; y: number }[]> {
  const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  const content = await (await pdf.getPage(pageNo)).getTextContent();
  const items = content.items as { str: string; transform: number[] }[];
  return items.filter((i) => i.str.trim()).map((i) => ({ str: i.str, x: i.transform[4]!, y: SIZE - i.transform[5]! }));
}
const words = async (bytes: Uint8Array, pageNo = 1) => (await text(bytes, pageNo)).map((i) => i.str).join("|");

/** The decoded content of a page, all its streams. */
function contentOf(doc: PDFDocument, pageNo = 1): string {
  const c = doc.getPages()[pageNo - 1]!.node.Contents();
  const streams = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c];
  return streams.map((s) => new TextDecoder("latin1").decode(decodePDFRawStream(s as PDFRawStream).decode())).join("\n");
}

describe("parseOps", () => {
  it("reads operators with their operands and where they are", () => {
    const src = "q 1 0 0 1 2 3 cm BT /F1 10 Tf [(a\\)b) -20 <4142>] TJ (x\\101) ' ET % note\nQ";
    const ops = parseOps(new TextEncoder().encode(src));
    expect(ops.map((o) => o.op)).toEqual(["q", "cm", "BT", "Tf", "TJ", "'", "ET", "Q"]);
    const tj = ops[4]!;
    expect(src.slice(tj.start, tj.end)).toBe("[(a\\)b) -20 <4142>] TJ");
    const [arr] = tj.args as [unknown[]];
    expect(new TextDecoder().decode(arr[0] as Uint8Array)).toBe("a)b");
    expect(arr[1]).toBe(-20);
    expect(new TextDecoder().decode(arr[2] as Uint8Array)).toBe("AB");
    expect(new TextDecoder().decode(ops[5]!.args[0] as Uint8Array)).toBe("xA");
  });

  it("skips an inline image's data", () => {
    const src = "q BI /W 2 /H 1 /CS /G /BPC 8 ID \u0000Eÿ EI Q BT ET";
    expect(parseOps(new TextEncoder().encode(src)).map((o) => o.op)).toEqual(["q", "BI", "Q", "BT", "ET"]);
  });

  it("throws on what is not a content stream", () => {
    expect(() => parseOps(new TextEncoder().encode("BT (open Tj ET"))).toThrow();
    expect(() => parseOps(new TextEncoder().encode("BT [(a) Tj ET"))).toThrow();
  });
});

describe("stripText", () => {
  // A paragraph of two lines at the top, a line outside it below.
  const para = "BT /F1 10 Tf 20 250 Td (Inside one) Tj 0 -12 Td (Inside two) Tj ET BT /F1 10 Tf 20 100 Td (Outside) Tj ET";
  // The paragraph's block: x 20 to 80, y from 40 to 66, top-left.
  const block = { x: 18, y: 40, w: 64, h: 26 };

  it("takes off the words in a block and keeps those outside, where they were", async () => {
    const orig = await single(para);
    const { found, bytes } = await strip(orig, [zone(block)]);
    // Spaces are glyphs too: 10 a line.
    expect(found).toEqual([20]);
    expect(await words(bytes)).toBe("Outside");
    expect(await text(bytes)).toEqual((await text(orig)).filter((i) => i.str === "Outside"));
  });

  it("keeps the words of a block another block's zone runs into", async () => {
    // The zone of the first takes the whole page; the second block is not translated.
    const other = { x: 18, y: 190, w: 60, h: 14 };
    const { bytes } = await strip(await single(para), [{ area: { x: 0, y: 0, w: 300, h: 300 }, own: block }], [block, other]);
    expect(await words(bytes)).toBe("Outside");
    const { bytes: none } = await strip(await single(para), [{ area: { x: 0, y: 0, w: 300, h: 300 }, own: block }], [block]);
    expect(await words(none)).toBe("");
  });

  it("takes glyphs out of a TJ array and keeps the next ones in place", async () => {
    // H e l: 20 to 35; -500 moves by 5; l o: 40 to 50; 200 moves back by 2: World from 48.
    // The ! after it, in a size of its own for pdf.js to read apart, at 73.
    const orig = await single("BT /F1 10 Tf 20 250 Td [(Hel) -500 (lo) 200 (World)] TJ /F1 8 Tf (!) Tj ET");
    const { found, bytes, doc } = await strip(orig, [zone({ x: 38, y: 40, w: 11, h: 15 })]);
    expect(found).toEqual([2]);
    // lo's place, 10, as a number: -500 - 1000 + 200.
    expect(contentOf(doc)).toContain("[<48656c> -1300 <576f726c64>] TJ");
    const after = await text(bytes);
    expect(after.map((i) => i.str).join("").replaceAll(" ", "")).toBe("HelWorld!");
    // ! where it was, as pdf.js reads the original.
    const bang = (await text(orig)).find((i) => i.str === "!")!;
    expect(bang.x).toBeCloseTo(73, 3);
    expect(after.find((i) => i.str === "!")).toEqual(bang);
  });

  it("splits a string across a block's edge by its glyphs, and keeps a mark next to the block", async () => {
    // "Hello World" from 20: Hello is 20 to 45, World 50 to 75. A footnote
    // mark, raised and small, just after the block.
    const orig = await single("BT /F1 10 Tf 20 250 Td (Hello World) Tj /F1 6 Tf 5 Ts (1) Tj ET");
    const { found, bytes } = await strip(orig, [zone({ x: 18, y: 40, w: 27, h: 15 })]);
    // H e l l o: their centres 22.5 … 42.5; the space's, 47.5, is outside.
    expect(found).toEqual([5]);
    const after = await text(bytes);
    expect(after.map((i) => i.str).join("").trim()).toBe("World1");
    const w = after.find((i) => i.str.includes("World"))!;
    expect(w.x + 5 * w.str.indexOf("W")).toBeCloseTo(50, 3);
    // The mark: after World, at 75.
    const orig1 = (await text(orig)).find((i) => i.str === "1");
    expect(after.find((i) => i.str === "1")).toEqual(orig1);
  });

  it("keeps the line moves of ' and \"", async () => {
    // ' and " move to the next line first, by TL; " sets word and
    // character spacing, which the next lines keep. Lines at 50, 62, 74, 86, 98.
    const orig = await single("BT /F1 10 Tf 12 TL 20 250 Td (Gone) Tj (Also gone) ' 2 1 (Gone too) \" (Kept here) ' (Last) ' ET");
    const { found, bytes, doc } = await strip(orig, [zone({ x: 18, y: 40, w: 120, h: 34 })]);
    expect(found).toEqual([21]);
    expect(contentOf(doc)).toMatch(/ T\* \[-?\d+\] TJ +2 Tw 1 Tc T\* \[-?\d+\] TJ +\(Kept here\) '/);
    // Word spacing parts "Kept" from "here" for pdf.js: the lines from 86 on.
    expect(await text(bytes)).toEqual((await text(orig)).filter((i) => i.y > 80));
  });

  it("takes glyphs off a form drawn in a block, in a copy, and keeps the form where it is drawn elsewhere", async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const f1 = font(doc);
    // Drawn at twice its size by its matrix: "Form" is 40 wide at size 10.
    const form = ctx.register(ctx.stream("BT /F1 10 Tf 0 0 Td (Form) Tj ET", {
      Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 20], Matrix: [2, 0, 0, 2, 0, 0], Resources: { Font: { F1: f1 } },
    }));
    const xobjects = ctx.register(ctx.obj({ X: form }));
    // Twice on the first page, in the block and below it; once on the second.
    for (const content of ["q 1 0 0 1 20 250 cm /X Do Q q 1 0 0 1 20 100 cm /X Do Q", "q 1 0 0 1 20 250 cm /X Do Q"]) {
      const p = doc.addPage([SIZE, SIZE]);
      p.node.set(PDFName.of("Resources"), ctx.obj({ XObject: xobjects }));
      p.node.set(PDFName.of("Contents"), ctx.register(ctx.stream(content)));
    }
    const orig = await doc.save();
    const before = await PDFDocument.load(orig);
    const formBytes = (d: PDFDocument) => decodePDFRawStream(d.context.lookup(form) as PDFRawStream).decode();
    const { found, bytes, doc: out } = await strip(orig, [zone({ x: 18, y: 30, w: 90, h: 25 })]);
    expect(found).toEqual([4]);
    expect(await words(bytes, 1)).toBe("Form");
    expect((await text(bytes, 1))[0]).toEqual((await text(orig, 1))[1]);
    // The second page, which draws the same form, keeps it.
    expect(await words(bytes, 2)).toBe("Form");
    expect(formBytes(out)).toEqual(formBytes(before));
    const names = out.context.lookup(xobjects, PDFDict).keys().map((k) => k.decodeText());
    expect(names).toEqual(["X", "X.t"]);
    expect(contentOf(out, 1)).toContain("/X.t Do");
    expect(contentOf(out, 2)).not.toContain("X.t");
  });

  it("takes glyphs off a Type 0 font by its codes and widths", async () => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const sans = await doc.embedFont(liberation, { subset: true });
    const p = doc.addPage([SIZE, SIZE]);
    p.drawText("Alpha Beta", { x: 20, y: 250, size: 10, font: sans });
    const orig = await doc.save();
    const alpha = sans.widthOfTextAtSize("Alpha ", 10);
    const { found, bytes } = await strip(orig, [zone({ x: 18, y: 40, w: alpha - 1, h: 15 })]);
    expect(found).toEqual([5]);
    const b = (await text(bytes))[0]!;
    expect(b.str.trim()).toBe("Beta");
    expect(b.x + sans.widthOfTextAtSize(b.str.slice(0, b.str.indexOf("B")), 10)).toBeCloseTo(20 + alpha, 2);
  });

  it("draws the glyphs of a font without widths invisibly, which keeps the next ones in place", async () => {
    const orig = await single("BT /G1 10 Tf 20 250 Td (Hello World) Tj ET");
    const { found, doc } = await strip(orig, [zone({ x: 18, y: 40, w: 27, h: 15 })]);
    expect(found).toEqual([5]);
    expect(contentOf(doc)).toContain("3 Tr [<48656c6c6f>] TJ 0 Tr [<20576f726c64>] TJ");
  });

  it("finds none in a block of outlines or of invisible text, and leaves both", async () => {
    // A scan's words: an image (here a shape) under invisible text.
    const content = "0 g 20 245 50 10 re f BT 3 Tr /F1 10 Tf 20 250 Td (Scanned) Tj ET";
    const { found, doc } = await strip(await single(content), [zone({ x: 18, y: 40, w: 64, h: 20 })]);
    expect(found).toEqual([0]);
    // The invisible words go all the same, not to be found in the export.
    expect(contentOf(doc)).toContain("20 245 50 10 re f");
    expect(contentOf(doc)).not.toContain("<5363616e6e6564>");
  });

  it("throws on a page it cannot read", async () => {
    const doc = await PDFDocument.load(await single("BT /F1 10 Tf 20 250 Td (Broken Tj ET"));
    expect(() => stripText(doc.getPages()[0]!, T, [zone(block)], [block])).toThrow();
  });

  it("erases stroked and filled underline rules in translated blocks and keeps all other rules", async () => {
    // Translated block at y=40..60 (PDF y=240..260), with a stroked underline (cm + w + m l S)
    // and a filled underline (re f). Also: footnote rule, table rule, shaded box, curved path,
    // rotated line, and an untranslated block's underline.
    const content = [
      // Shaded background box
      "0.9 0.9 0.9 rg 15 230 200 40 re f 0 g",
      // Translated text + stroked underline via cm (matches LaTeX \underline)
      "BT /F1 10 Tf 20 250 Td (Underlined text) Tj ET",
      "q 1 0 0 1 20 247 cm 0.4 w 0 0 m 75 0 l S Q",
      // Filled thin rectangle underline via re f
      "105 246.8 40 0.4 re f",
      // Table rule (not in underlines)
      "q 1 0 0 1 20 200 cm 0.8 w 0 0 m 200 0 l S Q",
      // Footnote rule (not in underlines)
      "q 1 0 0 1 20 80 cm 0.4 w 0 0 m 120 0 l S Q",
      // Fraction bar (not in underlines)
      "160 253 10 0.4 re f",
      // Untranslated block's underline (not in zones)
      "BT /F1 10 Tf 20 150 Td (Kept) Tj ET",
      "q 1 0 0 1 20 147 cm 0.4 w 0 0 m 20 0 l S Q",
    ].join("\n");
    const u1: Rect = { x: 20, y: 300 - 247 - 0.2, w: 75, h: 0.4 };
    const u2: Rect = { x: 105, y: 300 - 247.2, w: 40, h: 0.4 };
    const trBlock = { x: 18, y: 40, w: 140, h: 20 };
    const keptBlock = { x: 18, y: 140, w: 40, h: 20 };
    const orig = await single(content);
    const { found, bytes, doc } = await strip(orig, [{ area: trBlock, own: trBlock, underlines: [u1, u2] }], [trBlock, keptBlock]);
    expect(found).toEqual([15]);
    expect(await words(bytes)).toBe("Kept");
    // Shaded box stays byte-for-byte.
    expect(contentOf(doc)).toContain("15 230 200 40 re f");
    // Check remaining thin horizontal rules via pdf.js's rulesOf:
    // the 2 underlines are gone; table rule (y=100), footnote rule (y=220),
    // fraction bar (y=46.6..47), and untranslated block's underline (y=152.8..153.2) stay.
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const p = await pdf.getPage(1);
    const ops = await p.getOperatorList({ annotationMode: 0 });
    const left = rulesOf(ops.fnArray, ops.argsArray, T).map((r) => [Math.round(r.x0), Math.round(r.x1), Math.round(r.y0 * 10) / 10]);
    expect(left).toEqual([
      [20, 220, 99.6],
      [20, 140, 219.8],
      [160, 170, 46.6],
      [20, 40, 152.8],
    ]);
  });

  it("drops only the underline subpath from a mixed multi-subpath path, and keeps clips intact", async () => {
    // One f paints both an underline (20..95 at PDF y=246.8) and a table rule (20..220 at PDF y=200).
    // Also a clipped underline (W n + re f) and a W f path.
    const content = [
      "BT /F1 10 Tf 20 250 Td (Hello) Tj ET",
      "20 246.8 75 0.4 re 20 200 200 0.5 re f",
      "q 20 230 50 20 re W n 20 235 100 0.4 re f Q",
    ].join("\n");
    const u1: Rect = { x: 20, y: 300 - 247.2, w: 75, h: 0.4 };
    // Clipped to x=20..70 (width 50) by the clip rect 20 230 50 20
    const uClipped: Rect = { x: 20, y: 300 - 235.4, w: 50, h: 0.4 };
    const trBlock = { x: 18, y: 40, w: 80, h: 20 };
    const { bytes } = await strip(await single(content), [{ area: trBlock, own: trBlock, underlines: [u1, uClipped] }], [trBlock]);
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const p = await pdf.getPage(1);
    const ops = await p.getOperatorList({ annotationMode: 0 });
    const left = rulesOf(ops.fnArray, ops.argsArray, T).map((r) => [Math.round(r.x0), Math.round(r.x1), Math.round(r.y0 * 10) / 10]);
    expect(left).toEqual([[20, 220, 99.5]]);
  });

  it("erases an underline inside a Form XObject in a copy, leaving other uses of the form untouched", async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const f1 = font(doc);
    const form = ctx.register(ctx.stream("BT /F1 10 Tf 0 3 Td (Form) Tj ET 0 0 m 20 0 l 0.4 w S", {
      Type: "XObject", Subtype: "Form", BBox: [0, -5, 100, 20], Resources: { Font: { F1: f1 } },
    }));
    const xobjects = ctx.register(ctx.obj({ X: form }));
    const p = doc.addPage([SIZE, SIZE]);
    p.node.set(PDFName.of("Resources"), ctx.obj({ XObject: xobjects }));
    // Drawn once at y=247 (translated) and once at y=100 (untranslated).
    p.node.set(PDFName.of("Contents"), ctx.register(ctx.stream("q 1 0 0 1 20 247 cm /X Do Q q 1 0 0 1 20 100 cm /X Do Q")));
    const orig = await doc.save();
    const u: Rect = { x: 20, y: 300 - 247 - 0.2, w: 20, h: 0.4 };
    const trBlock = { x: 18, y: 40, w: 30, h: 20 };
    const { found, bytes } = await strip(orig, [{ area: trBlock, own: trBlock, underlines: [u] }], [trBlock]);
    expect(found).toEqual([4]);
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const pg = await pdf.getPage(1);
    const ops = await pg.getOperatorList({ annotationMode: 0 });
    const left = rulesOf(ops.fnArray, ops.argsArray, T).map((r) => [Math.round(r.x0), Math.round(r.x1), Math.round(r.y0 * 10) / 10]);
    // Only the untranslated invocation's underline at y=200 stays.
    expect(left).toEqual([[20, 40, 199.8]]);
  });
});

describe("exportPDF without white boxes", () => {
  const blockOf = (id: number, r: Rect) => ({ id, page: 1, ...r, size: 10, lines: 1, kind: "text", text: "" });
  const pages = [{ transform: T, width: SIZE, height: SIZE }];
  // A shaded box behind a translated paragraph and an untranslated one.
  const shaded = "0.9 0.92 0.95 rg 10 150 280 140 re f 0 g BT /F1 10 Tf 20 250 Td (Translated words) Tj ET BT /F1 10 Tf 20 200 Td (Kept words) Tj ET";
  const translated = blockOf(0, { x: 18, y: 40, w: 90, h: 14 });
  const kept = blockOf(1, { x: 18, y: 90, w: 60, h: 14 });
  const run = async (original: Uint8Array, backdrop?: (page: number, boxes: Rect[]) => Promise<([number, number, number] | null)[]>) => {
    const out = await exportPDF({
      original, pages, blocks: [translated, kept], items: new Map([[0, "Set in place"]]),
      regular: liberation, bold: liberation, bilingual: false, ...(backdrop ? { backdrop } : {}),
    });
    return { bytes: out.translated, doc: await PDFDocument.load(out.translated) };
  };

  it("takes the translated words off, keeps the untranslated ones and the shading, and draws no box", async () => {
    let asked = false;
    const { bytes, doc } = await run(await single(shaded), async () => ((asked = true), []));
    expect(await words(bytes)).toBe("Kept words|Set in place");
    const content = contentOf(doc);
    expect(content).toContain("0.9 0.92 0.95 rg 10 150 280 140 re f");
    // No rectangle (pdf-lib's start at 0 0 m) but the shading.
    expect(content).not.toMatch(/\b0 0 m\b/);
    expect(asked).toBe(false);
  });

  it("covers a block in the colour under it when the page cannot be read", async () => {
    const broken = shaded.replace("(Kept words) Tj", "(Kept words Tj");
    let boxes: Rect[] = [];
    const { doc } = await run(await single(broken), async (_, b) => ((boxes = b), [[230, 235, 242]]));
    expect(boxes).toEqual([{ x: 18, y: 40, w: 90, h: 14 }]);
    expect(contentOf(doc)).toMatch(/0\.9019\d* 0\.9215\d* 0\.949\d* rg[^Q]*1 0 0 1 18 [\d.]+ cm[^Q]*0 0 m[^Q]*\bf\b/);
  });

  it("covers a block whose words are not text, and in white without colours", async () => {
    const outlines = "0 g 20 245 80 10 re f BT /F1 10 Tf 20 200 Td (Kept words) Tj ET";
    const { bytes, doc } = await run(await single(outlines));
    expect(await words(bytes)).toBe("Kept words|Set in place");
    expect(contentOf(doc)).toMatch(/1 1 1 rg[^Q]*1 0 0 1 18 [\d.]+ cm[^Q]*0 0 m[^Q]*\bf\b/);
  });

  it("moves the links of a block whose words went onto the translation", async () => {
    const doc = await PDFDocument.create();
    const p = page(doc, "BT /F1 10 Tf 20 250 Td (See Guava here) Tj ET BT /F1 10 Tf 20 100 Td (Other) Tj ET");
    const ctx = doc.context;
    const link = (rect: number[]) => ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: rect, A: { S: "URI", URI: "https://example.org" } }));
    // On "Guava", a name the translation keeps, and on "Other", outside the block.
    p.node.set(PDFName.of("Annots"), ctx.obj([link([40, 248, 65, 260]), link([20, 98, 50, 110])]));
    const site: PageLink = { rect: toRect(T, [40, 248, 65, 260]), dest: "guava", text: "Guava", label: "", pre: "See ", post: " here" };
    const out = await exportPDF({
      original: await doc.save(), pages: [{ ...pages[0]!, links: [site] }], blocks: [{ ...blockOf(0, { x: 18, y: 38, w: 100, h: 16 }), text: "See Guava here" }],
      items: new Map([[0, "Look at Guava now"]]), regular: liberation, bold: liberation, bilingual: false,
    });
    const res = await PDFDocument.load(out.translated);
    expect(await words(out.translated)).toBe("Other|Look at Guava now");
    const rects = (res.getPages()[0]!.node.Annots()?.asArray() ?? []).map((r) =>
      (res.context.lookup(r, PDFDict).lookup(PDFName.of("Rect"), PDFArray)).asArray().map((n) => Number(n.toString())));
    // The one on Other stays; the one on Guava goes onto the translation's Guava.
    expect(rects[0]).toEqual([20, 98, 50, 110]);
    expect(rects).toHaveLength(2);
    expect(rects[1]![0]).toBeGreaterThan(20 + 30);
  });

  it("erases the original underline and keeps only the translation's underline and unrelated rules", async () => {
    const content = [
      "BT /F1 10 Tf 20 250 Td (Sparsity for small cache) Tj ET",
      "q 1 0 0 1 20 247 cm [] 0 d 0.4 w 0 0 m 120 0 l S Q",
      // Footnote rule below
      "q 1 0 0 1 20 80 cm 0.4 w 0 0 m 140 0 l S Q",
    ].join("\n");
    const origUnderline: Rect = { x: 20, y: 300 - 247 - 0.2, w: 120, h: 0.4 };
    const blk = { ...blockOf(0, { x: 18, y: 40, w: 200, h: 16 }), text: "<u>Sparsity for small cache</u>", underlines: [origUnderline] };
    const out = await exportPDF({
      original: await single(content),
      pages,
      blocks: [blk],
      items: new Map([[0, "<u>Short</u>: ok"]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const pdf = await pdfjs.getDocument({ data: out.translated.slice(), verbosity: 0 }).promise;
    const pg = await pdf.getPage(1);
    const ops = await pg.getOperatorList({ annotationMode: 0 });
    const left = rulesOf(ops.fnArray, ops.argsArray, T);
    // Exactly two rules remain: the footnote rule (y≈220, w=140) and the translation's short underline (w<40).
    // The original 120pt underline at y≈52.8 is gone.
    expect(left).toHaveLength(2);
    expect(left.some((r) => Math.abs(r.x1 - r.x0 - 120) < 2 && Math.abs(r.y0 - 52.8) < 1)).toBe(false);
    expect(left.some((r) => Math.abs(r.x1 - r.x0 - 140) < 1 && Math.abs(r.y0 - 219.8) < 1)).toBe(true);
    expect(left.some((r) => r.y0 < 60 && r.x1 - r.x0 < 40)).toBe(true);
  });
});
