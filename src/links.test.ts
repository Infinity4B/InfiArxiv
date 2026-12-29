import { describe, expect, it } from "vitest";
import type { TextItem } from "./layout";
import {
  anchorLinks,
  anchorOf,
  filterBleedLinks,
  linkBox,
  linkParts,
  linksIn,
  markLinks,
  matchLinks,
  matchParagraphLinks,
  stripLinks,
  type LinkSource,
  type LinkState,
  type PageLink,
} from "./links";
import type { Box } from "./room";
import data from "./testdata/2306.14048-links.json";

// Lines of 2306.14048 with links on them, as pdf.js reads them, and the
// translations of their blocks.
interface Case {
  page: number;
  viewportTransform: number[];
  /** With its text, for some. */
  block: Box & { page: number; text?: string };
  translation: string;
  items: TextItem[];
  widths: Record<string, Record<number, number>>;
  links: LinkSource[];
}
const fixture = data as unknown as { pages: Case[] };
const of = (block: number) => {
  const c = fixture.pages.find((p) => p.block.id === block)!;
  const links = linksIn(c.block, anchorLinks(c, c.links));
  return { c, links, spans: matchLinks(c.translation, links, c.block.text) };
};
/** The words each span links, and where it goes. */
const linked = (block: number) => {
  const { c, links, spans } = of(block);
  return spans.map((s) => [c.translation.slice(s.start, s.end), links[s.link]!.dest ?? links[s.link]!.url]);
};

describe("anchorLinks", () => {
  it("reads the label under each link of a line set in one text item", () => {
    // pdf.js gives the whole line "systems [1, 2, 3, 4]. However, …" as
    // one item: the glyphs' widths place the numbers.
    expect(of(4).links.map((l) => [l.label, anchorOf(l)?.kind])).toEqual([
      ["1", "cite"], ["2", "cite"], ["3", "cite"], ["4", "cite"], ["5", "cite"], ["6", "cite"],
    ]);
  });

  it("tells a citation from a reference to an appendix", () => {
    expect(of(41).links.map((l) => anchorOf(l))).toEqual([
      { kind: "cite", label: "38" },
      { kind: "appendix", label: "D" },
    ]);
  });

  it("tells a figure by the word before its number", () => {
    const [l] = of(35).links;
    expect(l!.label).toBe("2");
    expect(l!.pre).toMatch(/presented in Figure $/);
    expect(anchorOf(l!)).toEqual({ kind: "figure", label: "2" });
  });

  it("keeps a URL's address, whatever part of it the link lies on", () => {
    // The abstract's URL breaks after https: and only that part is in the
    // block (the rest is lost to #39).
    const [l] = of(2).links;
    expect(l!.text).toBe("https:");
    expect(anchorOf(l!)).toEqual({ kind: "url", label: "https://github.com/FMInference/H2O" });
  });

  it("reads the box the original draws around each link", () => {
    // hyperref's: green around citations, red around references, cyan
    // around URLs, all 1 wide.
    const green = { color: [0, 255, 0], width: 1, style: "solid" };
    expect(of(4).links.map((l) => l.box)).toEqual(Array(6).fill(green));
    expect(of(41).links.map((l) => l.box)).toEqual([green, { color: [255, 0, 0], width: 1, style: "solid" }]);
    expect(of(2).links[0]!.box).toEqual({ color: [0, 255, 255], width: 1, style: "solid" });
  });

  it("reads no box where the original draws none, and the style of one it draws", () => {
    const src = (s: Partial<LinkSource>): LinkSource => ({ rect: [0, 0, 1, 1], dest: "x", ...s });
    expect(linkBox(src({}))).toBeUndefined();
    expect(linkBox(src({ color: [255, 0, 0], borderStyle: { width: 0, style: 1 } }))).toBeUndefined();
    expect(linkBox(src({ color: null, borderStyle: { width: 1, style: 1 } }))).toBeUndefined();
    expect(linkBox(src({ color: new Uint8ClampedArray([255, 0, 0]), borderStyle: { width: 2, style: 2, dashArray: [3, 1] } }))).toEqual({
      color: [255, 0, 0], width: 2, style: "dashed", dash: [3, 1],
    });
    expect(linkBox(src({ color: [0, 0, 0], borderColor: [0, 0, 255], borderStyle: { width: 0.5, style: 5 } }))).toEqual({ color: [0, 0, 255], width: 0.5, style: "underline" });
  });

  it("finds the word of a link where the glyphs are placed off it, the 8 of (Fig. 8)", () => {
    // Placed by widths a little off, as guessed ones are, the dot's middle
    // is in the rect of the 8 and the 8's is past it: the word that fits
    // the rect, nearest to it, is the label, not Fig.
    const widths = { F1: Object.fromEntries([..."(Fig.8)"].map((c, k) => [c.charCodeAt(0), [333, 556, 278, 500, 250, 500, 333][k]!])) };
    const page = { viewportTransform: [1, 0, 0, -1, 0, 200], items: [{ str: "(Fig. 8)", transform: [10, 0, 0, 10, 0, 100], width: 30, fontName: "F1" }], widths };
    const [l] = anchorLinks(page, [{ rect: [17.5, 98, 23, 108], dest: "figure.caption.10" }]);
    expect([l!.label, l!.pre, l!.post]).toEqual(["8", "(Fig. ", ")"]);
    expect(anchorOf(l!)).toEqual({ kind: "figure", label: "8" });
  });

  it("leaves out links that go nowhere it can follow", () => {
    const c = fixture.pages.find((p) => p.block.id === 41)!;
    expect(anchorLinks(c, [{ rect: c.links[0]!.rect }])).toEqual([]);
  });

  it("reads the original glyph ink colour of each link (plain vs coloured vs unknown)", () => {
    const widths = { F1: Object.fromEntries([..."A)B#"].map((c, k) => [c.charCodeAt(0), 500])) };
    const mk = (color?: string | string[]) => ({
      viewportTransform: [1, 0, 0, -1, 0, 200],
      items: [{ str: "A)", transform: [10, 0, 0, 10, 0, 100], width: 10, fontName: "F1", ...(color !== undefined ? { color } : {}) }],
      widths,
    });
    // Without glyph colour info, link.color stays undefined.
    expect(anchorLinks(mk(undefined), [{ rect: [0, 98, 10, 108], dest: "appendix.A" }])[0]!.color).toBeUndefined();
    // Plain black ink sets link.color to "" (hidelinks / black citations).
    expect(anchorLinks(mk("#000000"), [{ rect: [0, 98, 10, 108], dest: "appendix.A" }])[0]!.color).toBe("");
    // Coloured label next to black punctuation keeps the label's colour.
    expect(anchorLinks(mk(["#0000ff", "#000000"]), [{ rect: [0, 98, 10, 108], dest: "appendix.A" }])[0]!.color).toBe("#0000ff");
  });
});

