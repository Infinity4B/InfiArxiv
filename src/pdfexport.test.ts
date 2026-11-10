import { describe, expect, it } from "vitest";
import { atomsOf, breakLines, runsOf, type Metrics } from "./pdfexport";

// A stand-in font: Chinese characters and full-width punctuation are 1 wide,
// everything else 0.5.
const wide = /[⺀-鿿豈-﫿　-〿＀-￯]/;
const font = (name: string): Metrics & { name: string } => ({
  name,
  width: (t) => [...t].reduce((w, ch) => w + (wide.test(ch) ? 1 : 0.5), 0),
  clean: (t) => t,
});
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
});
