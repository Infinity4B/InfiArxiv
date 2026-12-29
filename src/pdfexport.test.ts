import fontkit from "@pdf-lib/fontkit";
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { HEITI_BOLD_STROKE } from "./appearance";
import { markLinks, matchLinks, toRect, type PageLink } from "./links";
import { atomsOf, breakLines, exportPDF, inFaces, latex, lineOffsets, lineSpacing, linkRects, runsOf, setBlock, underlineRects, type Metrics } from "./pdfexport";
import { paintOf, rulesOf } from "./pagetext";

// A stand-in font: Chinese characters and full-width punctuation are 1 wide,
// everything else 0.5.
const wide = /[⺀-鿿豈-﫿　-〿＀-￯]/;
const font = (name: string): Metrics & { name: string } => ({
  name,
  width: (t) => [...t].reduce((w, ch) => w + (wide.test(ch) ? 1 : 0.5), 0),
  has: () => true,
});
// pdf.js's own Liberation Sans, for whole exports: Chinese is dropped, the rest is set.
const fs = (await import("node:fs" as string)) as { readFileSync(path: URL): Uint8Array };
const liberation = fs.readFileSync(new URL("../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url));
const liberationBold = fs.readFileSync(new URL("../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf", import.meta.url));
const regular = font("regular");
const bold = font("bold");

const lines = (text: string, max: number) =>
  breakLines(atomsOf(runsOf(text), regular, bold), max).map((l) => l.atoms.map((a) => a.text).join(""));

const NO_START = /^[，。、；：？！）」』”’》〉】,.;:!?)]/;
const NO_END = /[（「『“‘《〈【(]$/;

/** Every width from narrow to wide enough for the whole text. The narrowest
 * still fits the longest chain that may not break, "representations；". */
function eachWidth(text: string, check: (ls: string[], max: number) => void) {
  for (let max = 9; max <= 45; max += 0.25) check(lines(text, max), max);
}

describe("breakLines", () => {
  it("keeps the text and its order", () => {
    // Spaces where a line breaks go.
    const text = "这表明存在少量的 token，称为重击者（$H_2$）。$H_2$ 为摆脱组合搜索问题提供了机会。";
    const want = "这表明存在少量的token，称为重击者（H2）。H2为摆脱组合搜索问题提供了机会。";
    eachWidth(text, (ls) => expect(ls.join("").replaceAll(" ", "")).toBe(want));
  });

  it("does not break before ） after a subscript: （$H_2$）。", () => {
    const text = "这表明存在少量的贡献大部分价值的 token，称为重击者（$H_2$）。$H_2$ 为摆脱组合搜索问题提供了机会。";
    eachWidth(text, (ls, max) => {
      for (const l of ls) {
        expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_START);
        expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_END);
      }
      expect(ls.some((l) => l.includes("（H2）。")), `max ${max}: ${ls.join(" | ")}`).toBe(true);
    });
  });

  it("keeps the subscript with its letter", () => {
    eachWidth("重击者重击者重击者重击者 $H_2$ 为摆脱组合搜索问题", (ls) => {
      expect(ls.some((l) => l.includes("H2"))).toBe(true);
    });
  });

  it("does not start a line with ： after bold: <b>粗体</b>：", () => {
    const text = "我们给出两个<b>主要结果</b>：第一，稀疏性；第二，<b>重击者</b>。这些都很重要。";
    eachWidth(text, (ls, max) => {
      for (const l of ls) expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_START);
    });
  });

  it("does not start a line with ， after a long word: embeddings，", () => {
    const text = "我们使用预训练的 embeddings，并在 Transformer。之后再微调 representations；最后评估。";
    eachWidth(text, (ls, max) => {
      for (const l of ls) expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_START);
    });
  });

  it("does not end a line with （ or start one with ） after math", () => {
    const text = "一二三四五六七八九十（$x^2$，$\\alpha$。）一二三四五六七八九十（$y_i$）";
    eachWidth(text, (ls, max) => {
      for (const l of ls) {
        expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_START);
        expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_END);
      }
    });
  });

  it("draws glued atoms in their own script and face", () => {
    const atoms = atomsOf(runsOf("者（$H_2$）。<b>结果</b>："), regular, bold);
    expect(atoms.map((a) => [a.text, a.script, (a.face as typeof regular).name, !!a.glue])).toEqual([
      ["者", 0, "regular", false],
      ["（", 0, "regular", false],
      ["H", 0, "regular", true],
      ["2", -1, "regular", true],
      ["）", 0, "regular", true],
      ["。", 0, "regular", true],
      ["结", 0, "bold", false],
      ["果", 0, "bold", false],
      ["：", 0, "regular", true],
    ]);
  });

  it("slants italics, in bold or not, and keeps punctuation glued across their edges", () => {
    expect(runsOf("<b><i>问题二：</i>次数</b>与<i>重击者（$H_2$）</i>。")).toEqual([
      { text: "问题二：", script: 0, bold: true, italic: true },
      { text: "次数", script: 0, bold: true, italic: false },
      { text: "与", script: 0, bold: false, italic: false },
      { text: "重击者（H", script: 0, bold: false, italic: true },
      { text: "2", script: -1, bold: false, italic: true },
      { text: "）", script: 0, bold: false, italic: true },
      { text: "。", script: 0, bold: false, italic: false },
    ]);
    const atoms = atomsOf(runsOf("<i>重击者</i>：是"), regular, bold);
    expect(atoms.map((a) => [a.text, !!a.italic, !!a.glue])).toEqual([
      ["重", true, false],
      ["击", true, false],
      ["者", true, false],
      ["：", false, true],
      ["是", false, false],
    ]);
    eachWidth("我们称之为<i>重击者（$H_2$）</i>。它们<i>贡献了大部分的注意力分数</i>，这很重要。", (ls, max) => {
      for (const l of ls) expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(NO_START);
    });
  });

  it("breaks a glued chain wider than the line where it has to", () => {
    // Nothing in （（（（（（ may break, but it does not fit.
    const ls = lines("（（（（（（", 3.5);
    expect(ls.join("")).toBe("（（（（（（");
    for (const l of ls) expect(regular.width(l)).toBeLessThanOrEqual(3.5);
  });

  it("does not start a line with a space", () => {
    eachWidth("我们 使用 预训练 的 embeddings ，并且 微调", (ls) => {
      for (const l of ls) expect(l).not.toMatch(/^ | $/);
    });
  });

  it("breaks at the text's line breaks, and only within its lines", () => {
    const text = "日期：2026年6月18日\n作者邮箱：hwl@umd.edu\n项目主页：https://guava-harness.github.io";
    expect(lines(text, 40)).toEqual(["日期：2026年6月18日", "作者邮箱：hwl@umd.edu", "项目主页：https://guava-harness.github.io"]);
    for (let max = 11; max <= 40; max += 0.5) {
      const ls = lines(text, max);
      // Each line of the text is set in lines of its own.
      let at = 0;
      for (const source of text.split("\n")) {
        let got = "";
        while (got.length < source.length) got += ls[at++];
        expect(got, `max ${max}: ${ls.join(" | ")}`).toBe(source);
      }
      expect(at).toBe(ls.length);
    }
  });

  it("breaks URLs and e-mails after /, . and @", () => {
    const url = "项目主页：https://guava-harness.github.io/a/b";
    // From the width of the longest piece, https://guava-harness.
    for (let max = 11; max <= 30; max += 0.5) {
      const ls = lines(url, max);
      expect(ls.join("")).toBe(url);
      for (const l of ls.slice(0, -1)) expect(l, `max ${max}: ${ls.join(" | ")}`).toMatch(/[/.：-]$/);
      expect(ls.some((l) => l.endsWith("https://")), `max ${max}: ${ls.join(" | ")}`).toBe(false);
    }
    // Not on a line of its own, broken where it had to be.
    expect(lines(url, 15)).toEqual(["项目主页：https://guava-", "harness.github.io/a/b"]);
    const mail = lines("作者邮箱：hwl@umd.edu, shaoxiong@illinois.edu", 8);
    expect(mail.join("")).toBe("作者邮箱：hwl@umd.edu,shaoxiong@illinois.edu");
    for (const l of mail.slice(0, -1)) expect(l, mail.join(" | ")).toMatch(/[@.,：]$/);
    // Numbers stay whole.
    for (let max = 2; max <= 10; max += 0.5) expect(lines("测试版本 3.14 的数值", max).some((l) => l.includes("3.14"))).toBe(true);
  });

  it("never breaks a marker from the item it opens", () => {
    const cases = [
      "$^{1}$马里兰大学帕克分校 $^{2}$伊利诺伊大学厄巴纳-香槟分校 $^{3}$滑铁卢大学 $^{6}$Amazon FAR",
      "$^{1}$ 马里兰大学 $^{3}$ 滑铁卢大学",
      "¹马里兰大学 ²伊利诺伊大学 ³滑铁卢大学",
      "∗共同第一作者\n∗ 共同通讯作者\n*Co-first Authors",
    ];
    for (const text of cases) {
      for (let max = 7; max <= 30; max += 0.5) {
        const ls = lines(text, max);
        for (const l of ls) expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(/(?:^| )[1236¹²³∗*]$/);
      }
    }
    // Nor a superscript from what it is set on.
    eachWidth("这是一个组合搜索问题$^{1}$，而且问题²也很难", (ls, max) => {
      for (const l of ls) expect(l, `max ${max}: ${ls.join(" | ")}`).not.toMatch(/^[1²]/);
    });
    // A ∗ in a line may break.
    const op = atomsOf(runsOf("a ∗ b"), regular, bold);
    expect(op.map((a) => !!a.glue)).toEqual([false, false, false, false, false]);
  });

  it("justifies prose but its last line and its loose lines", () => {
    const set = (text: string, max: number) => breakLines(atomsOf(runsOf(text), regular, bold), max);
    const prose = set("一二三四五六七八九十一二三四五六七八九十一二三四五", 10.4);
    expect(prose.length).toBe(3);
    const sp = lineSpacing(prose, 10.4, 1, false);
    expect(sp[0]).toBeGreaterThan(0);
    expect(sp[1]).toBeGreaterThan(0);
    expect(sp[2]).toBe(0);
    // Headings, captions and line lists.
    expect(lineSpacing(prose, 10.4, 1, true)).toEqual([0, 0, 0]);
    // A long word goes on to the next line, and 一二三四五 is left alone on its line.
    const word = set("一二三四五六七八九十一二三四五 Supercalifragilistic 一二三四五六七八九十一二三", 10.4);
    expect(word.map((l) => l.atoms.map((a) => a.text).join(""))).toEqual(["一二三四五六七八九十", "一二三四五", "Supercalifragilistic", "一二三四五六七八九十", "一二三"]);
    expect(lineSpacing(word, 10.4, 1, false).map((s) => s > 0)).toEqual([true, false, true, true, false]);
  });

  it("sets a table's cell centred or flush right in its box, as the original cell is", () => {
    const lines = breakLines(atomsOf(runsOf("一二三四五六七八九十一二"), regular, bold), 10.4);
    expect(lines.map((l) => l.w)).toEqual([10, 2]);
    expect(lineOffsets(lines, 10.4)).toEqual([0, 0]);
    expect(lineOffsets(lines, 10.4, "center").map((x) => +x.toFixed(2))).toEqual([0.2, 4.2]);
    expect(lineOffsets(lines, 10.4, "right").map((x) => +x.toFixed(2))).toEqual([0.4, 8.4]);
    // Links and underlines go with the line where it is set.
    const box = { id: 0, x: 0, y: 0, w: 6, h: 2, size: 1, lines: 1, kind: "cell" };
    const set = setBlock(atomsOf(runsOf("完<u>整</u>"), regular, bold), box, { x: 0, y: 0, w: 6, h: 2 });
    const dx = lineOffsets(set.lines, 5, "center");
    expect(dx).toEqual([1.5]);
    expect(underlineRects(set, 0.5, 0.5, () => 0, (n) => dx[n]!).map((r) => r.x)).toEqual([3]);
  });
});