describe("matchLinks", () => {
  it("links each number of [1, 2, 3, 4] to its own reference", () => {
    expect(linked(4)).toEqual([
      ["1", "cite.thoppilan2022lamda"],
      ["2", "cite.yuan2022wordcraft"],
      ["3", "cite.wei2022emergent"],
      ["4", "cite.zhang2023benchmarking"],
      ["5", "cite.pope2022efficiently"],
      ["6", "cite.belady1969anomaly"],
    ]);
  });

  it("links [38] as it is and Appendix D as 附录 D", () => {
    expect(linked(41)).toEqual([
      ["38", "cite.han2019resurrecting"],
      ["附录 D", "appendix.D"],
    ]);
  });

  it("links Figure 2 (a) as 图 2", () => {
    expect(linked(35)).toEqual([["图 2", "figure.caption.3"]]);
  });

  it("links a footnote's mark, $^{1}$, as the translation sets it", () => {
    // The mark's glyph runs on into the word before it: problem1.
    expect(of(8).links.map((l) => [l.text, anchorOf(l)])).toEqual([["problem1.", { kind: "footnote", label: "1" }]]);
    expect(linked(8)).toEqual([["$^{1}$", "Hfootnote.1"]]);
  });

  it("links a footnote's mark in superscript digits, and never another formula", () => {
    const links: PageLink[] = [{ rect: { x: 0, y: 0, w: 1, h: 1 }, dest: "Hfootnote.1", text: "problem1", label: "problem1", pre: "", post: "" }];
    const words = (text: string) => matchLinks(text, links).map((s) => text.slice(s.start, s.end));
    expect(words("组合问题¹。")).toEqual(["¹"]);
    expect(words("组合问题$^1$，见 $^{ 1 }$。")).toEqual(["$^1$", "$^{ 1 }$"]);
    expect(words("组合问题¹²，$x^{1}$、$^{12}$、$^{2}$、$^{1}_{2}$、$10^{1}$ 与 $¹$。")).toEqual([]);
  });

  it("links the whole of a line of the contents that a link lies on", () => {
    // The link lies on all of "A More Implementation Details", which has
    // no label a translation keeps.
    expect(linked(258)).toEqual([["A 更多实现细节", "appendix.A"]]);
    const { c, links } = of(258);
    expect(matchLinks(c.translation, links)).toEqual([]);
    // Nor on a paragraph a link lies on only a few words of.
    expect(matchLinks("  更多实现细节 ", links, "See A More Implementation Details for the details of how we implement it")).toEqual([]);
    const text = "  更多实现细节 ";
    expect(matchLinks(text, links, c.block.text).map((s) => text.slice(s.start, s.end))).toEqual(["更多实现细节"]);
  });

  it("links what the translation keeps of a URL", () => {
    expect(linked(2)).toEqual([["https:", "https://github.com/FMInference/H2O"]]);
  });

  it("never links what only looks like the words", () => {
    const { links } = of(41);
    const words = (text: string) => matchLinks(text, links).map((s) => text.slice(s.start, s.end));
    // No brackets, another number, another appendix, inside a formula.
    expect(words("受 38 启发，见附录 E。")).toEqual([]);
    expect(words("受 [381] 启发，见附录 D.1。")).toEqual([]);
    expect(words("受 $[38]$ 启发，见<b>附录</b> D。")).toEqual([]);
    expect(words("受 [37, 38] 启发，见附录D和图 D。")).toEqual(["38", "附录D"]);
  });

  it("tells figures from tables and sections by the words before their numbers", () => {
    const link = (pre: string, dest: string): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, dest, text: "2", label: "2", pre, post: " shows" });
    const links = [link("as Figure ", "figure.2"), link("see Table ", "table.2"), link("in Section ", "section.2")];
    const text = "如图 2 和表 2 所示（见第 2 节），而图 21、表 2.1 与 2 号样本无关。";
    expect(matchLinks(text, links).map((s) => [text.slice(s.start, s.end), links[s.link]!.dest])).toEqual([
      ["图 2", "figure.2"],
      ["表 2", "table.2"],
      ["第 2 节", "section.2"],
    ]);
  });

  it("links a figure of a list, and a figure in brackets as a figure", () => {
    const link = (pre: string, label: string, dest: string, post = " show"): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, dest, text: label, label, pre, post });
    const links = [
      link("as Figures ", "2", "figure.2"),
      link("as Figures 2 and ", "3", "figure.3"),
      link("results [see Figure ", "4", "figure.4", "] and"),
    ];
    expect(links.map(anchorOf)).toEqual([
      { kind: "figure", label: "2" },
      { kind: "figure", label: "3", listed: true },
      { kind: "figure", label: "4" },
    ]);
    // The [4] is a citation of the translation, not the figure.
    const text = "如图 2 和 3 所示（参见图 4），见 [4]。";
    expect(matchLinks(text, links).map((s) => [text.slice(s.start, s.end), links[s.link]!.dest])).toEqual([
      ["图 2", "figure.2"],
      ["3", "figure.3"],
      ["图 4", "figure.4"],
    ]);
    // In brackets, a destination named for a figure is no citation either.
    expect(anchorOf(link("results [", "4", "figure.4", "] and"))).toBeNull();
  });

  it("links the places of one label in order when its links go to different targets, and none when they do not add up", () => {
    const link = (dest: string): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, dest, text: "10", label: "10", pre: "in Line ", post: " of" });
    const links = [link("algorithm.2"), link("algorithm.1")];
    const two = "在算法 2 第 10 行中……在第 10 行仅用";
    expect(matchLinks(two, links).map((s) => [two.slice(s.start, s.end), links[s.link]!.dest])).toEqual([
      ["第 10 行", "algorithm.2"],
      ["第 10 行", "algorithm.1"],
    ]);
    expect(matchLinks("在第 10 行仅用", links)).toEqual([]);
  });
});

