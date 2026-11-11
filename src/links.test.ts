import { describe, expect, it } from "vitest";
import type { TextItem } from "./layout";
import { anchorLinks, anchorOf, linkParts, linksIn, markLinks, matchLinks, stripLinks, type LinkSource, type LinkState, type PageLink } from "./links";
import type { Box } from "./room";
import data from "./testdata/2306.14048-links.json";

// Lines of 2306.14048 with links on them, as pdf.js reads them, and the
// translations of their blocks.
interface Case {
  page: number;
  viewportTransform: number[];
  block: Box & { page: number };
  translation: string;
  items: TextItem[];
  widths: Record<string, Record<number, number>>;
  links: LinkSource[];
}
const fixture = data as unknown as { pages: Case[] };
const of = (block: number) => {
  const c = fixture.pages.find((p) => p.block.id === block)!;
  const links = linksIn(c.block, anchorLinks(c, c.links));
  return { c, links, spans: matchLinks(c.translation, links) };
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
