import { describe, expect, it } from "vitest";
import { unwrapLines } from "./copytext";

describe("unwrapLines", () => {
  it("joins the lines of a paragraph with spaces", () => {
    expect(unwrapLines("We propose a new\nsimple network\narchitecture.")).toBe("We propose a new simple network architecture.");
  });

  it("keeps blank lines as paragraph breaks", () => {
    expect(unwrapLines("First line\nof one.\n\nSecond\nparagraph.")).toBe("First line of one.\n\nSecond paragraph.");
  });

  it("treats a run of blank or whitespace-only lines as one break", () => {
    expect(unwrapLines("One.\n  \n\n\t\nTwo.")).toBe("One.\n\nTwo.");
  });

  it("puts a hyphenated word back together", () => {
    expect(unwrapLines("the Transfor-\nmer model")).toBe("the Transformer model");
    expect(unwrapLines("a transfor-\nmer")).toBe("a transformer");
  });

  it("joins hyphenation in non-ASCII letters too", () => {
    expect(unwrapLines("eine Verallgemei-\nnerung")).toBe("eine Verallgemeinerung");
    expect(unwrapLines("na-\nïve")).toBe("naïve");
  });

  it("keeps a hyphen before an upper-case letter or a digit, without a space", () => {
    expect(unwrapLines("pre-\nBERT models")).toBe("pre-BERT models");
    expect(unwrapLines("COVID-\n19 cases")).toBe("COVID-19 cases");
  });

  it("keeps a hyphen that does not follow a letter", () => {
    expect(unwrapLines("from 1990-\nonwards")).toBe("from 1990-onwards");
    expect(unwrapLines("a list:\n- item")).toBe("a list: - item");
  });

  it("drops a soft hyphen at a line end", () => {
    expect(unwrapLines("hyphen\u00ad\nation")).toBe("hyphenation");
  });

  it("does not put spaces between CJK characters", () => {
    expect(unwrapLines("我们提出了一种新的\n简单网络结构。")).toBe("我们提出了一种新的简单网络结构。");
    expect(unwrapLines("注意力机制，\n完全不用循环")).toBe("注意力机制，完全不用循环");
    expect(unwrapLines("日本語の\nテキスト")).toBe("日本語のテキスト");
  });

  it("joins CJK and Latin text without a space", () => {
    expect(unwrapLines("我们使用\nTransformer")).toBe("我们使用Transformer");
    expect(unwrapLines("BERT\n模型")).toBe("BERT模型");
  });

  it("keeps spaces between Korean words", () => {
    expect(unwrapLines("한국어\n문장")).toBe("한국어 문장");
  });

  it("trims each line and the whole text", () => {
    expect(unwrapLines("  leading \n  trailing  \n")).toBe("leading trailing");
    expect(unwrapLines("\n\nonly\n\n")).toBe("only");
  });

  it("handles Windows and old Mac line ends", () => {
    expect(unwrapLines("one\r\ntwo\r\n\r\nthree\rfour")).toBe("one two\n\nthree four");
  });

  it("leaves a single line and empty text alone", () => {
    expect(unwrapLines("Attention is all you need.")).toBe("Attention is all you need.");
    expect(unwrapLines("")).toBe("");
    expect(unwrapLines(" \n \n")).toBe("");
  });

  it("joins hyphenation across a line that ends in spaces", () => {
    expect(unwrapLines("transfor- \nmer")).toBe("transformer");
  });
});