describe("author–year citations", () => {
  /** The links of a sentence of the original, as anchorLinks reads them:
   * each part, after the one before it, with where it goes. hyperref
   * links a citation in parts: Carion et al, then (2025. */
  const linksOf = (sentence: string, parts: [string, string][]): PageLink[] => {
    let from = 0;
    return parts.map(([words, dest]) => {
      const at = sentence.indexOf(words, from);
      from = at + words.length;
      const t = /[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*/.exec(words)!;
      const start = at + t.index;
      const end = start + t[0].length;
      return { rect: { x: 0, y: 0, w: 1, h: 1 }, dest, text: words.trim(), label: t[0], pre: sentence.slice(Math.max(0, start - 200), start), post: sentence.slice(end, end + 200) };
    });
  };
  /** The words each span of a translation links, and where it goes. */
  const linked = (text: string, links: PageLink[]) => matchLinks(text, links).map((s) => [text.slice(s.start, s.end), links[s.link]!.dest]);

  const carion = linksOf("use SAM3 Carion et al. (2025) to ground", [["Carion et al", "cite.carion2025sam"], ["(2025", "cite.carion2025sam"]]);

  it("tells the names and the year of a citation as one", () => {
    expect(carion.map(anchorOf)).toEqual([
      { kind: "cite", label: "Carion et al (2025)", author: "Carion et al", year: "2025" },
      { kind: "cite", label: "Carion et al (2025)", author: "Carion et al", year: "2025" },
    ]);
  });

  it("links the whole of a citation as a translation writes it", () => {
    for (const [text, words] of [
      ["使用 SAM3 Carion et al. (2025) 来定位", "Carion et al. (2025)"],
      ["使用 SAM3 Carion 等 (2025) 来定位", "Carion 等 (2025)"],
      ["使用 SAM3 Carion 等人（2025）来定位", "Carion 等人（2025）"],
      ["使用 SAM3 Carion等人（2025 年）来定位", "Carion等人（2025 年）"],
      ["使用 SAM3（Carion 等人，2025）来定位", "Carion 等人，2025"],
    ]) expect(linked(text!, carion)).toEqual([[words, "cite.carion2025sam"]]);
  });

  it("links one author, two, and a team", () => {
    const links = linksOf("as Liang (2022) and Smith and Jones (2020) show, Qwen Team (2026); Team et al. (2026); Team (2025a); Team (2025c).", [
      ["Liang", "cite.liang"], ["(2022", "cite.liang"],
      ["Smith and Jones", "cite.smith"], ["(2020", "cite.smith"],
      ["Qwen Team", "cite.qwen"], ["2026)", "cite.qwen"],
      ["Team et al.", "cite.kimi"], ["(2026", "cite.kimi"],
      ["Team", "cite.gemini"], ["(2025a", "cite.gemini"],
      ["Team", "cite.pi"], ["(2025c", "cite.pi"],
    ]);
    const text = "如 Liang（2022）和 Smith 和 Jones (2020) 所示，Qwen Team (2026); Team 等 (2026); Team (2025a); Team (2025c)。";
    expect(linked(text, links)).toEqual([
      ["Liang（2022）", "cite.liang"],
      ["Smith 和 Jones (2020)", "cite.smith"],
      ["Qwen Team (2026)", "cite.qwen"],
      ["Team 等 (2026)", "cite.kimi"],
      ["Team (2025a)", "cite.gemini"],
      ["Team (2025c)", "cite.pi"],
    ]);
  });

  it("links each citation of several in one bracket, and the years of one author apart", () => {
    const links = linksOf("guide it (Carion et al., 2025; Yao et al., 2023), as in Huang et al. (2023, 2024) and Wang et al. (2024b,a).", [
      ["Carion et al.", "cite.carion"], ["2025", "cite.carion"],
      ["Yao et al.", "cite.yao"], ["2023", "cite.yao"],
      ["Huang et al.", "cite.huang2023"], ["(2023", "cite.huang2023"], ["2024", "cite.huang2024"],
      ["Wang et al.", "cite.wang2024b"], ["(2024b", "cite.wang2024b"], [",a", "cite.wang2024a"],
    ]);
    expect(anchorOf(links[9]!)).toMatchObject({ author: "Wang et al", year: "2024a" });
    const text = "引导它（Carion 等，2025；Yao 等，2023），如 Huang 等人（2023，2024）与 Wang et al. (2024b,a)。";
    expect(linked(text, links)).toEqual([
      ["Carion 等，2025", "cite.carion"],
      ["Yao 等，2023", "cite.yao"],
      ["Huang 等人（2023", "cite.huang2023"],
      ["2024）", "cite.huang2024"],
      ["Wang et al. (2024b", "cite.wang2024b"],
      ["a)", "cite.wang2024a"],
    ]);
  });

  it("tells 2025a from 2025b of the same authors", () => {
    const links = linksOf("Shi et al. (2025a) and Shi et al. (2025b)", [
      ["Shi et al", "cite.maestro"], ["(2025a", "cite.maestro"],
      ["Shi et al", "cite.hribench"], ["(2025b", "cite.hribench"],
    ]);
    expect(linked("Shi 等 (2025b) 与 Shi 等 (2025a)", links)).toEqual([
      ["Shi 等 (2025b)", "cite.hribench"],
      ["Shi 等 (2025a)", "cite.maestro"],
    ]);
  });

  it("links a citation whose names hyperref splits at a line's end, and one with no year", () => {
    const links = linksOf("diverse goals Liang et al. (2022); Hua et al.. At the same time", [
      ["Liang", "cite.liang"], ["et al.", "cite.liang"], ["(2022", "cite.liang"], ["Hua et al..", "cite.hua"],
    ]);
    expect(linked("面向多样目标 Liang et al. (2022); Hua et al.. 与此同时", links)).toEqual([
      ["Liang et al. (2022)", "cite.liang"],
      ["Hua et al.", "cite.hua"],
    ]);
  });

  it("links the names, not the words before them", () => {
    // MuJoCo is no author, nor In: the names' link starts at Todorov, at
    // Smith, and so do the words linked.
    const links = linksOf("in MuJoCo Todorov et al. (2012). In Smith (2020)", [
      ["Todorov et al.", "cite.mujoco"], ["(2012", "cite.mujoco"],
      ["Smith", "cite.smith"], ["(2020", "cite.smith"],
    ]);
    expect(anchorOf(links[3]!)).toMatchObject({ author: "In Smith" });
    expect(linked("在 MuJoCo Todorov 等人 (2012) 中。In Smith (2020)", links)).toEqual([
      ["Todorov 等人 (2012)", "cite.mujoco"],
      ["Smith (2020)", "cite.smith"],
    ]);
  });

  it("never links the names or the year alone, nor another citation", () => {
    const words = (text: string) => linked(text, carion).map(([w]) => w);
    expect(words("Carion 提出的方法在 2025 年发布。")).toEqual([]);
    expect(words("Carion 等 (2024) 与 Caron 等 (2025)，Carions et al. (2025)，McCarion et al. (2025)")).toEqual([]);
    expect(words("Carion (2025) 与 Carion 和 Yao (2025)")).toEqual([]);
    expect(words("公式 $Carion et al. (2025)$ 中")).toEqual([]);
    // Nor are names and years ever told from a citation in brackets [12],
    // nor from a link that is no citation.
    const [num] = linksOf("as in Carion et al. [12] and", [["12", "cite.carion2025sam"]]);
    expect(anchorOf(num!)).toEqual({ kind: "cite", label: "12" });
    const [fig] = linksOf("see Figure 2 (2025)", [["2", "figure.2"]]);
    expect(anchorOf(fig!)).toEqual({ kind: "figure", label: "2" });
  });

  it("links space-separated (AAAI/Chicago) citations and 3+ author lists with line breaks", () => {
    const sentence = "limited by static datasets (Kim, Finn, and Liang 2025; Li et al. 2025; Kim et al. 2024) and (Wu et al. 2023b; Lanier et al. 2025; Ha and Schmidhuber 2018; Hafner et al. 2022, 2025; Ma 2024).";
    const links = linksOf(sentence, [
      ["Kim, Finn,", "cite.kim2025"], ["and Liang", "cite.kim2025"], ["2025", "cite.kim2025"],
      ["Li et al.", "cite.li2025"], ["2025", "cite.li2025"],
      ["Kim et al.", "cite.kim2024"], ["2024", "cite.kim2024"],
      ["Wu et al.", "cite.wu2023b"], ["2023b", "cite.wu2023b"],
      ["Lanier et al.", "cite.lanier2025"], ["2025", "cite.lanier2025"],
      ["Ha and Schmidhuber", "cite.ha2018"], ["2018", "cite.ha2018"],
      ["Hafner et al.", "cite.hafner2022"], ["2022,", "cite.hafner2022"], ["2025", "cite.hafner2025"],
      ["Ma", "cite.ma2024"], ["2024", "cite.ma2024"],
    ]);
    const text = "受限于静态数据集（Kim, Finn, and Liang 2025; Li et al. 2025; Kim et al. 2024）以及（Wu et al. 2023b; Lanier et al. 2025; Ha and Schmidhuber 2018; Hafner et al. 2022, 2025; Ma 2024）。";
    expect(linked(text, links)).toEqual([
      ["Kim, Finn, and Liang 2025", "cite.kim2025"],
      ["Li et al. 2025", "cite.li2025"],
      ["Kim et al. 2024", "cite.kim2024"],
      ["Wu et al. 2023b", "cite.wu2023b"],
      ["Lanier et al. 2025", "cite.lanier2025"],
      ["Ha and Schmidhuber 2018", "cite.ha2018"],
      ["Hafner et al. 2022", "cite.hafner2022"],
      ["2025", "cite.hafner2025"],
      ["Ma 2024", "cite.ma2024"],
    ]);
    // Chinese conjunction / comma normalization for 3-author citations.
    expect(linked("受限于静态数据集（Kim、Finn 和 Liang 2025）。", links)).toEqual([
      ["Kim、Finn 和 Liang 2025", "cite.kim2025"],
    ]);
  });

  it("handles 3-author line breaks before the second author without swallowing prose before commas", () => {
    const split = linksOf("static datasets (Kim, Finn, and Liang 2025).", [
      ["Kim,", "cite.kim2025"], ["Finn, and Liang", "cite.kim2025"], ["2025", "cite.kim2025"],
    ]);
    expect(linked("静态数据集（Kim, Finn, and Liang 2025）。", split)).toEqual([
      ["Kim, Finn, and Liang 2025", "cite.kim2025"],
    ]);
    const prose = linksOf("However, Smith and Jones (2020) show that", [
      ["Smith and Jones", "cite.smith2020"], ["(2020", "cite.smith2020"],
    ]);
    expect(linked("However, Smith and Jones (2020) 表明", prose)).toEqual([
      ["Smith and Jones (2020)", "cite.smith2020"],
    ]);
  });

  it("rejoins soft line-break hyphens inside author names", () => {
    const links = linksOf("robots (Intelli- gence et al. 2025) and Actor (Ke, Gkanatsios, and Fragki- adaki 2024).", [
      ["Intelli-", "cite.pi"], ["gence et al.", "cite.pi"], ["2025", "cite.pi"],
      ["Ke, Gkanatsios, and Fragki-", "cite.ke2024"], ["adaki", "cite.ke2024"], ["2024", "cite.ke2024"],
    ]);
    expect(linked("机器人（Intelligence et al. 2025）与（Ke, Gkanatsios, and Fragkiadaki 2024）。", links)).toEqual([
      ["Intelligence et al. 2025", "cite.pi"],
      ["Ke, Gkanatsios, and Fragkiadaki 2024", "cite.ke2024"],
    ]);
  });
});

describe("abbreviated references and addresses", () => {
  const link = (pre: string, label: string, dest: string, post: string): PageLink => ({ rect: { x: 0, y: 0, w: 1, h: 1 }, dest, text: label, label, pre, post });
  const linked = (text: string, links: PageLink[]) => matchLinks(text, links).map((s) => [text.slice(s.start, s.end), links[s.link]!.dest ?? links[s.link]!.url]);

  it("links Fig. 8 and Eq. (3)", () => {
    const links = [link("from execution errors (Fig. ", "8", "figure.caption.10", ") qualitatively"), link("as in Eq. (", "3", "equation.3", ") we")];
    expect(links.map(anchorOf)).toEqual([{ kind: "figure", label: "8" }, { kind: "equation", label: "3" }]);
    expect(linked("从执行错误中恢复（图 8），如式 (3) 所示", links)).toEqual([
      ["图 8", "figure.caption.10"],
      ["式 (3)", "equation.3"],
    ]);
  });

  it("links an e-mail address whole, not the end of another", () => {
    const mail: PageLink = { rect: { x: 0, y: 0, w: 1, h: 1 }, url: "mailto:li@x.org", text: "li@x.org", label: "li", pre: "", post: "@x.org" };
    expect(linked("邮箱：ba@x.org, li@x.org", [mail])).toEqual([["li@x.org", "mailto:li@x.org"]]);
  });
});

describe("markLinks", () => {
  it("carries links through text cut into parts, and comes out as the text", () => {
    const text = "受 [38] 启发，见附录 D。";
    const at = (words: string, link: number) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length, link });
    const marked = markLinks(text, [at("38", 0), at("附录 D", 1)]);
    expect(stripLinks(marked)).toBe(text);
    // Cut the marked text at every character: each part still knows its link.
    const state: LinkState = {};
    const cut = [...marked].flatMap((t) => linkParts(t, state));
    const words: [string, number][] = [];
    cut.forEach((p, i) => {
      if (p.link === undefined) return;
      if (cut[i - 1]?.link === p.link) words[words.length - 1]![0] += p.text;
      else words.push([p.text, p.link]);
    });
    expect(words).toEqual([
      ["38", 0],
      ["附录 D", 1],
    ]);
    expect(cut.map((p) => p.text).join("")).toBe(text);
  });
});

