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

describe("inlineRuns: code and colours", () => {
  const look = (text: string) =>
    inlineRuns(text).map((r) => `${r.code ? "C" : ""}${r.color ?? ""}${r.bold ? "B" : ""}${r.italic ? "I" : ""}[${r.text}]`).join("");

  it("reads code and colours, one colour after another, nested in code", () => {
    expect(look("<b>上一工具输出</b>：\n<code><c=#7aa044>aligned above red cube</c></code>")).toBe("B[上一工具输出][：\n]C#7aa044[aligned above red cube]");
    expect(look("<code><c=#70ad47>grasp(“</c><c=#C00000>red cube</c><c=#70ad47>”)</c></code>")).toBe("C#70ad47[grasp(“]C#c00000[red cube]C#70ad47[”)]");
    expect(look("<i>说<c=#ed7d31>橙子</c>吧</i>")).toBe("I[说]#ed7d31I[橙子]I[吧]");
  });

  it("finds no math in code: a $ there is a $", () => {
    expect(look("<code>echo $HOME $PATH</code> 与 $x$ 和 <i>$y$</i>")).toBe("C[echo $HOME $PATH][ 与 $x$ 和 ]I[$y$]");
    // Math does not reach into code, and code's tags are no math's.
    expect(look("$a <code>b$ c</code>")).toBe("[$a ]C[b$ c]");
  });

  it("leaves a colour's tag without a colour as text, as the reader leaves it in a block's", () => {
    expect(look("<c>无色</c><c=#123>短</c>")).toBe("[<c>无色<c=#123>短]");
    expect(look("<code>未闭合")).toBe("[未闭合]");
  });
});
