// Figures drawn as boxes (#147): their labels are parted by the frames'
// edges and by their look, and carry their code and colours.
import { describe, expect, it } from "vitest";
import { analyze, boldFont, edgesOf, LAYOUT_VERSION, linesOf, plainInk, writeTags, type Frame, type PageText, type Rule, type TextItem } from "./layout";

const fonts: PageText["fonts"] = {
  rm: { name: "ABCDEF+NimbusRomNo9L-Regu" },
  it: { name: "ABCDEF+NimbusRomNo9L-ReguItal" },
  bf: { name: "ABCDEF+NimbusRomNo9L-Medi" },
  tt: { name: "ABCDEF+SFTT1000", mono: true },
  av: { name: "AAAAAB+Avenir-Book" },
  avo: { name: "AAAAAD+Avenir-BookOblique" },
  co: { name: "AAAAAF+Consolas", mono: true },
};

/** A piece of text: its font, its text, where it starts (x, and its
 * baseline, in top-left page units), its size, colour and whether it is
 * drawn heavy (faux bold). Characters are half their size wide. */
type Piece = { font: string; str: string; x: number; base: number; size?: number; color?: string | string[]; heavy?: boolean | boolean[] };

const GREEN = "#7aa044";

/** body is a column of prose, to make Nimbus at 10 points the body text. */
function body(top: number): Piece[] {
  const out: Piece[] = [];
  for (let k = 0; k < 8; k++)
    out.push({ font: "rm", str: "and so the text of the paragraph goes on for a good while longer, as prose does", x: 72, base: top + 12 * k, size: 10 });
  return out;
}

function page(pieces: Piece[], frames: Frame[] = [], links: Rule[] = []): PageText {
  const items: TextItem[] = pieces.map(({ font, str, x, base, size = 10, color, heavy }) => ({
    str, fontName: font, width: str.length * size * 0.5, transform: [size, 0, 0, size, x, 792 - base],
    ...(color !== undefined ? { color } : {}), ...(heavy !== undefined ? { heavy } : {}),
  }));
  return { width: 612, height: 792, viewportTransform: [1, 0, 0, -1, 0, 792], items, fonts, frames, links };
}

/** The left panel of Guava's Figure 2: a grey panel over its drop shadow,
 * labels drawn heavy, values in green Consolas, and a caption under it. */
function panel(frames = true): PageText {
  const box = (x0: number, y0: number, x1: number, y1: number): Frame => ({ x0, y0, x1, y1, fill: true, shows: true });
  return page(
    [
      { font: "av", str: "RGB image:", x: 204, base: 113.5, size: 8.4, heavy: [...Array(9).fill(true), false] },
      { font: "av", str: "End-effector state:", x: 203, base: 189, size: 8.4, heavy: [...Array(18).fill(true), false] },
      { font: "co", str: "[x,y,z,rx,ry,rz,w]", x: 203, base: 199.2, size: 7.6, color: GREEN },
      { font: "av", str: "Prev tool output:", x: 203.6, base: 212.3, size: 8.4, heavy: [...Array(16).fill(true), false] },
      { font: "co", str: "aligned above red cube", x: 203.6, base: 222.9, size: 7.6, color: GREEN },
      { font: "co", str: "with small clearance…", x: 203.6, base: 232.5, size: 7.6, color: GREEN },
      { font: "av", str: "Current & history observation", x: 191.5, base: 246.6, size: 8.5 },
      ...body(400),
    ],
    frames ? [box(191, 96, 292, 229.7), box(199.6, 102, 300.8, 235.9)] : [],
  );
}

const texts = (p: PageText) => analyze([p]).blocks.map((b) => b.text);

