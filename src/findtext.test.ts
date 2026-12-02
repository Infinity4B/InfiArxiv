import { describe, expect, it } from "vitest";
import { FORMULA, TextIndex, countText, findIn, fold, keep, readingOrder, shownText, startAt, step, type Hit, type Placed } from "./findtext";

/** The source text of each match of a query in a text. */
const matches = (text: string, query: string) => findIn(fold(text), fold(query).text).map((s) => text.slice(s.start, s.end));

describe("fold", () => {
  it("lowers case and takes full-width forms as half-width ones", () => {
    expect(fold("Ｔａｂｌｅ　３（ａ）").text).toBe("table 3(a)");
    expect(fold("ＢＥＲＴ，ＧＰＴ").text).toBe("bert,gpt");
  });

  it("spells out ligatures and takes typographic quotes and dashes as typed", () => {
    expect(fold("ﬁne-tuning “model” 1–2").text).toBe('fine-tuning "model" 1-2');
  });

  it("collapses spaces, drops them at the ends and next to CJK text", () => {
    expect(fold("  a \n\t b  ").text).toBe("a b");
    expect(fold("使用 Transformer 模型").text).toBe("使用transformer模型");
    expect(fold("见 表 3").text).toBe("见表3");
  });

  it("drops soft hyphens and zero-width characters", () => {
    expect(fold("trans­la​tion").text).toBe("translation");
  });

  it("maps each folded code unit back to its source character", () => {
    const f = fold("ﬁ Ａ");
    expect(f.text).toBe("fi a");
    expect(f.from).toEqual([0, 0, 1, 2]);
    expect(f.to).toEqual([1, 1, 2, 3]);
  });

  it("keeps characters outside the BMP whole", () => {
    const f = fold("𠀀x");
    expect(f.text).toBe("𠀀x");
    expect(f.from).toEqual([0, 0, 2]);
    expect(f.to).toEqual([2, 2, 3]);
  });
});

describe("findIn", () => {
  it("finds a query whatever its case, width and spacing", () => {
    expect(matches("Table 3 and TABLE 3, also Ｔａｂｌｅ３", "table 3")).toEqual(["Table 3", "TABLE 3"]);
    expect(matches("使用 Transformer 模型", "Transformer模型")).toEqual(["Transformer 模型"]);
    expect(matches("使用Transformer模型", "transformer 模型")).toEqual(["Transformer模型"]);
  });

  it("finds matches one after another, not overlapping", () => {
    expect(matches("aaaa", "aa")).toEqual(["aa", "aa"]);
  });

  it("maps a match back over ligatures and full-width forms", () => {
    expect(matches("the ﬁrst ﬁgure", "fig")).toEqual(["ﬁg"]);
    expect(matches("（Ａ）", "(a)")).toEqual(["（Ａ）"]);
  });

  it("finds nothing for an empty or blank query", () => {
    expect(findIn(fold("text"), fold("").text)).toEqual([]);
    expect(findIn(fold("text"), fold("   ").text)).toEqual([]);
  });
});

describe("shownText", () => {
  it("takes the tags out and each formula as one character", () => {
    expect(shownText("<b>注意力</b>机制 $O(n^2)$ 的<i>复杂度</i>")).toBe(`注意力机制 ${FORMULA} 的复杂度`);
  });

  it("leaves other angle brackets, and takes the marks of links out", () => {
    expect(shownText("a < b, 见图 2")).toBe("a < b, 见图 2");
  });

  it("does not let a query match inside a formula", () => {
    const t = shownText("设 $x = 1$，则 x 为正");
    expect(matches(t, "x")).toEqual(["x"]);
  });
});

describe("TextIndex", () => {
  const blocks: Placed[] = [
    { id: 0, page: 1, y: 10, h: 20 },
    { id: 1, page: 1, y: 40, h: 20 },
    { id: 2, page: 2, y: 10, h: 20 },
  ];
  const texts = new Map([
    [0, "注意力，<b>注意力</b>"],
    [2, "自注意力"],
  ]);

  it("finds a query in each block, in their order", () => {
    const { hits, per } = new TextIndex().hits(blocks, (id) => texts.get(id), fold("注意力").text);
    expect(hits).toEqual([{ id: 0, k: 0 }, { id: 0, k: 1 }, { id: 2, k: 0 }]);
    expect([...per]).toEqual([[0, 2], [2, 1]]);
  });

  it("folds a block's text again once it changes", () => {
    const index = new TextIndex();
    const a = index.of(0, "Alpha");
    expect(index.of(0, "Alpha")).toBe(a);
    expect(index.of(0, "Beta").text).toBe("beta");
  });
});