describe("protected inline text", () => {
  it("does not treat existing PUA characters as link marks", () => {
    const text = "图  2";
    const marked = markLinks(text, []);
    expect(stripLinks(marked)).toBe(text);
  });

  it("preserves PUA characters while adding link marks", () => {
    const text = "图  2";
    const marked = markLinks(text, [{ start: 0, end: text.length, link: 0 }]);
    expect(stripLinks(marked)).toBe(text);
    expect(linkParts(marked, {}).map((p) => p.text).join("")).toBe(text);
  });
  it("does not match math inside code", () => {
    const link: PageLink = { rect: { x: 0, y: 0, w: 1, h: 1 }, url: "https://example.test", label: "HOME", text: "HOME", pre: "", post: "" };
    expect(matchLinks("<code>$HOME</code> 图 2", [link])).toEqual([]);
  });

  it("matches URLs inside <code> while keeping non-URL anchors masked", () => {
    const urlLink: PageLink = {
      id: "188R",
      rect: { x: 167.54, y: 630.44, w: 276.96, h: 10.52 },
      url: "https://anonymous.4open.science/w/realtimewam/",
      text: "https://anonymous.4open.science/w/realtimewam/.",
      label: "https",
      pre: "Project page: ",
      post: "://anonymous.4open.science/w/realtimewam/.",
    };
    const figLink: PageLink = {
      rect: { x: 100, y: 100, w: 10, h: 10 },
      dest: "figure.2",
      text: "2",
      label: "2",
      pre: "see Figure ",
      post: " for",
    };
    const text = "项目主页：<code>https://anonymous.4open.science/w/realtimewam/</code>，且 <code>图 2</code> 不应误链。";
    const spans = matchLinks(text, [urlLink, figLink]);
    expect(spans.map((s) => [text.slice(s.start, s.end), s.link])).toEqual([
      ["https://anonymous.4open.science/w/realtimewam/", 0],
    ]);
    // PUA marks land strictly inside <code>...</code>.
    const marked = markLinks(text, spans);
    expect(marked).toContain("<code>\uE100https://anonymous.4open.science/w/realtimewam/\uE000</code>");
    expect(stripLinks(marked)).toBe(text);
  });
});