describe("figures drawn as boxes", () => {
  it("parts a figure's labels at its panel's edge and where their look changes, a label's value on a line of its own", () => {
    const t = texts(panel());
    expect(t.slice(0, 4)).toEqual([
      "<b>RGB image</b>:",
      `<b>End-effector state</b>:\n<code><c=${GREEN}>[x,y,z,rx,ry,rz,w]</c></code>`,
      `<b>Prev tool output</b>:\n<code><c=${GREEN}>aligned above red cube with small clearance...</c></code>`,
      "Current & history observation",
    ]);
  });

  it("takes no edge for one a fill painted over hides: the drop shadow's under the panel", () => {
    // The shadow's bottom edge runs through the panel, between the value's
    // two lines; the panel hides it.
    const t = texts(panel());
    expect(t.some((x) => x.includes("aligned above red cube with small clearance"))).toBe(true);
    const p = panel();
    const shadow = edgesOf(p).h.filter((e) => Math.abs(e.at - 229.7) < 0.01);
    expect(shadow.every((e) => e.to <= 199.6 + 0.01)).toBe(true);
  });

  it("joins the same labels without frames, as before", () => {
    const t = texts(panel(false));
    expect(t.some((x) => x.includes("End-effector state") && x.includes("Prev tool output"))).toBe(true);
  });

  it("keeps a label with a value of another look, and a box's title, apart from its text", () => {
    const frame: Frame = { x0: 310, y0: 100, x1: 430, y1: 240, fill: true, shows: true };
    const t = texts(page([
      { font: "av", str: "Think:", x: 321, base: 141.5, size: 8.4, heavy: [true, true, true, true, true, false] },
      { font: "avo", str: "The gripper is once again", x: 321, base: 152.1, size: 7.6 },
      { font: "avo", str: "centered above the red", x: 321, base: 160.8, size: 7.6 },
      { font: "bf", str: "Tool Calling", x: 321, base: 180, size: 8 },
      { font: "rm", str: "Call exactly one tool in", x: 321, base: 190, size: 9 },
      { font: "rm", str: "every response you give.", x: 321, base: 200, size: 9 },
      ...body(400),
    ], [frame]));
    expect(t.slice(0, 3)).toEqual([
      "<b>Think</b>:\n<i>The gripper is once again centered above the red</i>",
      "<b>Tool Calling</b>",
      "Call exactly one tool in every response you give.",
    ]);
  });

  it("leaves a paragraph whole, its code and coloured words marked, but not a link's colour", () => {
    const p = page([
      { font: "rm", str: "We call the function ", x: 72, base: 100 },
      { font: "tt", str: "generate()", x: 177, base: 100 },
      { font: "rm", str: " at every step of", x: 227, base: 100 },
      { font: "tt", str: "the_loop", x: 72, base: 112 },
      { font: "rm", str: " as shown in red here and in Smith (2020) too.", x: 112, base: 112, color: [...Array(13).fill("#000000"), ...Array(3).fill("#cc0000"), ...Array(13).fill("#000000"), ...Array(12).fill("#6289a9"), ...Array(5).fill("#000000")] },
      ...body(300),
    ], [], [{ x0: 112 + 29 * 5 - 1, x1: 112 + 41 * 5 + 1, y0: 104, y1: 114 }]);
    expect(texts(p)[0]).toBe(
      "We call the function <code>generate()</code> at every step of <code>the_loop</code> as shown in <c=#cc0000>red</c> here and in Smith (2020) too.",
    );
  });

  it("leaves a paragraph in a shaded box whole where its sentence goes on in another look", () => {
    const frame: Frame = { x0: 60, y0: 80, x1: 560, y1: 140, fill: true, shows: true };
    const t = texts(page([
      { font: "it", str: "Theorem 1. Let the cache hold k tokens and let the", x: 72, base: 100 },
      { font: "rm", str: "budget be fixed for every step of the decoding loop.", x: 72, base: 112 },
      ...body(300),
    ], [frame]));
    expect(t[0]).toBe("<i>Theorem 1. Let the cache hold k tokens and let the</i> budget be fixed for every step of the decoding loop.");
  });

  it("does not part a line at a box around one word", () => {
    const hl: Frame = { x0: 150, y0: 90, x1: 209, y1: 103, fill: true, shows: true };
    const l = linesOf(page([
      { font: "rm", str: "a line with one", x: 72, base: 100 },
      { font: "rm", str: "highlighted", x: 152, base: 100 },
      { font: "rm", str: " word in it", x: 207, base: 100 },
    ], [hl]));
    expect(l.map((x) => x.text)).toEqual(["a line with one highlighted word in it"]);
    // As tall as a panel, the box's side would part the line there.
    const tall = linesOf(page([
      { font: "rm", str: "a line with one", x: 72, base: 100 },
      { font: "rm", str: "highlighted", x: 152, base: 100 },
    ], [{ ...hl, y0: 60, y1: 140 }]));
    expect(tall.map((x) => x.text)).toEqual(["a line with one", "highlighted"]);
  });

  it("parts the pieces of a line at a panel's side", () => {
    const left: Frame = { x0: 60, y0: 80, x1: 152, y1: 160, fill: true, shows: true };
    const pieces = [
      { font: "rm", str: "Left panel", x: 100, base: 100 },
      { font: "rm", str: "right side", x: 156, base: 100 },
    ];
    expect(linesOf(page(pieces, [left])).map((x) => x.text)).toEqual(["Left panel", "right side"]);
    expect(linesOf(page(pieces)).map((x) => x.text)).toEqual(["Left panel right side"]);
  });

  it("takes no edge from an image, whose ground may not show", () => {
    const icon: Frame = { x0: 98, y0: 106.8, x1: 171, y1: 180, fill: false, shows: true, image: true };
    const frame: Frame = { x0: 76, y0: 68, x1: 280, y1: 212, fill: true, shows: true };
    const t = texts(page([
      { font: "av", str: "Reasoning", x: 108, base: 103.6, size: 8.3 },
      { font: "av", str: "& tool call", x: 108, base: 114.4, size: 8.3 },
      ...body(400),
    ], [frame, icon]));
    expect(t[0]).toBe("Reasoning & tool call");
  });
});

describe("inks and tags", () => {
  it("takes black, near-black and white for the ink, and other colours for colours", () => {
    for (const c of ["#000000", "#1c2b33", "#333333", "#242424", "#ffffff", "#f2f2f2", ""]) expect(plainInk(c), c).toBe(true);
    for (const c of ["#7aa044", "#c00000", "#6289a9", "#808080", "#ed7d31"]) expect(plainInk(c), c).toBe(false);
  });

  it("writes colours as spans of one colour each, and code around them", () => {
    const C = 8;
    const K = 16;
    const s = "f(“red”)";
    const colors = [..."f(“"].map(() => "#70ad47").concat([..."red"].map(() => "#c00000"), [..."”)"].map(() => "#70ad47"));
    expect(writeTags([...s], [...s].map(() => C | K), colors)).toBe("<code><c=#70ad47>f(“</c><c=#c00000>red</c><c=#70ad47>”)</c></code>");
    expect(writeTags([..."ab c"], [K, K, 0, 1], ["#123456", "#123456", "", ""])).toBe("<c=#123456>ab</c> <b>c</b>");
  });

  it("reads abbreviated weights as bold", () => {
    for (const n of ["OptimisticDisp-Bd", "Helvetica-Hv", "Foo-SmBd", "Foo-BdIt"]) expect(boldFont({ name: `ABCDEF+${n}` }), n).toBe(true);
    for (const n of ["Avenir-Book", "Avenir-Bk", "Bodoni-Roman"]) expect(boldFont({ name: `ABCDEF+${n}` }), n).toBe(false);
  });

  it("is a new version of the layout", () => {
    expect(LAYOUT_VERSION).toBeGreaterThanOrEqual(14);
  });
});