describe("table cells", () => {
  it("cuts off a cell too long for its box at its box, and takes no number below it off the page", async () => {
    // A narrow cell, "Pos", with a number below it in its column that is in
    // no block, and the next row's cell beside the number.
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const sans = await doc.embedFont(liberation, { subset: true });
    const p = doc.addPage([300, 300]);
    p.drawText("Pos", { x: 100, y: 300 - 31, size: 8, font: sans });
    p.drawText("0.60", { x: 100, y: 300 - 42, size: 8, font: sans });
    const T = [1, 0, 0, -1, 0, 300];
    const cell = { id: 0, page: 1, x: 99, y: 24, w: 19, h: 8, size: 8, lines: 1, kind: "cell", text: "Pos" };
    const next = { id: 1, page: 1, x: 40, y: 35, w: 50, h: 8, size: 8, lines: 1, kind: "cell", text: "libero-goal" };
    const original = await doc.save();
    const exp = (tr: string) =>
      exportPDF({
        original: original.slice(), pages: [{ transform: T, width: 300, height: 300, links: [] }], blocks: [cell, next],
        items: new Map([[0, tr]]), regular: liberation, bold: liberation, bilingual: false,
      });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const read = async (bytes: Uint8Array) => {
      const page = await (await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise).getPage(1);
      const ops = await page.getOperatorList();
      const words = (await page.getTextContent()).items.map((it) => ("str" in it ? it.str : "")).filter((s) => s.trim());
      return { clips: ops.fnArray.filter((op) => op === pdfjs.OPS.clip).length, words };
    };
    // A short translation fits, and is not cut off. (The stand-in font
    // has no Chinese.)
    const short = await read((await exp("Ort")).translated);
    expect(short.clips).toBe(0);
    expect(short.words).toEqual(["0.60", "Ort"]);
    // One far too long for the box even at half size is cut off at it, and
    // the number below it stays.
    const long = await read((await exp("Ort Ort Ort Ort Ort Ort Ort Ort Ort Ort")).translated);
    expect(long.clips).toBe(1);
    expect(long.words).toContain("0.60");
    expect(long.words).not.toContain("Pos");
  });
});

