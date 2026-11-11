import { describe, expect, it } from "vitest";
import type { TextItem } from "./layout";
import { anchorLinks, anchorOf, linkBox, linkParts, linksIn, markLinks, matchLinks, stripLinks, type LinkSource, type LinkState, type PageLink } from "./links";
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

  it("leaves out links that go nowhere it can follow", () => {
    const c = fixture.pages.find((p) => p.block.id === 41)!;
    expect(anchorLinks(c, [{ rect: c.links[0]!.rect }])).toEqual([]);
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
