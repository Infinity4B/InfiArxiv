import { describe, expect, it } from "vitest";
import { inlineRuns } from "./inline";

const show = (text: string) => inlineRuns(text).map((r) => `${r.bold ? "B" : ""}${r.italic ? "I" : ""}[${r.text}]`).join("");

describe("inlineRuns", () => {
  it("reads bold and italics, nested either way", () => {
    expect(show("<i>重击者</i>：我们")).toBe("I[重击者][：我们]");
    expect(show("<b><i>问题二：</i>次数？</b>是")).toBe("BI[问题二：]B[次数？][是]");
    expect(show("<i>定义：<b>单调</b>函数</i>后")).toBe("I[定义：]BI[单调]I[函数][后]");
  });

  it("drops unpaired and self-nested tags, never showing them", () => {
    expect(show("<i>没有闭合")).toBe("[没有闭合]");
    expect(show("多余的</i>闭合<i>标签</i>")).toBe("[多余的闭合]I[标签]");
    expect(show("<i>外<i>内</i>尾</i>后")).toBe("I[外内][尾后]");
    expect(show("</b>只有<b>")).toBe("[只有]");
  });

  it("drops tags inside math, and leaves other markup as text", () => {
    expect(show("公式 $<i>x</i>_{2}$ 与 <i>斜体</i>")).toBe("[公式 $x_{2}$ 与 ]I[斜体]");
    expect(show("a <em>b</em> <u>c</u>")).toBe("[a <em>b</em> <u>c</u>]");
  });
});