describe("links in the text", () => {
  it("carries a link into the runs and atoms of its words, across a bold span", () => {
    const text = "见图 <b>2</b> 与 [38]。";
    const at = (words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const marked = markLinks(text, [at("图 <b>2", 0), at("38", 1)]);
    expect(runsOf(marked).map((r) => [r.text, !!r.bold, r.link])).toEqual([
      ["见", false, undefined],
      ["图 ", false, 0],
      ["2", true, 0],
      [" 与 [", false, undefined],
      ["38", false, 1],
      ["]。", false, undefined],
    ]);
    // The brackets still hold on to the number: no line breaks between them.
    const atoms = atomsOf(runsOf(marked), regular, bold);
    expect(atoms.map((a) => [a.text, a.link, !!a.glue]).slice(-4)).toEqual([
      ["[", undefined, false],
      ["38", 1, true],
      ["]", undefined, true],
      ["。", undefined, true],
    ]);
  });

  it("finds a rect for each stretch of a link on a line", () => {
    const text = "一二三四五六七八图 2 九十";
    const marked = markLinks(text, [{ start: 8, end: 11, link: 0 }]);
    // Lines 9.5 wide, inside the room's padding.
    const box = { id: 0, x: 0, y: 0, w: 10.5, h: 20, size: 1, lines: 2, kind: "text" };
    const set = setBlock(atomsOf(runsOf(marked), regular, bold), box, { x: 0, y: 0, w: 10.5, h: 20 });
    // 图 ends the first line; 2 starts the next.
    expect(set.lines.map((l) => l.atoms.map((a) => a.text).join(""))).toEqual(["一二三四五六七八图", "2 九十"]);
    expect(linkRects(set, 0.5, 0.5, () => 0).map((r) => [r.link, r.rect])).toEqual([
      [0, { x: 8.5, y: 0.5, w: 1, h: set.lineH }],
      [0, { x: 0.5, y: 0.5 + set.lineH, w: 0.5, h: set.lineH }],
    ]);
  });
});

describe("exportPDF links", () => {
  /** A paper of two pages: a citation in a paragraph of the first goes to
   * the second, by a named destination; a URL below the paragraph. */
  async function paper() {
    const doc = await PDFDocument.create();
    const [p1, p2] = [doc.addPage([300, 300]), doc.addPage([300, 300])];
    const ctx = doc.context;
    const dests = ctx.obj({ Names: [PDFString.of("cite.a"), ctx.obj([p2.ref, PDFName.of("XYZ"), 0, 300, 0])] });
    doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: ctx.register(dests) }));
    const link = (rect: number[], target: Record<string, unknown>) =>
      ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: rect, Border: [0, 0, 1], C: [0, 1, 0], ...target }));
    p1.node.set(PDFName.of("Annots"), ctx.obj([
      link([60, 250, 72, 260], { Dest: PDFString.of("cite.a"), BS: { W: 1.5, S: "S" } }),
      link([100, 50, 160, 60], { A: { S: "URI", URI: PDFString.of("https://example.org") } }),
    ]));
    return doc.save();
  }
  const T = [1, 0, 0, -1, 0, 300];
  const cite: PageLink = { rect: toRect(T, [60, 250, 72, 260]), dest: "cite.a", text: "38", label: "38", pre: "inspired by [", post: "], we find" };
  const block = { id: 0, page: 1, x: 20, y: 30, w: 260, h: 40, size: 10, lines: 3, kind: "text", text: "" };
  const links = (page: PDFDocument["getPages"] extends () => (infer P)[] ? P : never) =>
    (page.node.Annots()?.asArray() ?? []).map((r) => page.doc.context.lookup(r) as PDFDict);
  const rect = (d: PDFDict) => d.lookup(PDFName.of("Rect"), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());

  const nums = (a: PDFArray) => a.asArray().map((n) => (n as PDFNumber).asNumber());
  /** The box a link draws: its colour, border and border style's width. */
  const border = (d: PDFDict) => ({
    C: nums(d.lookup(PDFName.of("C"), PDFArray)),
    Border: nums(d.lookup(PDFName.of("Border"), PDFArray)),
    W: (d.lookup(PDFName.of("BS"), PDFDict).lookup(PDFName.of("W")) as PDFNumber).asNumber(),
  });

  it("moves the links of a translated paragraph onto its words, with their boxes, and keeps the others", async () => {
    const out = await exportPDF({
      original: await paper(),
      pages: [{ transform: T, width: 300, height: 300, links: [cite] }, { transform: T, width: 300, height: 300, links: [] }],
      blocks: [block],
      items: new Map([[0, "inspired by [38], we find"]]),
      regular: liberation,
      bold: liberation,
      bilingual: true,
    });
    const doc = await PDFDocument.load(out.translated);
    const [kept, moved, ...rest] = links(doc.getPages()[0]!);
    expect(rest).toEqual([]);
    // The URL below the paragraph stays as it was.
    expect(rect(kept!)).toEqual([100, 50, 160, 60]);
    expect(kept!.lookup(PDFName.of("A"), PDFDict).get(PDFName.of("S"))).toBe(PDFName.of("URI"));
    // The citation goes where it went, from where the translation set 38:
    // on the first line, after "inspired by [", in a sans serif.
    expect((moved!.lookup(PDFName.of("Dest")) as PDFString).decodeText()).toBe("cite.a");
    // In the box the original draws: green, as wide.
    expect(border(moved!)).toEqual({ C: [0, 1, 0], Border: [0, 0, 1], W: 1.5 });
    const [x1, y1, x2, y2] = rect(moved!) as [number, number, number, number];
    expect(x1).toBeGreaterThan(20 + 50);
    expect(x2 - x1).toBeGreaterThan(8);
    expect(x2 - x1).toBeLessThan(14);
    expect(300 - y2).toBeGreaterThanOrEqual(30);
    expect(300 - y1).toBeLessThan(30 + 15);

    // Side by side, each link goes to the page of its own kind: the
    // original's to the original's second page, the translation's to the
    // translated one, named destinations and all.
    const bi = await PDFDocument.load(out.bilingual!);
    const pages = bi.getPages();
    expect(pages).toHaveLength(4);
    const target = (d: PDFDict) => d.lookup(PDFName.of("Dest"), PDFArray).get(0) as PDFRef;
    const [orig] = links(pages[0]!);
    const [, tr] = links(pages[1]!);
    expect(rect(orig!)).toEqual([60, 250, 72, 260]);
    expect(target(orig!)).toBe(pages[2]!.ref);
    expect(rect(tr!)).toEqual(rect(moved!));
    expect(target(tr!)).toBe(pages[3]!.ref);
    expect(border(tr!)).toEqual(border(orig!));
  });

  it("sets the words of a link without a box in the original's ink (plain, coloured, or default blue), and of one with a box in ink", async () => {
    // hyperref's colorlinks draw no box, and colour the words; hidelinks
    // draws no box and keeps plain body ink; a link with a box keeps it,
    // around words in ink.
    const draw = async (box: PageLink["box"], color?: string) => {
      const name: PageLink = {
        ...cite,
        text: "Carion et al",
        label: "Carion",
        pre: "we use SAM3 ",
        post: " et al. (2025) to ground",
        ...(box ? { box } : {}),
        ...(color !== undefined ? { color } : {}),
      };
      const out = await exportPDF({
        original: await paper(),
        pages: [{ transform: T, width: 300, height: 300, links: [name] }, { transform: T, width: 300, height: 300 }],
        blocks: [block],
        items: new Map([[0, "uses SAM3 Carion et al. (2025) to ground"]]),
        regular: liberation,
        bold: liberation,
        bilingual: false,
      });
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const page = await (await pdfjs.getDocument({ data: out.translated, verbosity: 0 }).promise).getPage(1);
      const ops = await page.getOperatorList();
      // The colour each string is shown in.
      const shown: [string, string][] = [];
      let fill = "";
      ops.fnArray.forEach((fn, i) => {
        if (fn === pdfjs.OPS.setFillRGBColor) fill = ops.argsArray[i][0];
        if (fn === pdfjs.OPS.showText) shown.push([(ops.argsArray[i][0] as { unicode?: string }[]).map((g) => g.unicode ?? "").join(""), fill]);
      });
      return shown;
    };
    expect(await draw(undefined)).toEqual([
      ["uses SAM3 ", "#141414"],
      ["Carion et al. (2025)", "#1d4f91"],
      [" to ground", "#141414"],
    ]);
    expect((await draw(undefined, "")).map(([, c]) => c)).toEqual(["#141414"]);
    expect(await draw(undefined, "#6b80d6")).toEqual([
      ["uses SAM3 ", "#141414"],
      ["Carion et al. (2025)", "#6b80d6"],
      [" to ground", "#141414"],
    ]);
    expect((await draw({ color: [0, 255, 0], width: 1, style: "solid" })).map(([, c]) => c)).toEqual(["#141414"]);
  });

  it("takes off the links of what a translation covers, linked in it or not", async () => {
    const out = await exportPDF({
      original: await paper(),
      pages: [{ transform: T, width: 300, height: 300, links: [cite] }, { transform: T, width: 300, height: 300 }],
      blocks: [block],
      items: new Map([[0, "a translation without the citation"]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const doc = await PDFDocument.load(out.translated);
    expect(links(doc.getPages()[0]!).map(rect)).toEqual([[100, 50, 160, 60]]);
  });

  it("exports a URL inside <code> with its URI link annotation (#224)", async () => {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([612, 792]);
    const ctx = doc.context;
    const T612 = [1, 0, 0, -1, 0, 792];
    const urlStr = "https://anonymous.4open.science/w/realtimewam/";
    p1.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        ctx.register(
          ctx.obj({
            Type: "Annot",
            Subtype: "Link",
            Rect: [167.54, 792 - 640.96, 444.5, 792 - 630.44],
            Border: [0, 0, 0],
            A: { S: "URI", URI: PDFString.of(urlStr) },
          }),
        ),
      ]),
    );
    const urlLink: PageLink = {
      id: "188R",
      rect: toRect(T612, [167.54, 792 - 640.96, 444.5, 792 - 630.44]),
      url: urlStr,
      text: urlStr,
      label: "https",
      pre: "Project page: ",
      post: "://anonymous.4open.science/w/realtimewam/",
    };
    const tr = `Project page: <code>${urlStr}</code>.`;
    // Verify runsOf preserves both code and link.
    const marked = markLinks(tr, matchLinks(tr, [urlLink]));
    expect(runsOf(marked).some((r) => r.code && r.link === 0 && r.text === urlStr)).toBe(true);

    const out = await exportPDF({
      original: await doc.save(),
      pages: [{ transform: T612, width: 612, height: 792, links: [urlLink] }],
      blocks: [{ id: 1, page: 1, x: 80, y: 600, w: 460, h: 45, size: 10, lines: 2, kind: "text", text: `Project page: ${urlStr}.` }],
      items: new Map([[1, tr]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const saved = await PDFDocument.load(out.translated);
    const annots = links(saved.getPages()[0]!);
    expect(annots).toHaveLength(1);
    const action = annots[0]!.lookup(PDFName.of("A"), PDFDict);
    expect(action.get(PDFName.of("S"))).toBe(PDFName.of("URI"));
    expect((action.lookup(PDFName.of("URI")) as PDFString).decodeText()).toBe(urlStr);
  });

  it("relocates cross-page paragraph citations onto page 1 and strips footnote, page-number and corner bleed links (#224)", async () => {
    const doc = await PDFDocument.create();
    const [p1, p2, p3] = [doc.addPage([612, 792]), doc.addPage([612, 792]), doc.addPage([612, 792])];
    const ctx = doc.context;
    const T612 = [1, 0, 0, -1, 0, 792];
    const destNames = [
      "cite.cen2025worldvla",
      "cite.bi2025motus",
      "cite.kim2026cosmospolicy",
      "cite.yuan2026fastwam",
      "cite.wang2026openwam",
      "cite.black2025rtc",
    ];
    const dests = ctx.obj({
      Names: destNames.flatMap((name) => [PDFString.of(name), ctx.obj([p3.ref, PDFName.of("XYZ"), 0, 792, 0])]),
    });
    doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: ctx.register(dests) }));
    const pdfRect = (x: number, y: number, w: number, h: number) => [x, 792 - y - h, x + w, 792 - y];
    const makeAnnot = (r: number[], dest: string) =>
      ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: r, Border: [0, 0, 0], Dest: PDFString.of(dest) }));

    const rCen = pdfRect(287.14, 695.04, 39.23, 10.9);
    const rBi = pdfRect(354.04, 695.04, 32.73, 10.9);
    const rKim = pdfRect(414.44, 695.04, 40.86, 10.9);
    const rYuan = pdfRect(482.96, 695.04, 22.03, 10.9);
    const rFoot1 = pdfRect(107.0, 711.29, 397.99, 11.61);
    const rFoot2 = pdfRect(107.0, 720.9, 397.99, 12.94);
    const rPageNo = pdfRect(107.0, 750.38, 397.99, 13.95);
    const rCorner1 = pdfRect(-1.0, 791.0, 1.99, 1.99);
    p1.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        makeAnnot(rCen, "cite.cen2025worldvla"),
        makeAnnot(rBi, "cite.bi2025motus"),
        makeAnnot(rKim, "cite.kim2026cosmospolicy"),
        makeAnnot(rYuan, "cite.yuan2026fastwam"),
        makeAnnot(rFoot1, "cite.yuan2026fastwam"),
        makeAnnot(rFoot2, "cite.yuan2026fastwam"),
        makeAnnot(rPageNo, "cite.yuan2026fastwam"),
        makeAnnot(rCorner1, "cite.yuan2026fastwam"),
      ]),
    );

    const rCorner2 = pdfRect(-1.0, 791.0, 1.99, 1.99);
    const rHeader2 = pdfRect(107.0, 37.96, 397.99, 1.99);
    const rYuan2 = pdfRect(107.0, 259.84, 21.29, 10.9);
    const rWang = pdfRect(156.36, 259.84, 46.67, 10.9);
    const rBlack = pdfRect(456.92, 281.76, 46.84, 10.9);
    p2.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        makeAnnot(rCorner2, "cite.yuan2026fastwam"),
        makeAnnot(rHeader2, "cite.yuan2026fastwam"),
        makeAnnot(rYuan2, "cite.yuan2026fastwam"),
        makeAnnot(rWang, "cite.wang2026openwam"),
        makeAnnot(rBlack, "cite.black2025rtc"),
      ]),
    );

    const p1Links: PageLink[] = [
      { id: "189R", rect: toRect(T612, rCen), dest: "cite.cen2025worldvla", text: "(Cen et al.", label: "Cen", pre: "control (", post: " et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan" },
      { id: "191R", rect: toRect(T612, rBi), dest: "cite.bi2025motus", text: "Bi et al.", label: "Bi", pre: "Cen et al., 2025; ", post: " et al., 2025; Kim et al., 2026; Yuan" },
      { id: "193R", rect: toRect(T612, rKim), dest: "cite.kim2026cosmospolicy", text: "Kim et al.,", label: "Kim", pre: "Bi et al., 2025; ", post: " et al., 2026; Yuan" },
      { id: "195R", rect: toRect(T612, rYuan), dest: "cite.yuan2026fastwam", text: "Yuan", label: "Yuan", pre: "Kim et al., 2026; ", post: " ∗Work done during an internship" },
      { id: "200R", rect: toRect(T612, rFoot1), dest: "cite.yuan2026fastwam", text: "∗Work done during an internship at Tsinghua University.", label: "Work", pre: "", post: " done during an internship at Tsinghua University." },
      { id: "201R", rect: toRect(T612, rFoot2), dest: "cite.yuan2026fastwam", text: "†Corresponding author.", label: "Corresponding", pre: "", post: " author." },
      { id: "202R", rect: toRect(T612, rPageNo), dest: "cite.yuan2026fastwam", text: "1arXiv", label: "1arXiv", pre: "", post: "" },
      { id: "203R", rect: toRect(T612, rCorner1), dest: "cite.yuan2026fastwam", text: "", label: "", pre: "", post: "" },
    ];
    const p2Links: PageLink[] = [
      { id: "327R", rect: toRect(T612, rCorner2), dest: "cite.yuan2026fastwam", text: "", label: "", pre: "", post: "" },
      { id: "329R", rect: toRect(T612, rHeader2), dest: "cite.yuan2026fastwam", text: "", label: "", pre: "", post: "" },
      { id: "332R", rect: toRect(T612, rYuan2), dest: "cite.yuan2026fastwam", text: "et al.,", label: "et", pre: "Figure 2 ", post: " al., 2026; Wang et al., 2026)." },
      { id: "310R", rect: toRect(T612, rWang), dest: "cite.wang2026openwam", text: "Wang et al.,", label: "Wang", pre: "et al., 2026; ", post: " et al., 2026)." },
      { id: "312R", rect: toRect(T612, rBlack), dest: "cite.black2025rtc", text: "Black et al.,", label: "Black", pre: "action (", post: " et al., 2025b)." },
    ];

    const out = await exportPDF({
      original: await doc.save(),
      pages: [
        { transform: T612, width: 612, height: 792, links: p1Links },
        { transform: T612, width: 612, height: 792, links: p2Links },
        { transform: T612, width: 612, height: 792, links: [] },
      ],
      blocks: [
        { id: 3, page: 1, next: 6, x: 106.9, y: 684.5, w: 397.7, h: 24, size: 9, lines: 2, kind: "text", text: "World Action Models (Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan" },
        { id: 4, page: 1, x: 119.2, y: 710.0, w: 205.1, h: 24, size: 9, lines: 2, kind: "text", text: "∗Work done during an internship at Tsinghua University.\n†Corresponding author." },
        { id: 6, page: 2, x: 107.4, y: 260.2, w: 398.4, h: 45, size: 10, lines: 3, kind: "text", text: "et al., 2026; Wang et al., 2026). However, cost is high (Black et al., 2025b)." },
      ],
      items: new Map([
        [3, "WAMs (Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan et al., 2026; Wang et al., 2026)."],
        [4, "∗Work done during internship.\n†Corresponding author."],
        [6, "However, cost is high (Black et al., 2025b)."],
      ]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const saved = await PDFDocument.load(out.translated);
    const destOf = (d: PDFDict) => (d.lookup(PDFName.of("Dest")) as PDFString).decodeText();
    const p1Annots = links(saved.getPages()[0]!);
    // Page 1 has exactly the 5 body citations (including Wang cloned from page 2),
    // with zero footnote citations, zero page-number bleed (202R) and zero corner bleed (203R).
    expect(p1Annots.map(destOf)).toEqual([
      "cite.cen2025worldvla",
      "cite.bi2025motus",
      "cite.kim2026cosmospolicy",
      "cite.yuan2026fastwam",
      "cite.wang2026openwam",
    ]);
    // Every citation on page 1 sits inside body block 3 (y < 710), never on the footnote or page number.
    for (const a of p1Annots) {
      const [, y1, , y2] = rect(a) as [number, number, number, number];
      expect(792 - y2).toBeGreaterThanOrEqual(680);
      expect(792 - y1).toBeLessThan(710);
    }
    // Yuan et al., 2026 covers the whole citation phrase, wider than bare "Yuan".
    const yuanRect = rect(p1Annots[3]!) as [number, number, number, number];
    expect(yuanRect[2] - yuanRect[0]).toBeGreaterThan(50);

    // Page 2 keeps only Black et al., 2025b, stripping corner (327R) and header (329R) bleed.
    const p2Annots = links(saved.getPages()[1]!);
    expect(p2Annots.map(destOf)).toEqual(["cite.black2025rtc"]);
  });
});

