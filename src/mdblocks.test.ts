import { beforeAll, describe, expect, it } from "vitest";
import { kept, splitBlocks, wait } from "./mdblocks";
import { markdownReady, normalizeMath, parseNormalized } from "./markdown";

// The renderer loads apart; until then the text is not parsed as Markdown.
beforeAll(() => markdownReady);

/** Answers as models write them, each exercising blocks that may hold
 * blank lines or go on after one. */
const samples: Record<string, string> = {
  paragraphs: "第一段，介绍背景。\n\n第二段**加粗**，还有 `code`。\n\n第三段。\n",
  headings: "# 标题\n\n正文一段。\n\n## 小节\n\n更多正文。\n\n标题二\n======\n\n段落\n",
  inlineMath: "设 $x \\in \\mathbb{R}$，则 \\(f(x) = x^2\\) 是凸的。\n\n另一段 $a+b$。\n",
  displayMath: "公式如下：\n\n$$\nE = mc^2\n\n+ \\alpha\n$$\n\n解释这个公式。\n\n$$\n\\sum_i x_i\n$$\n后文。\n",
  bracketMath: "损失函数为\n\\[\nL = \\sum_i (y_i - \\hat y_i)^2\n\n\\]\n\n其中 \\(y_i\\) 是标签。\n\n再来一个 \\[ a = b \\] 结束。\n",
  fencedCode: "示例代码：\n\n```python\ndef f(x):\n\n    return x\n\n\n# done\n```\n\n之后的段落。\n\n~~~\ntilde fence\n\n~~~\n\n````md\n```\ninner\n```\n\n````\n\n结尾。\n",
  tightList: "要点：\n\n- 第一点\n- 第二点\n- 第三点\n\n总结段落。\n",
  looseList: "步骤：\n\n1. 准备数据\n\n2. 训练模型\n\n   这一步需要 GPU。\n\n3. 评估\n\n- 另一个列表\n\n- 第二项\n\n* 换了符号\n\n结束。\n",
  nestedList: "- 外层\n  - 内层一\n\n  - 内层二\n\n    继续内层二\n\n- 外层二\n\n段落。\n",
  listThenText: "- 一\n- 二\n\n不是列表的段落。\n\n- 新列表\n",
  blockquote: "> 引用一\n> 继续\n\n> 引用二\n\n正文。\n",
  table: "| 方法 | 准确率 |\n| --- | --- |\n| A | 90% |\n| B | 95% |\n\n表后段落。\n",
  rules: "上文\n\n---\n\n下文\n\n***\n\n结束\n",
  html: "<!-- 注释\n\n仍在注释中 -->\n\n段落\n\n<pre>\nA\n\nB\n</pre>\n\n后文\n",
  indentedCode: "代码：\n\n    line one\n\n    line two\n\n正文。\n",
  definitions: "参见[论文][1]和[代码][code]。\n\n其他内容。\n\n[1]: https://arxiv.org/abs/1234\n[code]: https://github.com\n",
  long: "",
};
samples.long = Array.from(
  { length: 12 },
  (_, i) =>
    `## 第 ${i + 1} 部分\n\n这一部分讨论 $\\theta_${i}$ 的作用，见公式：\n\n$$\n\\theta_${i} = \\arg\\min_\\theta L(\\theta)\n$$\n\n` +
    `- 优点：收敛快\n- 缺点：对初值敏感\n\n` +
    (i % 3 === 0 ? "```js\nconst a = 1;\n\nconsole.log(a);\n```\n\n" : "") +
    (i % 4 === 1 ? "| a | b |\n|---|---|\n| 1 | 2 |\n\n" : "") +
    `作者在第 ${i + 2} 节给出了证明，其核心是 \\(\\nabla L = 0\\)。\n\n`,
).join("");

/** blocksRender checks that src, rendered block by block, renders as it
 * does whole. */
function blocksRender(src: string) {
  const n = normalizeMath(src);
  const { done, tail } = splitBlocks(n);
  expect(done.join("") + tail).toBe(n);
  expect([...done, tail].map(parseNormalized).join("")).toBe(parseNormalized(n));
  return done;
}

describe("splitBlocks", () => {
  for (const [name, src] of Object.entries(samples)) {
    it(`renders ${name} as the whole text does, at every point of its streaming`, () => {
      const step = src.length > 600 ? 7 : 1;
      for (let i = 0; i <= src.length; i += step) blocksRender(src.slice(0, i));
      blocksRender(src);
    });
  }

  it("splits finished paragraphs off and keeps the last as the tail", () => {
    expect(splitBlocks("a\n\nb\n\nc")).toEqual({ done: ["a\n\n", "b\n\n"], tail: "c" });
    // The block after a blank line may still be a paragraph's own.
    expect(splitBlocks("a\n\n")).toEqual({ done: [], tail: "a\n\n" });
  });

  it("finds most of a long answer done", () => {
    expect(blocksRender(samples.long!).length).toBeGreaterThan(40);
  });

  it("does not split open code, math or HTML blocks", () => {
    expect(splitBlocks("```\na\n\nb").done).toEqual([]);
    expect(splitBlocks("$$\na\n\nb").done).toEqual([]);
    expect(splitBlocks("<!-- a\n\nb").done).toEqual([]);
    expect(splitBlocks("```\na\n\nb\n```\n\nc").done).toEqual(["```\na\n\nb\n```\n\n"]);
  });

  it("keeps a list whole while its items may go on", () => {
    expect(splitBlocks("1. a\n\n2. b").done).toEqual([]);
    expect(splitBlocks("1. a\n\n2. b\n\nc").done).toEqual(["1. a\n\n2. b\n\n"]);
    expect(splitBlocks("- a\n\n  more").done).toEqual([]);
  });

  it("keeps a text with link definitions whole", () => {
    expect(splitBlocks("[a][1]\n\nb\n\n[1]: http://x").done).toEqual([]);
  });
});

describe("kept", () => {
  it("counts the blocks unchanged from the start", () => {
    expect(kept(["a", "b"], ["a", "b", "c"])).toBe(2);
    expect(kept(["a", "b"], ["a", "x"])).toBe(1);
    expect(kept(["a", "b"], ["a"])).toBe(1);
    expect(kept([], ["a"])).toBe(0);
  });
});

describe("wait", () => {
  it("renders at most once an interval", () => {
    expect(wait(1000, 0, 60)).toBe(0);
    expect(wait(1000, 980, 60)).toBe(40);
    expect(wait(1000, 1000, 60)).toBe(60);
    // A clock going back does not wait longer than an interval.
    expect(wait(1000, 2000, 60)).toBe(60);
  });
});
