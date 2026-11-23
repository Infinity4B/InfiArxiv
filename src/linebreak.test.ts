import { describe, expect, it } from "vitest";
import { asLaidOut, footMark, lineBoxes, loose, splitBreakable, supDigits, supFormula } from "./linebreak";

const pieces = (text: string) => splitBreakable(text).map((c) => (c.allowBreak ? "|" : "") + c.text).join("");

describe("splitBreakable", () => {
  it("cuts URLs after / and ., but not in or right after ://", () => {
    expect(pieces("项目主页：https://guava-harness.github.io")).toBe("项目主页：https://guava-|harness.|github.|io");
    expect(pieces("https://github.com/hdacnw/guava-release.")).toBe("https://github.|com/|hdacnw/|guava-|release.");
    expect(pieces("见 github.com/hdacnw/guava-release。")).toBe("见 github.|com/|hdacnw/|guava-|release。");
    expect(pieces("www.example.org/a")).toBe("www.|example.|org/|a");
  });

  it("cuts e-mails after @ and ., with a list of names in braces", () => {
    expect(pieces("作者邮箱：hwl@umd.edu, shaoxiong@illinois.edu")).toBe("作者邮箱：hwl@|umd.|edu, shaoxiong@|illinois.|edu");
    expect(pieces("{hwl,abc}@umd.edu")).toBe("{hwl,abc}@|umd.|edu");
  });

  it("cuts after a hyphen in a word", () => {
    expect(pieces("伊利诺伊大学厄巴纳-香槟分校 Urbana-Champaign，Guava-4B。")).toBe("伊利诺伊大学厄巴纳-|香槟分校 Urbana-|Champaign，Guava-|4B。");
  });

  it("leaves the rest whole", () => {
    expect(splitBreakable("我们收集了 3.14 条轨迹（e.g., Qwen3.5-4B）。")).toEqual([{ text: "我们收集了 3.14 条轨迹（e.g., Qwen3.5-4B）。" }]);
    expect(splitBreakable("a/b and Qwen3.5-4B/Qwen3-8B, -1, 2020-2021")).toEqual([{ text: "a/b and Qwen3.5-4B/Qwen3-8B, -1, 2020-2021" }]);
    expect(splitBreakable("")).toEqual([]);
  });
});

describe("markers", () => {
  it("tells superscripts and marks", () => {
    for (const s of ["$^{1}$", "$^3$", "$^{*}$", "$^{1,2}$"]) expect(supFormula.test(s), s).toBe(true);
    for (const s of ["$H_2$", "$x^2$", "$^{1}$ and $^{2}$"]) expect(supFormula.test(s), s).toBe(false);
    for (const s of ["¹", "¹,²", "¹,∗"]) expect(supDigits.test(s), s).toBe(true);
    expect(supDigits.test("1")).toBe(false);
    for (const s of ["∗", "†", "*"]) expect(footMark.test(s), s).toBe(true);
    expect(footMark.test("a")).toBe(false);
  });
});

describe("asLaidOut", () => {
  it("keeps the lines of a line list, and runs on those a model left in prose", () => {
    expect(asLaidOut("Date: June 18\nCode: x", "日期：6 月 18 日\n代码：x")).toBe("日期：6 月 18 日\n代码：x");
    expect(asLaidOut("One paragraph.", "第一句。\n第二句 \n uses BERT\nmodels")).toBe("第一句。第二句 uses BERT models");
    expect(asLaidOut("One paragraph.", "一段")).toBe("一段");
  });
});

describe("loose", () => {
  it("tells lines too short to justify", () => {
    // 1 em short of a 20-em line: the gap between two characters grows by 0.05 em.
    expect(loose(19, 20, 1)).toBe(false);
    // 项目主页： alone on a line, its URL on the next.
    expect(loose(5, 20, 1)).toBe(true);
    // 配备智能体 and a citation that went on to the next line.
    expect(loose(15, 20, 1)).toBe(true);
    // More than 3 ems short, even of a long line.
    expect(loose(46, 50, 1)).toBe(true);
    expect(loose(48, 50, 1)).toBe(false);
    // At any size.
    expect(loose(190, 200, 10)).toBe(false);
    expect(loose(150, 200, 10)).toBe(true);
  });
});

describe("lineBoxes", () => {
  it("groups the boxes of text by line, a superscript's with its line's", () => {
    const rects = [
      { left: 10, right: 100, top: 0, bottom: 12 },
      { left: 100, right: 104, top: -2, bottom: 6 }, // a superscript
      { left: 104, right: 190, top: 0, bottom: 12 },
      { left: 10, right: 50, top: 14, bottom: 26 },
      { left: 10, right: 10, top: 28, bottom: 40 }, // empty
    ];
    expect(lineBoxes(rects, 10)).toEqual([
      { left: 10, right: 190, top: -2, bottom: 12 },
      { left: 10, right: 50, top: 14, bottom: 26 },
    ]);
  });
});