describe("underlines", () => {
  it("carries <u> into the runs and atoms, in italics and across a formula", () => {
    expect(runsOf("<i><u>小缓存的稀疏性</u></i>：<u>H$_2$</u>")).toEqual([
      { text: "小缓存的稀疏性", script: 0, bold: false, italic: true, underline: true },
      { text: "：", script: 0, bold: false, italic: false },
      { text: "H", script: 0, bold: false, italic: false, underline: true },
      { text: "2", script: -1, bold: false, italic: false, underline: true },
    ]);
    const atoms = atomsOf(runsOf("甲<u>乙 丙</u>丁"), regular, bold);
    expect(atoms.map((a) => [a.text, !!a.underline])).toEqual([
      ["甲", false],
      ["乙", true],
      [" ", true],
      ["丙", true],
      ["丁", false],
    ]);
  });

  it("draws a segment under each line's stretch, with the line's spacing", () => {
    // Lines 9.5 wide: 一…九 on the first, 十 and the rest on the next.
    const box = { id: 0, x: 0, y: 0, w: 10.5, h: 20, size: 1, lines: 2, kind: "text" };
    const set = setBlock(atomsOf(runsOf("一二三<u>四五六七八九十</u>后"), regular, bold), box, { x: 0, y: 0, w: 10.5, h: 20 });
    expect(set.lines.map((l) => l.atoms.map((a) => a.text).join(""))).toEqual(["一二三四五六七八九", "十后"]);
    const base = (n: number) => 0.5 + n * set.lineH + (set.lineH - 1) / 2 + 0.86;
    const near = (r: { x: number; y: number; w: number; h: number }, want: { x: number; y: number; w: number; h: number }) => {
      for (const k of ["x", "y", "w", "h"] as const) expect(r[k], k).toBeCloseTo(want[k], 6);
    };
    // Justified, 0.05 after each character of the first line: six glyphs
    // underlined, five of the spaces between them.
    const tc = (n: number) => (n === 0 ? 0.05 : 0);
    const rects = underlineRects(set, 0.5, 0.5, tc);
    expect(rects).toHaveLength(2);
    near(rects[0]!, { x: 0.5 + 3 * 1.05, y: base(0) + 0.175, w: 6 + 5 * 0.05, h: 0.05 });
    near(rects[1]!, { x: 0.5, y: base(1) + 0.175, w: 1, h: 0.05 });
  });

  it("leaves out the spaces at a stretch's edges, and parts stretches apart", () => {
    const box = { id: 0, x: 0, y: 0, w: 40, h: 20, size: 1, lines: 1, kind: "text" };
    const set = setBlock(atomsOf(runsOf("a <u>bc</u> d <u>e</u>"), regular, bold), box, { x: 0, y: 0, w: 40, h: 20 });
    const rects = underlineRects(set, 0, 0, () => 0);
    expect(rects.map((r) => [r.x, r.w])).toEqual([
      [1, 1],
      [3.5, 0.5],
    ]);
  });

  it("draws the underlines in the exported page, where the original's would be found again", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]);
    const T = [1, 0, 0, -1, 0, 300];
    const block = { id: 0, page: 1, x: 20, y: 30, w: 260, h: 40, size: 10, lines: 3, kind: "text", text: "" };
    const out = await exportPDF({
      original: await doc.save(),
      pages: [{ transform: T, width: 300, height: 300, links: [] }],
      blocks: [block],
      items: new Map([[0, "<i><u>Sparsity for small cache size</u></i>: we observe"]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const page = await (await pdfjs.getDocument({ data: out.translated, verbosity: 0 }).promise).getPage(1);
    const ops = await page.getOperatorList();
    const rules = rulesOf(ops.fnArray, ops.argsArray, page.getViewport({ scale: 1 }).transform).filter((r) => r.y1 - r.y0 < 1);
    // One, under the words: 0.05em thick, 0.2em below the first line's
    // baseline, from the left of the text.
    expect(rules).toHaveLength(1);
    const [u] = rules as [{ x0: number; x1: number; y0: number; y1: number }];
    expect(u.y1 - u.y0).toBeCloseTo(0.5, 3);
    expect(u.x0).toBeCloseTo(20.5, 3);
    expect(u.x1 - u.x0).toBeGreaterThan(100);
    expect(u.x1 - u.x0).toBeLessThan(200);
    const text = (await page.getTextContent()).items.filter((it) => "str" in it && it.str.startsWith("Sparsity")) as { transform: number[] }[];
    const base = 300 - text[0]!.transform[5]!;
    expect((u.y0 + u.y1) / 2 - base).toBeCloseTo(2, 3);
  });
});

describe("formulas", () => {
  const math = (f: string) => runsOf(`$${f}$`).map((r) => [r.text, r.script, ...(r.inner ? [r.inner] : [])]);
  const text = (f: string) => latex(f).map((r) => r.text).join("");

  it("sets ℝ for \\mathbb{R}, and the exponent of ℝ^{n × d} raised", () => {
    expect(math("Q \\in \\mathbb{R}^{n \\times d}")).toEqual([["Q ∈ ℝ", 0], ["n × d", 1]]);
    expect(text("\\mathbb{E}\\mathbb{N}\\mathbb{1}")).toBe("𝔼ℕ𝟙");
  });

  it("sets \\setminus as ∖, the 1 of \\mathbf{1} in bold, and the i of S_i in a subscript as a script within it", () => {
    expect(runsOf("$\\mathbf{1}_{[i]\\setminus S_i}$").map((r) => [r.text, r.script, r.inner, !!r.bold])).toEqual([
      ["1", 0, undefined, true],
      ["[i]∖ S", -1, undefined, false],
      ["i", -1, -1, false],
    ]);
  });

  it("keeps a subscript within a subscript a level of its own: K_{S_{i-1},*}", () => {
    expect(math("K_{S_{i-1},*}")).toEqual([["K", 0], ["S", -1], ["i-1", -1, -1], [",*", -1]]);
  });

  it("raises ⊤ for \\top: (K_{S_i,*})^{\\top}", () => {
    expect(math("(K_{S_i,*})^{\\top}")).toEqual([["(K", 0], ["S", -1], ["i", -1, -1], [",*", -1], [")", 0], ["⊤", 1]]);
  });

  it("sets \\subset as ⊂: S_i \\subset [n]", () => {
    expect(math("S_i \\subset [n]")).toEqual([["S", 0], ["i", -1], [" ⊂ [n]", 0]]);
  });

  it("sets \\succeq, \\varnothing and \\coloneqq", () => {
    expect(math("a \\succeq b")).toEqual([["a ⪰ b", 0]]);
    expect(math("S = \\varnothing")).toEqual([["S = ∅", 0]]);
    expect(math("x \\coloneqq y")).toEqual([["x ≔ y", 0]]);
  });

  it("never spells out a command's name", () => {
    // The commands of the translation of 2306.14048 and more, but the
    // operators, which are set as their names.
    const names = [
      "in", "times", "le", "top", "subseteq", "setminus", "cdot", "sigma", "Omega", "tilde{K}", "widetilde{K}", "succeq", "preceq",
      "langle", "rangle", "circ", "coloneqq", "varnothing", "gg", "dagger", "to", "ge", "cup", "subset", "varepsilon", "cdots",
      "Lambda", "geq", "leq", "ell", "widehat{K}", "infty", "pm", "Rightarrow", "implies", "mapsto", "forall", "exists", "nabla",
      "partial", "approx", "equiv", "propto", "perp", "otimes", "oplus", "emptyset", "lesssim", "sqrt{x}", "frac{a}{b}",
      "left(", "right)", "mathcal{L}", "mathrm{d}", "text{x}", "boldsymbol{x}", "hat{y}", "bar{x}", "vec{v}", "overline{AB}",
      "not\\in", "hspace{1em}", "label{eq}", "quad", "displaystyle", "unknownmacro", "frobnicate{x}",
    ];
    for (const n of names) expect(text(`a \\${n} b`), n).not.toMatch(/[a-z]{3,}/);
    expect(text("\\exp(x) + \\min_i y")).toBe("exp(x) + mini y");
    expect(text("\\operatorname*{argmax}_i \\sigma*")).toBe("argmaxi σ*");
  });

  it("ignores names inherited from Object.prototype", () => {
    expect(latex("\\toString+\\constructor+\\valueOf").map((r) => r.text).join("")).not.toContain("native code");
    expect(runsOf("$\\toString$ $\\constructor$ $\\not\\valueOf$").map((r) => r.text).join("")).not.toContain("native code");
  });

  it("sets the argument of a command it does not know, and nothing for its name", () => {
    expect(text("\\mathscr{A} \\frob x")).toBe("A  x");
  });

  it("composes an accent with its letter where Unicode has the letter, and raises it after others", () => {
    expect(math("\\hat{y} + \\tilde{y}")).toEqual([["ŷ + ỹ", 0]]);
    expect(math("\\widetilde{K}")).toEqual([["K", 0], ["˜", 1]]);
  });

  it("carries a link into a formula, without its marks", () => {
    const t = "见 $\\mathbb{R}^n$ 中";
    const marked = markLinks(t, [{ start: 2, end: t.indexOf(" 中"), link: 0 }]);
    expect(runsOf(marked).map((r) => [r.text, r.script, r.link])).toEqual([
      ["见 ", 0, undefined],
      ["ℝ", 0, 0],
      ["n", 1, 0],
      [" 中", 0, undefined],
    ]);
  });

  it("links a footnote's mark as matchLinks finds it, the superscript alone", () => {
    const t = "组合问题$^{1}$。此外 $x^{1}$";
    const link: PageLink = { rect: { x: 0, y: 0, w: 1, h: 1 }, dest: "Hfootnote.1", text: "problem1", label: "problem1", pre: "", post: "" };
    expect(runsOf(markLinks(t, matchLinks(t, [link]))).map((r) => [r.text, r.script, r.link])).toEqual([
      ["组合问题", 0, undefined],
      ["1", 1, 0],
      ["。此外 x", 0, undefined],
      ["1", 1, undefined],
    ]);
  });
});

describe("glyphs the font lacks", () => {
  // A Chinese font without ⊂ ℝ ⊤ ∅ ☃, and a symbols font with ⊂ ℝ ⊤, wider.
  const songti = { ...font("songti"), has: (ch: string) => !/[⊂ℝ⊤∅☃]/.test(ch) };
  const symbols = { name: "symbols", width: (t: string) => [...t].length * 0.8, has: (ch: string) => /[⊂ℝ⊤]/.test(ch) };

  it("sets them in the symbols face, which measures them", () => {
    const atoms = atomsOf(runsOf("令 $S_i \\subset [n]$ 表示"), songti, songti, symbols);
    expect(atoms.map((a) => [a.text, a.face.name, a.w, a.script])).toEqual([
      ["令", "songti", 1, 0],
      [" ", "songti", 0.5, 0],
      ["S", "songti", 0.5, 0],
      ["i", "songti", 0.5 * 0.7, -1],
      [" ", "songti", 0.5, 0],
      ["⊂", "symbols", 0.8, 0],
      [" ", "songti", 0.5, 0],
      ["[n]", "songti", 1.5, 0],
      [" ", "songti", 0.5, 0],
      ["表", "songti", 1, 0],
      ["示", "songti", 1, 0],
    ]);
    // ℝ is one word with what is on either side, across faces and scripts.
    const r = atomsOf(runsOf("$x\\in\\mathbb{R}^{n}$"), songti, songti, symbols);
    expect(r.map((a) => [a.text, a.face.name, !!a.glue])).toEqual([
      ["x∈", "songti", false],
      ["ℝ", "symbols", true],
      ["n", "songti", true],
    ]);
    // Wrapped where it may, the lines are as wide as the faces measure.
    const ls = breakLines(atoms, 4);
    for (const l of ls) expect(l.w).toBeCloseTo(l.atoms.reduce((w, a) => w + (a.face === symbols ? 0.8 : a.face.width(a.text) * (a.script ? 0.7 : 1)), 0));
  });

  it("sets the symbols of formulas in the symbols face where it has them, and Chinese punctuation in the text's face", () => {
    // The Chinese font draws ∈ × full width.
    const sym = { ...symbols, has: (ch: string) => /[⊂ℝ⊤∈×·…]/.test(ch) };
    expect(inFaces("x∈A × B，张三·李四…", songti, sym).map((s) => [s.text, s.face.name])).toEqual([
      ["x", "songti"],
      ["∈", "symbols"],
      ["A ", "songti"],
      ["×", "symbols"],
      [" B，张三·李四…", "songti"],
    ]);
  });

  it("uses stand-ins where no face has the glyph, and drops what has none", () => {
    expect(inFaces("S ⊂ ℝ, ∅ ☃", songti).map((s) => s.text).join("")).toBe("S < R, Ø ");
    expect(inFaces("∅", songti, symbols)).toEqual([{ text: "Ø", face: songti }]);
  });
});

describe("code and colours", () => {
  // Courier has Latin glyphs alone; Chinese falls back to the text's face.
  const mono = { ...font("mono"), has: (ch: string) => ch.charCodeAt(0) < 0x2000 };
  const monoBold = { ...font("monoBold"), has: mono.has };

  it("sets code in the monospaced face, the text's where it has no glyph, with no math in it", () => {
    const atoms = atomsOf(runsOf("说 <code>$x$ 甲</code> <b><code>y</code></b>"), regular, bold, undefined, { regular: mono, bold: monoBold });
    expect(atoms.map((a) => `${a.text}:${(a.face as { name: string }).name}`)).toEqual(["说:regular", " :regular", "$x$:mono", " :mono", "甲:regular", " :regular", "y:monoBold"]);
    // Without a monospaced face, code is set in the text's.
    expect(atomsOf(runsOf("<code>x</code>"), regular, bold).map((a) => (a.face as { name: string }).name)).toEqual(["regular"]);
  });

  it("carries colours to the atoms", () => {
    expect(runsOf("<c=#c00000>红</c>色").map((r) => [r.text, r.color])).toEqual([["红", "#c00000"], ["色", undefined]]);
    expect(atomsOf(runsOf("<c=#c00000>红</c>色"), regular, bold).map((a) => a.color)).toEqual(["#c00000", undefined]);
  });

  it("exports code in Courier and colours as the original's", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]);
    const out = await exportPDF({
      original: await doc.save(),
      pages: [{ transform: [1, 0, 0, -1, 0, 300], width: 300, height: 300 }],
      blocks: [{ id: 0, page: 1, x: 20, y: 30, w: 260, h: 40, size: 10, lines: 2, kind: "text", text: "Tool: <code>grasp()</code>" }],
      items: new Map([[0, "Tool: <code><c=#70ad47>grasp(</c><c=#c00000>cube</c><c=#70ad47>)</c></code> ok"]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const page = await (await pdfjs.getDocument({ data: out.translated, verbosity: 0, fontExtraProperties: true }).promise).getPage(1);
    const ops = await page.getOperatorList();
    const glyphs = paintOf(ops.fnArray, ops.argsArray, [1, 0, 0, -1, 0, 300]).glyphs;
    expect(glyphs.map((g) => g.text + g.color).join(" ")).toBe("T#141414 o#141414 o#141414 l#141414 :#141414 g#70ad47 r#70ad47 a#70ad47 s#70ad47 p#70ad47 (#70ad47 c#c00000 u#c00000 b#c00000 e#c00000 )#70ad47 o#141414 k#141414");
    const fonts = ops.fnArray.flatMap((fn, i) => (fn === pdfjs.OPS.setFont ? [(page.commonObjs.get(ops.argsArray[i][0]) as { name: string }).name] : []));
    expect(fonts.some((n) => /Courier/.test(n))).toBe(true);
  });

  it("keeps untranslated appendix blocks as original in exported PDF", async () => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const p1 = doc.addPage([300, 300]);
    const helv = await doc.embedFont(liberation, { subset: true });
    p1.drawText("Body paragraph text", { x: 20, y: 260, size: 10, font: helv });
    p1.drawText("Appendix original text", { x: 20, y: 160, size: 10, font: helv });
    const out = await exportPDF({
      original: await doc.save(),
      pages: [{ transform: [1, 0, 0, -1, 0, 300], width: 300, height: 300 }],
      blocks: [
        { id: 0, page: 1, x: 18, y: 28, w: 200, h: 16, size: 10, lines: 1, kind: "text", text: "Body paragraph text" },
        { id: 1, page: 1, x: 18, y: 128, w: 200, h: 16, size: 10, lines: 1, kind: "text", text: "Appendix original text", appendix: true },
      ],
      items: new Map([[0, "Translated body"]]),
      regular: liberation,
      bold: liberation,
      bilingual: false,
    });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const page = await (await pdfjs.getDocument({ data: out.translated, verbosity: 0 }).promise).getPage(1);
    const text = (await page.getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join("");
    expect(text).toContain("Translated body");
    expect(text).toContain("Appendix original text");
    expect(text).not.toContain("Body paragraph text");
  });

  it("embeds original-side highlights and underlines as standard PDF markup annotations", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 400]);
    const origBytes = await doc.save();
    const out = await exportPDF({
      original: origBytes,
      pages: [{ transform: [1, 0, 0, -1, 0, 400], width: 300, height: 400 }],
      blocks: [],
      items: new Map(),
      regular: liberation,
      bold: liberation,
      bilingual: true,
      annotations: [
        {
          id: "ann-hl-1",
          kind: "highlight",
          color: "yellow",
          side: "original",
          page: 1,
          rects: [[20, 40, 180, 56]],
          text: "Important sentence",
          comment: "核心结论",
        },
        {
          id: "ann-ul-1",
          kind: "underline",
          color: "blue",
          side: "original",
          page: 1,
          rects: [[20, 80, 140, 95]],
          text: "Underlined text",
        },
        {
          id: "ann-tr-ignored",
          kind: "highlight",
          color: "pink",
          side: "translation",
          page: 1,
          text: "Translation only",
        },
      ],
    });
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfDoc = await pdfjs.getDocument({ data: out.bilingual!, verbosity: 0 }).promise;
    // Bilingual puts original on page 1, translation on page 2.
    const origPage = await pdfDoc.getPage(1);
    const annots = (await origPage.getAnnotations()) as { subtype?: string; contentsObj?: { str?: string }; quadPoints?: number[] }[];
    expect(annots.length).toBe(2);
    expect(annots.map((a) => a.subtype)).toEqual(["Highlight", "Underline"]);
    expect(annots[0]!.contentsObj?.str).toBe("核心结论");
    expect(annots[0]!.quadPoints?.length).toBe(8);

    const trPage = await pdfDoc.getPage(2);
    expect((await trPage.getAnnotations()).length).toBe(0);
  });
});