describe("bleed link filtering, WHOLE fallback, cross-page pooling, and semicolon years (#224)", () => {
  const PAGE_W = 612;
  const PAGE_H = 792;
  const pl = (overrides: Partial<PageLink> & Pick<PageLink, "rect">): PageLink => ({
    text: "",
    label: "",
    pre: "",
    post: "",
    ...overrides,
  });

  it("filters pdfTeX cross-page bleed pseudo-annotations (2610.10079 p1/p2) without relying on Block.next", () => {
    const p1Links: PageLink[] = [
      pl({ id: "188R", rect: { x: 167.54, y: 630.44, w: 276.96, h: 10.52 }, url: "https://anonymous.4open.science/w/realtimewam/", text: "https://anonymous.4open.science/w/realtimewam/", label: "https" }),
      pl({ id: "195R", rect: { x: 482.96, y: 695.04, w: 22.03, h: 10.9 }, dest: "cite.yuan2026fastwam", text: "Yuan", label: "Yuan", pre: "(Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; ", post: " ∗Work done" }),
      pl({ id: "200R", rect: { x: 107.0, y: 711.29, w: 397.99, h: 11.61 }, dest: "cite.yuan2026fastwam", text: "∗Work done during an internship at Tsinghua University.", label: "Work", pre: "Yuan ∗", post: " done during an internship at Tsinghua University." }),
      pl({ id: "201R", rect: { x: 107.0, y: 720.9, w: 397.99, h: 12.94 }, dest: "cite.yuan2026fastwam", text: "†Corresponding author.", label: "Corresponding", pre: "University. †", post: " author." }),
      pl({ id: "202R", rect: { x: 107.0, y: 750.38, w: 397.99, h: 13.95 }, dest: "cite.yuan2026fastwam", text: "1arXiv", label: "1arXiv", pre: "author. ", post: "" }),
      pl({ id: "203R", rect: { x: -1.0, y: 791.0, w: 1.99, h: 1.99 }, dest: "cite.yuan2026fastwam" }),
    ];
    const r1 = filterBleedLinks(p1Links, PAGE_W, PAGE_H);
    expect(r1.links.map((l) => l.id)).toEqual(["188R", "195R"]);
    expect(r1.dropped.map((l) => l.id)).toEqual(["200R", "201R", "202R", "203R"]);

    // Even without a compact sibling on the same page, wide bottom/top cite.* bleed is filtered independently.
    const orphan = filterBleedLinks([p1Links[2]!, p1Links[3]!, p1Links[4]!], PAGE_W, PAGE_H);
    expect(orphan.links).toEqual([]);
    expect(orphan.dropped.map((l) => l.id)).toEqual(["200R", "201R", "202R"]);

    // Page 2 corner and header degenerate artifacts (327R / 329R) are dropped while normal cites stay.
    const p2Links: PageLink[] = [
      pl({ id: "327R", rect: { x: -1.0, y: 791.0, w: 1.99, h: 1.99 }, dest: "cite.yuan2026fastwam" }),
      pl({ id: "329R", rect: { x: 107.0, y: 37.96, w: 397.99, h: 1.99 }, dest: "cite.yuan2026fastwam" }),
      pl({ id: "310R", rect: { x: 156.36, y: 259.84, w: 46.67, h: 10.9 }, dest: "cite.wang2026openwam", text: "Wang et al.,", label: "Wang", pre: "et al., 2026; ", post: " et al., 2026)." }),
    ];
    const r2 = filterBleedLinks(p2Links, PAGE_W, PAGE_H);
    expect(r2.links.map((l) => l.id)).toEqual(["310R"]);
    expect(r2.dropped.map((l) => l.id)).toEqual(["327R", "329R"]);
  });

  it("preserves full-width TOC links, long URLs, and normal multi-word citations in filterBleedLinks and WHOLE", () => {
    const toc = pl({ id: "t1", rect: { x: 107, y: 720, w: 398, h: 12 }, dest: "section.1", text: "1 Introduction", label: "1" });
    const longUrl = pl({ id: "u1", rect: { x: 107, y: 735, w: 373.6, h: 10 }, url: "https://proceedings.iclr.cc/paper_files/paper/2025/hash/abc.html", text: "https://proceedings.iclr.cc/paper_files/paper/2025/hash/abc.html", label: "https" });
    const multiAuthor = pl({ id: "c1", rect: { x: 378.8, y: 412.1, w: 131.9, h: 10.9 }, dest: "cite.zhao2020sim", text: "Zhao, Queralta, and Westerlund", label: "Zhao" });
    const res = filterBleedLinks([toc, longUrl, multiAuthor], PAGE_W, PAGE_H);
    expect(res.dropped).toEqual([]);
    expect(res.links.map((l) => l.id)).toEqual(["t1", "u1", "c1"]);

    // TOC line still matches WHOLE fallback.
    expect(matchLinks("1 引言", [toc], "1 Introduction")).toEqual([{ start: 0, end: 4, link: 0 }]);
  });

  it("never binds cite.* or Hfootnote.* via WHOLE fallback or wide-cite linksIn even on unfiltered input", () => {
    const footBlock = { id: 4, x: 119.2, y: 710.0, w: 205.1, h: 22.4, size: 9, lines: 2, kind: "text" };
    const bleedFoot = pl({
      id: "200R",
      rect: { x: 107.0, y: 711.29, w: 397.99, h: 11.61 },
      dest: "cite.yuan2026fastwam",
      text: "∗Work done during an internship at Tsinghua University.",
      label: "Work",
      pre: "",
      post: " done during an internship at Tsinghua University.",
    });
    const hfoot = pl({
      id: "hf1",
      rect: { x: 119.2, y: 711.0, w: 200, h: 11 },
      dest: "Hfootnote.1",
      text: "∗Work done during an internship at Tsinghua University.",
      label: "Work",
      pre: "",
      post: "",
    });
    // linksIn rejects wide cite.* link whose width greatly exceeds the narrow block.
    expect(linksIn(footBlock, [bleedFoot])).toEqual([]);
    // Even if passed directly to matchLinks, WHOLE fallback refuses both cite.* and Hfootnote.*.
    const src = "∗Work done during an internship at Tsinghua University.\n†Corresponding author.";
    const tr = "∗本工作于清华大学实习期间完成。\n†通讯作者。";
    expect(matchLinks(tr, [bleedFoot], src)).toEqual([]);
    expect(matchLinks(tr, [hfoot], src)).toEqual([]);
  });

  it("aggregates cross-page paragraph chain (id=3 + next=6) links and patches broken post context", () => {
    const b3 = {
      id: 3,
      page: 1,
      x: 106.9,
      y: 684.5,
      w: 397.7,
      h: 21.1,
      size: 10,
      lines: 2,
      kind: "text",
      text: "World Action Models (WAMs) integrate visual dynamics modeling with action generation, providing predictive representations for robotic control (Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan",
    };
    const b6 = {
      id: 6,
      page: 2,
      x: 107.4,
      y: 260.2,
      w: 398.4,
      h: 64.9,
      size: 10,
      lines: 6,
      kind: "text",
      text: "et al., 2026; Wang et al., 2026). However, their substantial inference cost limits how quickly a robot can respond to changes in its environment (Black et al., 2025b).",
    };
    const p1Pre = "robotic control (Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; ";
    const p1Links: PageLink[] = [
      pl({ id: "189R", rect: { x: 287.14, y: 695.04, w: 39.23, h: 10.9 }, dest: "cite.cen2025worldvla", text: "(Cen et al.", label: "Cen", pre: "control (", post: " et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan" }),
      pl({ id: "191R", rect: { x: 354.04, y: 695.04, w: 32.73, h: 10.9 }, dest: "cite.bi2025motus", text: "Bi et al.", label: "Bi", pre: "Cen et al., 2025; ", post: " et al., 2025; Kim et al., 2026; Yuan" }),
      pl({ id: "193R", rect: { x: 414.44, y: 695.04, w: 40.86, h: 10.9 }, dest: "cite.kim2026cosmospolicy", text: "Kim et al.,", label: "Kim", pre: "Bi et al., 2025; ", post: " et al., 2026; Yuan" }),
      pl({ id: "195R", rect: { x: 482.96, y: 695.04, w: 22.03, h: 10.9 }, dest: "cite.yuan2026fastwam", text: "Yuan", label: "Yuan", pre: p1Pre, post: " ∗Work done during an internship" }),
    ];
    const p2Links: PageLink[] = [
      pl({ id: "332R", rect: { x: 107.0, y: 259.84, w: 21.29, h: 10.9 }, dest: "cite.yuan2026fastwam", text: "et al.,", label: "et", pre: "Figure 2 ", post: " al., 2026; Wang et al., 2026)." }),
      pl({ id: "309R", rect: { x: 131.27, y: 259.84, w: 21.84, h: 10.9 }, dest: "cite.yuan2026fastwam", text: "2026;", label: "2026", pre: "Figure 2 et al., ", post: "; Wang et al., 2026)." }),
      pl({ id: "310R", rect: { x: 156.36, y: 259.84, w: 46.67, h: 10.9 }, dest: "cite.wang2026openwam", text: "Wang et al.,", label: "Wang", pre: "et al., 2026; ", post: " et al., 2026)." }),
      pl({ id: "312R", rect: { x: 456.92, y: 281.76, w: 46.84, h: 10.9 }, dest: "cite.black2025rtc", text: "Black et al.,", label: "Black", pre: "action (", post: " et al., 2025b)." }),
    ];
    const chain = [
      { block: b3, links: p1Links },
      { block: b6, links: p2Links },
    ];
    const tr3 = "世界动作模型（WAMs）提供预测性表征（Cen et al., 2025; Bi et al., 2025; Kim et al., 2026; Yuan et al., 2026; Wang et al., 2026）。";
    const m3 = matchParagraphLinks(tr3, chain, 0, b3.text);
    expect(m3.spans.map((s) => [tr3.slice(s.start, s.end), m3.links[s.link]!.dest, m3.links[s.link]!.page])).toEqual([
      ["Cen et al., 2025", "cite.cen2025worldvla", 1],
      ["Bi et al., 2025", "cite.bi2025motus", 1],
      ["Kim et al., 2026", "cite.kim2026cosmospolicy", 1],
      ["Yuan et al., 2026", "cite.yuan2026fastwam", 1],
      ["Wang et al., 2026", "cite.wang2026openwam", 2],
    ]);

    // Continuation block id=6 only links Black et al., 2025b — no links from id=3 leak onto id=6.
    const tr6 = "然而，其高昂的推理成本限制了响应速度（Black et al., 2025b）。";
    const m6 = matchParagraphLinks(tr6, chain, 1, b6.text);
    expect(m6.spans.map((s) => [tr6.slice(s.start, s.end), m6.links[s.link]!.dest, m6.links[s.link]!.page])).toEqual([
      ["Black et al., 2025b", "cite.black2025rtc", 2],
    ]);
  });

  it("keeps reading order and avoids cross-binding in two-column continuation with repeated author+year", () => {
    const col1 = { id: 10, page: 1, x: 50, y: 650, w: 230, h: 40, size: 10, lines: 3, kind: "text", text: "First study by Smith et al. (2025) and" };
    const col2 = { id: 11, page: 1, x: 320, y: 60, w: 230, h: 40, size: 10, lines: 3, kind: "text", text: "second study by Smith et al. (2025) here." };
    const s1a = pl({ rect: { x: 120, y: 660, w: 40, h: 10 }, dest: "cite.smith_first", text: "Smith et al.", label: "Smith", pre: "by ", post: " et al. (2025) and" });
    const s1y = pl({ rect: { x: 165, y: 660, w: 20, h: 10 }, dest: "cite.smith_first", text: "2025", label: "2025", pre: "by Smith et al. (", post: ") and" });
    const s2a = pl({ rect: { x: 390, y: 70, w: 40, h: 10 }, dest: "cite.smith_second", text: "Smith et al.", label: "Smith", pre: "by ", post: " et al. (2025) here." });
    const s2y = pl({ rect: { x: 435, y: 70, w: 20, h: 10 }, dest: "cite.smith_second", text: "2025", label: "2025", pre: "by Smith et al. (", post: ") here." });
    const all = [s1a, s1y, s2a, s2y];
    const chain = [
      { block: col1, links: all },
      { block: col2, links: all },
    ];
    // When each column keeps its own citation, each column binds to its own target.
    const r1 = matchParagraphLinks("首项研究 Smith et al. (2025)", chain, 0, col1.text);
    expect(r1.spans.map((s) => r1.links[s.link]!.dest)).toEqual(["cite.smith_first"]);
    const r2 = matchParagraphLinks("第二项研究 Smith et al. (2025)", chain, 1, col2.text);
    expect(r2.spans.map((s) => r2.links[s.link]!.dest)).toEqual(["cite.smith_second"]);
    // When translation merges both citations into col1 and leaves col2 without citations,
    // col1 preserves exact reading order and col2 gets no spurious link.
    const mergedTr = "首项研究 Smith et al. (2025) 与第二项研究 Smith et al. (2025)";
    const rMerged = matchParagraphLinks(mergedTr, chain, 0, col1.text);
    expect(rMerged.spans.map((s) => rMerged.links[s.link]!.dest)).toEqual(["cite.smith_first", "cite.smith_second"]);
    const rEmpty = matchParagraphLinks("此处继续讨论该结论。", chain, 1, col2.text);
    expect(rEmpty.spans).toEqual([]);
  });

  it("matches semicolon-separated multi-suffix years without swallowing a following author", () => {
    const ji1 = pl({ rect: { x: 10, y: 10, w: 40, h: 10 }, dest: "cite.ji2026sag", text: "2026c;", label: "2026c", pre: "(Ji et al., ", post: ";b)" });
    const ji2 = pl({ rect: { x: 52, y: 10, w: 8, h: 10 }, dest: "cite.ji2026testtimesparsity", text: "b)", label: "b", pre: "(Ji et al., 2026c;", post: ")" });
    const li1 = pl({ rect: { x: 10, y: 30, w: 40, h: 10 }, dest: "cite.li2025spvla", text: "2026c", label: "2026c", pre: "(Li et al., ", post: ";b)" });
    const li2 = pl({ rect: { x: 52, y: 30, w: 8, h: 10 }, dest: "cite.li2026elegantvla", text: ";b", label: "b", pre: "(Li et al., 2026c;", post: ")" });
    expect(anchorOf(ji2)).toEqual({ kind: "cite", label: "Ji et al (2026b)", author: "Ji et al", year: "2026b" });
    expect(anchorOf(li2)).toEqual({ kind: "cite", label: "Li et al (2026b)", author: "Li et al", year: "2026b" });

    const text = "剪枝方法（Ji et al., 2026c;b），调度方法（Li et al., 2026c;b）。";
    const spans = matchLinks(text, [ji1, ji2, li1, li2]);
    expect(spans.map((s) => [text.slice(s.start, s.end), [ji1, ji2, li1, li2][s.link]!.dest])).toEqual([
      ["Ji et al., 2026c", "cite.ji2026sag"],
      ["b", "cite.ji2026testtimesparsity"],
      ["Li et al., 2026c", "cite.li2025spvla"],
      ["b", "cite.li2026elegantvla"],
    ]);

    // Does not swallow another author or prose after a semicolon.
    const combined = "结合多项工作（Ji et al., 2026c;b; Li et al., 2026c;b; a survey）。";
    const cSpans = matchLinks(combined, [ji1, ji2, li1, li2]);
    expect(cSpans.map((s) => [combined.slice(s.start, s.end), [ji1, ji2, li1, li2][s.link]!.dest])).toEqual([
      ["Ji et al., 2026c", "cite.ji2026sag"],
      ["b", "cite.ji2026testtimesparsity"],
      ["Li et al., 2026c", "cite.li2025spvla"],
      ["b", "cite.li2026elegantvla"],
    ]);
  });

  it("patches a yearless et al. link at the end of a page with the year on the next page", () => {
    const b1 = { id: 1, page: 5, x: 50, y: 700, w: 230, h: 30, size: 10, lines: 2, kind: "text", text: "including GR-1 (Wu et al." };
    const b2 = { id: 2, page: 6, x: 50, y: 60, w: 230, h: 30, size: 10, lines: 2, kind: "text", text: "2023a) and others." };
    const l1 = pl({ rect: { x: 140, y: 710, w: 40, h: 10 }, dest: "cite.wu2023a", text: "Wu et al.", label: "Wu", pre: "GR-1 (", post: " et al." });
    const l2 = pl({ rect: { x: 55, y: 65, w: 25, h: 10 }, dest: "cite.wu2023a", text: "2023a)", label: "2023a", pre: "", post: ") and others." });
    const chain = [
      { block: b1, links: [l1] },
      { block: b2, links: [l2] },
    ];
    const r = matchParagraphLinks("包括 GR-1（Wu et al. 2023a）等。", chain, 0, b1.text);
    expect(r.spans.map((s) => ["包括 GR-1（Wu et al. 2023a）等。".slice(s.start, s.end), r.links[s.link]!.dest])).toEqual([
      ["Wu et al. 2023a", "cite.wu2023a"],
    ]);
  });
});
