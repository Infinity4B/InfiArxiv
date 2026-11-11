import { describe, expect, it } from "vitest";
import { inlineRuns } from "./inline";

const show = (text: string) =>
  inlineRuns(text).map((r) => `${r.bold ? "B" : ""}${r.italic ? "I" : ""}${r.underline ? "U" : ""}[${r.text}]`).join("");

describe("inlineRuns", () => {
  it("reads bold and italics, nested either way", () => {
    expect(show("<i>重击者</i>：我们")).toBe("I[重击者][：我们]");
    expect(show("<b><i>问题二：</i>次数？</b>是")).toBe("BI[问题二：]B[次数？][是]");
    expect(show("<i>定义：<b>单调</b>函数</i>后")).toBe("I[定义：]BI[单调]I[函数][后]");
  });

  it("reads underlines, nested in italics and bold or around them", () => {
    expect(show("<i><u>小缓存的稀疏性</u></i>：我们")).toBe("IU[小缓存的稀疏性][：我们]");
    expect(show("<u>重击者<i>低</i>缺失</u>后")).toBe("U[重击者]IU[低]U[缺失][后]");
    expect(show("<b><u>都有</u></b>与<u>下划线</u>")).toBe("BU[都有][与]U[下划线]");
    // Crossed: each style pairs its own tags.
    expect(show("<u>甲<i>乙</u>丙</i>")).toBe("U[甲]IU[乙]I[丙]");
  });

  it("drops unpaired and self-nested tags, never showing them", () => {
    expect(show("<i>没有闭合")).toBe("[没有闭合]");
    expect(show("多余的</i>闭合<i>标签</i>")).toBe("[多余的闭合]I[标签]");
    expect(show("<i>外<i>内</i>尾</i>后")).toBe("I[外内][尾后]");
    expect(show("</b>只有<b>")).toBe("[只有]");
    expect(show("<u>外<u>内</u>尾</u>后</u>")).toBe("U[外内][尾后]");
  });

  it("drops tags inside math, and leaves other markup as text", () => {
    expect(show("公式 $<i>x</i>_{2}$ 与 <i>斜体</i>")).toBe("[公式 $x_{2}$ 与 ]I[斜体]");
    expect(show("公式 $<u>x</u>$ 与 <u>下划线</u>")).toBe("[公式 $x$ 与 ]U[下划线]");
    expect(show("a <em>b</em> <s>c</s> <U>d</U>")).toBe("[a <em>b</em> <s>c</s> <U>d</U>]");
  });
});