describe("bold faces and Heiti boldStroke isolation (#213)", () => {
  /** Decodes every content stream of pageIndex (0-based) into one UTF-8 string
   * and maps each resource font key (/F1, …) to its embedded BaseFont name. */
  async function inspectPage(pdfBytes: Uint8Array, pageIndex: number) {
    const doc = await PDFDocument.load(pdfBytes);
    const page = doc.getPage(pageIndex);
    const fonts = new Map<string, string>();
    const res = page.node.Resources();
    const fontDict = res?.lookupMaybe(PDFName.of("Font"), PDFDict);
    if (fontDict) {
      for (const [key, val] of fontDict.entries()) {
        const fd = doc.context.lookupMaybe(val, PDFDict);
        const bf = fd?.lookupMaybe(PDFName.of("BaseFont"), PDFName);
        if (bf) fonts.set(key.asString(), bf.asString());
      }
    }
    const rawContents = page.node.get(PDFName.of("Contents"));
    const refs: PDFRef[] = [];
    const resolved = doc.context.lookup(rawContents);
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) {
        const item = resolved.get(i);
        if (item instanceof PDFRef) refs.push(item);
      }
    } else if (rawContents instanceof PDFRef) {
      refs.push(rawContents);
    }
    const chunks: string[] = [];
    for (const ref of refs) {
      const stream = doc.context.lookup(ref);
      if (stream instanceof PDFRawStream) {
        const bytes = decodePDFRawStream(stream).decode();
        chunks.push(new TextDecoder("latin1").decode(bytes));
      }
    }
    return { fonts, stream: chunks.join("\n") };
  }

  /** Tracks PDF graphics state (q/Q, Tr, RG, rg, w, Tf) across every Tj draw. */
  function traceTextDraws(stream: string, fonts: Map<string, string>) {
    type State = { tr: number; rg: string; RG: string; w: number; fontKey: string };
    const stack: State[] = [];
    let cur: State = { tr: 0, rg: "", RG: "", w: 1, fontKey: "" };
    const draws: { baseFont: string; tr: number; rg: string; RG: string; w: number }[] = [];
    const rects: { tr: number }[] = [];
    for (const rawLine of stream.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === "q") stack.push({ ...cur });
      else if (line === "Q") cur = stack.pop() ?? cur;
      else if (/^(\d+)\s+Tr$/.test(line)) cur.tr = Number(RegExp.$1);
      else if (/^([\d.]+)\s+w$/.test(line)) cur.w = Number(RegExp.$1);
      else if (/^([\d.]+\s+[\d.]+\s+[\d.]+)\s+rg$/.test(line)) cur.rg = RegExp.$1;
      else if (/^([\d.]+\s+[\d.]+\s+[\d.]+)\s+RG$/.test(line)) cur.RG = RegExp.$1;
      else if (/^(\/\S+)\s+[\d.]+\s+Tf$/.test(line)) cur.fontKey = RegExp.$1;
      else if (/\bTj$/.test(line)) {
        draws.push({ baseFont: fonts.get(cur.fontKey) ?? cur.fontKey, tr: cur.tr, rg: cur.rg, RG: cur.RG, w: cur.w });
      } else if (/\bre$/.test(line)) {
        rects.push({ tr: cur.tr });
      }
    }
    return { draws, rects, finalTr: cur.tr };
  }

  async function sampleDoc() {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const p = doc.addPage([400, 300]);
    const sans = await doc.embedFont(liberation, { subset: true });
    p.drawText("Section Heading", { x: 20, y: 260, size: 12, font: sans });
    p.drawText("Method. Normal text RedBold LinkBold Under tail.", { x: 20, y: 220, size: 10, font: sans });
    return await doc.save();
  }

  it("binds distinct Bold BaseFont for <b> and heading in translated and bilingual PDFs without 2 Tr when boldStroke is off", async () => {
    const orig = await sampleDoc();
    const out = await exportPDF({
      original: orig,
      pages: [{ transform: [1, 0, 0, -1, 0, 300], width: 400, height: 300, links: [] }],
      blocks: [
        { id: 0, page: 1, x: 18, y: 24, w: 300, h: 18, size: 12, lines: 1, kind: "heading", text: "Section Heading" },
        { id: 1, page: 1, x: 18, y: 66, w: 340, h: 24, size: 10, lines: 1, kind: "text", text: "Method. Normal text RedBold tail." },
      ],
      items: new Map([
        [0, "Title Heading"],
        [1, "<b>Method.</b> Normal text <c=#c00000><b>RedBold</b></c> tail."],
      ]),
      regular: liberation,
      bold: liberationBold,
      bilingual: true,
    });

    for (const [label, bytes, pageIndex] of [
      ["translated", out.translated, 0],
      ["bilingual-translated-page", out.bilingual!, 1],
    ] as const) {
      const { fonts, stream } = await inspectPage(bytes, pageIndex);
      const { draws } = traceTextDraws(stream, fonts);
      const boldDraws = draws.filter((d) => d.baseFont.includes("LiberationSans-Bold"));
      const regDraws = draws.filter((d) => d.baseFont.includes("LiberationSans") && !d.baseFont.includes("Bold"));
      // Heading + <b>Method.</b> + <c=#c00000><b>RedBold</b></c> all bind to the Bold BaseFont.
      expect(boldDraws.length, `${label}: bold draws`).toBeGreaterThanOrEqual(3);
      expect(regDraws.length, `${label}: regular draws`).toBeGreaterThanOrEqual(2);
      // Without boldStroke, no run uses TextRenderingMode.FillAndOutline (2 Tr).
      expect(draws.every((d) => d.tr === 0), `${label}: expected Tr=0 everywhere`).toBe(true);
      expect(stream, `${label}: unexpected 2 Tr`).not.toMatch(/\b2 Tr\b/);
    }
  });

  it("emits 2 Tr with matching stroking color (including colored & linked bold) and restores 0 Tr when boldStroke is set", async () => {
    const orig = await sampleDoc();
    const link: PageLink = {
      rect: { x: 200, y: 66, w: 50, h: 12 },
      dest: "sec:method",
      text: "LinkBold",
      label: "LinkBold",
      pre: "RedBold ",
      post: " Under",
    };
    const out = await exportPDF({
      original: orig,
      pages: [{ transform: [1, 0, 0, -1, 0, 300], width: 400, height: 300, links: [link] }],
      blocks: [
        { id: 0, page: 1, x: 18, y: 24, w: 300, h: 18, size: 12, lines: 1, kind: "heading", text: "Section Heading" },
        { id: 1, page: 1, x: 18, y: 66, w: 360, h: 24, size: 10, lines: 1, kind: "text", text: "Method. Normal text RedBold LinkBold Under tail." },
      ],
      items: new Map([
        [0, "Title Heading"],
        [1, "<b>Method.</b> Normal <c=#c00000><b>RedBold</b></c> <b>LinkBold</b> <u>Under</u> tail."],
      ]),
      regular: liberation,
      bold: liberationBold,
      boldStroke: HEITI_BOLD_STROKE,
      bilingual: false,
    });

    const { fonts, stream } = await inspectPage(out.translated, 0);
    const { draws, rects, finalTr } = traceTextDraws(stream, fonts);
    const boldDraws = draws.filter((d) => d.baseFont.includes("LiberationSans-Bold"));
    const regDraws = draws.filter((d) => d.baseFont.includes("LiberationSans") && !d.baseFont.includes("Bold"));

    // Heading, Method., RedBold, LinkBold -> 4 bold runs, all stroked with 2 Tr.
    expect(boldDraws.length).toBeGreaterThanOrEqual(4);
    expect(regDraws.length).toBeGreaterThanOrEqual(2);
    for (const d of boldDraws) {
      expect(d.tr, `bold draw should use FillAndOutline (2 Tr)`).toBe(2);
      expect(d.RG, `stroking color must match fill color (${d.rg})`).toBe(d.rg);
      expect(d.w, `stroke width should be > 0`).toBeGreaterThan(0);
    }
    // Verify <c=#c00000> colored bold run has matching red RG/rg (~0.753 0 0).
    const redDraw = boldDraws.find((d) => {
      const [r, g, b] = d.RG.split(/\s+/).map(Number);
      return r! > 0.74 && r! < 0.76 && g === 0 && b === 0;
    });
    expect(redDraw, "missing red-stroked bold run for <c=#c00000>").toBeDefined();
    // Verify unboxed link bold run has matching link blue RG/rg.
    const blueDraw = boldDraws.find((d) => {
      const [r, g, b] = d.RG.split(/\s+/).map(Number);
      return b! > r! && b! > 0.5;
    });
    expect(blueDraw, "missing blue-stroked bold run for linked bold").toBeDefined();

    // Every regular draw and underline rectangle must have Tr restored to 0.
    for (const d of regDraws) {
      expect(d.tr, `regular draw leaked Tr=${d.tr}`).toBe(0);
    }
    for (const r of rects) {
      expect(r.tr, `underline rect leaked Tr=${r.tr}`).toBe(0);
    }
    expect(finalTr).toBe(0);
    // Explicit 0 Tr restoration emitted as many times as 2 Tr.
    const tr2Count = (stream.match(/\b2 Tr\b/g) ?? []).length;
    const tr0Count = (stream.match(/\b0 Tr\b/g) ?? []).length;
    expect(tr2Count).toBe(boldDraws.length);
    expect(tr0Count).toBe(tr2Count);
  });
});