describe("readingOrder", () => {
  it("sorts by page, then by id", () => {
    const list = [{ id: 3, page: 2 }, { id: 1, page: 1 }, { id: 0, page: 2 }];
    expect(readingOrder(list).map((b) => b.id)).toEqual([1, 0, 3]);
  });
});

describe("startAt", () => {
  const places = new Map<number, Placed>([
    [0, { id: 0, page: 1, y: 100, h: 50 }],
    [1, { id: 1, page: 2, y: 100, h: 50 }],
    [2, { id: 2, page: 3, y: 100, h: 50 }],
  ]);
  const hits: Hit[] = [{ id: 0, k: 0 }, { id: 1, k: 0 }, { id: 1, k: 1 }, { id: 2, k: 0 }];
  const where = (id: number) => places.get(id);

  it("goes on from the block being read, reaching below the top of the view", () => {
    expect(startAt(hits, where, { page: 2, y: 120 }, 1)).toBe(1);
    expect(startAt(hits, where, { page: 2, y: 160 }, 1)).toBe(3);
    expect(startAt(hits, where, { page: 1, y: 0 }, 1)).toBe(0);
  });

  it("goes back from the last block starting above the top of the view", () => {
    expect(startAt(hits, where, { page: 2, y: 120 }, -1)).toBe(2);
    expect(startAt(hits, where, { page: 2, y: 50 }, -1)).toBe(0);
  });

  it("goes round past either end", () => {
    expect(startAt(hits, where, { page: 9, y: 0 }, 1)).toBe(0);
    expect(startAt(hits, where, { page: 1, y: 0 }, -1)).toBe(3);
  });

  it("is -1 without matches", () => {
    expect(startAt([], where, { page: 1, y: 0 }, 1)).toBe(-1);
  });
});

describe("step", () => {
  it("goes round the ends", () => {
    expect(step(2, 3, 1)).toBe(0);
    expect(step(0, 3, -1)).toBe(2);
    expect(step(1, 3, 1)).toBe(2);
  });

  it("starts at the first or last from none", () => {
    expect(step(-1, 3, 1)).toBe(0);
    expect(step(-1, 3, -1)).toBe(2);
  });

  it("is -1 without matches", () => {
    expect(step(0, 0, 1)).toBe(-1);
  });
});

describe("keep", () => {
  const order = (id: number) => id;

  it("keeps the same match, or the next one after it", () => {
    const hits: Hit[] = [{ id: 0, k: 0 }, { id: 2, k: 0 }, { id: 2, k: 1 }, { id: 5, k: 0 }];
    expect(keep(hits, { id: 2, k: 1 }, order)).toBe(2);
    expect(keep(hits, { id: 3, k: 0 }, order)).toBe(3);
    expect(keep(hits, { id: 2, k: 4 }, order)).toBe(3);
  });

  it("is -1 when nothing is after it, or there was none", () => {
    expect(keep([{ id: 0, k: 0 }], { id: 4, k: 0 }, order)).toBe(-1);
    expect(keep([{ id: 0, k: 0 }], null, order)).toBe(-1);
  });
});

describe("countText", () => {
  it("tells the match shown of how many, or that there are none", () => {
    expect(countText(2, 7, false, "x")).toBe("2 / 7");
    expect(countText(0, 7, true, "x")).toBe("0 / 7…");
    expect(countText(0, 0, false, "x")).toBe("无结果");
    expect(countText(0, 0, true, "x")).toBe("查找中…");
    expect(countText(0, 0, false, "")).toBe("");
  });
});

it("does not search math inside code", () => {
  expect(shownText("<code>$HOME</code> $x$ HOME")).toBe("$HOME "+FORMULA+" HOME");
});
