import { describe, expect, it } from "vitest";
import { analyze, type Block, boldFont, italicFont, LAYOUT_VERSION, linesOf, matchesUnderline, mathFont, writeTags, type PageText, type Rule, type TextItem } from "./layout";

const fonts: PageText["fonts"] = {
  rm: { name: "ABCDEF+NimbusRomNo9L-Regu" },
  it: { name: "ABCDEF+NimbusRomNo9L-ReguItal" },
  bf: { name: "ABCDEF+NimbusRomNo9L-Medi" },
  ss: { name: "ABCDEF+CMSS10" },
  ss8: { name: "ABCDEF+CMSS8" },
  mi: { name: "ABCDEF+CMMI10" },
  mib: { name: "ABCDEF+CMMIB10" },
  bx: { name: "ABCDEF+CMBX10" },
  r7: { name: "ABCDEF+CMR7" },
  tt: { name: "ABCDEF+SFTT1000" },
  sy: { name: "ABCDEF+CMSY10" },
  ex: { name: "ABCDEF+CMEX10" },
  r10: { name: "ABCDEF+CMR10" },
};

/** A part of a line: its font, its text, its size and rise if not 10 and
 * 0, and how far it is set from the end of the part before it (back, if
 * negative), if not 0. */
type Part = [font: string, str: string, size?: number, rise?: number, dx?: number];

/** page sets lines of parts, each 12 points below the last, from the top;
 * a line given as [y, parts] starts at y. Characters are half their size
 * wide. */
function page(...lines: (Part[] | [number, Part[]])[]): PageText {
  const items: TextItem[] = [];
  let y = 700;
  for (const l of lines) {
    const [top, parts] = typeof l[0] === "number" ? (l as [number, Part[]]) : [y, l as Part[]];
    y = top;
    let x = 72;
    for (const [font, str, size = 10, rise = 0, dx = 0] of parts) {
      x += dx;
      const width = str.length * size * 0.5;
      items.push({ str, fontName: font, width, transform: [size, 0, 0, size, x, y + rise] });
      x += width;
    }
    y -= 12;
  }
  return { width: 612, height: 792, viewportTransform: [1, 0, 0, -1, 0, 792], items, fonts };
}

const filler: Part[] = [["rm", "and so the text of the paragraph goes on for a while longer"]];

describe("analyze", () => {
  it("marks italic words, sub- and superscripts, but not math", () => {
    const layout = analyze([
      page(
        [["rm", "We call these tokens "], ["it", "Heavy Hitters"], ["rm", " (H"], ["ss8", "2", 7, -1.5], ["rm", "), and the"]],
        [["mi", "x"], ["r7", "2", 7, 3.5], ["rm", " term is small, a combinatorial problem"], ["rm", "1", 7, 3.6], ["rm", ". Let"]],
        [["it", "x"], ["rm", " + "], ["it", "y"], ["rm", " = "], ["it", "z"], ["rm", " hold for all inputs we have seen so far."]],
        filler,
        filler,
        [100, [["rm", "1", 6, 3], ["rm", "Belady's Algorithm is optimal for standard cache, but not for the KV cache.", 8]]],
      ),
    ]);
    expect(layout.blocks.map((b) => b.text)).toEqual([
      "We call these tokens <i>Heavy Hitters</i> (H$_{2}$), and the x2 term is small, a combinatorial problem$^{1}$. Let " +
        "x + y = z hold for all inputs we have seen so far. " +
        "and so the text of the paragraph goes on for a while longer and so the text of the paragraph goes on for a while longer",
      "$^{1}$Belady's Algorithm is optimal for standard cache, but not for the KV cache.",
    ]);
  });

  it("bridges a theorem's math in italics, and nests bold in it", () => {
    const layout = analyze([
      page(
        [["bf", "Lemma 1."], ["rm", " "], ["it", "Let "], ["mi", "x"], ["it", " denote the input. "], ["bf", "Remark."], ["it", " It holds"]],
        [["it", "for every input that we have seen."], ["rm", " The proof is in the appendix of the paper."]],
        filler,
        filler,
      ),
    ]);
    expect(layout.blocks[0]!.text).toBe(
      "<b>Lemma 1.</b> <i>Let x denote the input. <b>Remark.</b> It holds for every input that we have seen.</i> The proof is in the appendix of the paper. " +
        "and so the text of the paragraph goes on for a while longer and so the text of the paragraph goes on for a while longer",
    );
  });

  it("keeps bold measures and short labels, but not the math's bold symbols", () => {
    const layout = analyze([
      page(
        [
          ["rm", "The best value is "], ["bf", "71.2%"], ["rm", ", the error "], ["bf", "±0.5"], ["rm", ", and the score "], ["bf", "3.928"], ["rm", " in our runs. Eight "],
          ["bf", "VM"], ["rm", " entries and the "], ["bf", "VA"], ["rm", " baseline, the "], ["bf", "RL"], ["rm", " baseline and the "], ["bf", "AI"],
          ["rm", " method, and "], ["bf", "3D"], ["rm", " points. We write "], ["bf", "x"], ["rm", ", which is one symbol, and "], ["bf", "W"], ["rm", ", which is another, for vectors; "],
          ["bf", "Q1:"], ["rm", " for the question, "], ["bf", "A1:"], ["rm", " for the answer, "], ["mib", "2"], ["rm", " for a math two, and "],
          ["bf", "A"], ["bf", "1", 7, -1.5], ["rm", " for a symbol with a subscript. Bold "], ["bx", "1"], ["rm", ", a lone digit, and "], ["bf", "WW"], ["rm", " as a product, stay plain."],
        ],
        filler,
        filler,
      ),
    ]);
    expect(layout.blocks[0]!.text).toBe(
      "The best value is <b>71.2%</b>, the error <b>±0.5</b>, and the score <b>3.928</b> in our runs. " +
        "Eight <b>VM</b> entries and the <b>VA</b> baseline, the <b>RL</b> baseline and the <b>AI</b> method, and <b>3D</b> points. " +
        "We write x, which is one symbol, and W, which is another, for vectors; <b>Q1:</b> for the question, <b>A1:</b> for the answer, 2 for a math two, and A$_{1}$ for a symbol with a subscript. " +
        "Bold 1, a lone digit, and WW as a product, stay plain. " +
        "and so the text of the paragraph goes on for a while longer and so the text of the paragraph goes on for a while longer",
    );
  });

  it("starts a block at each list item, and at a bold lead-in after one", () => {
    const layout = analyze([
      page(
        [["rm", "Then we define the process with our policy and its parts, here"]],
        [["rm", "– which is what we want – and for each token in it we have"]],
        [["rm", "• Let S denote the tokens in the cache when predicting a token"]],
        [["rm", "  "], ["rm", "and it goes on here with more words about the cache."]],
        [["rm", "    "], ["rm", "– scalar D is the sum of the weights that we have kept"]],
        [["rm", "• The eviction policy updates the set from the information."]],
        [["bf", "Remark 2.3."], ["rm", " Our goal is to find a policy such that the output is"]],
        [["rm", "similar to the original one without limiting the cache size."]],
      ),
    ]);
    expect(layout.blocks.map((b) => b.text)).toEqual([
      "Then we define the process with our policy and its parts, here – which is what we want – and for each token in it we have",
      "• Let S denote the tokens in the cache when predicting a token and it goes on here with more words about the cache.",
      "– scalar D is the sum of the weights that we have kept",
      "• The eviction policy updates the set from the information.",
      "<b>Remark 2.3.</b> Our goal is to find a policy such that the output is similar to the original one without limiting the cache size.",
    ]);
    expect(layout.blocks.every((b) => b.kind === "text" && b.next === undefined)).toBe(true);
  });

  it("keeps a list item of math and two words as text", () => {
    const layout = analyze([page(filler, filler, filler, [], [["rm", "• Coverage functions"]], [["rm", "• For all sets X, Y ⊂ [n] that satisfy Z ⊂ X ⊂ Y, we have f (X) ≥ f (Y)"]])]);
    expect(layout.blocks.map((b) => [b.kind, b.text.slice(0, 12)])).toEqual([
      ["text", "and so the t"],
      ["text", "• Coverage f"],
      ["text", "• For all se"],
    ]);
  });

  it("keeps text with much math in it, by the words set in text fonts", () => {
    const layout = analyze([
      page(
        filler,
        [],
        [["rm", "If we load the sequence of "], ["mi", "S1, S2, Sn"], ["rm", " (we promise that "], ["sy", "|"], ["mi", "Si"], ["sy", "| ≤ "], ["mi", "k"], ["rm", " and "], ["sy", "|"], ["mi", "Si\\Si"], ["sy", "−"], ["r10", "1"], ["sy", "| ≤ "], ["r10", "1) into"]],
        [["rm", "Definition 4.1, i.e., for each "], ["mi", "i"], ["sy", " ∈ "], ["r10", "["], ["mi", "n"], ["r10", "]"], ["rm", ", we choose "], ["mi", "Z"], ["r10", " = "], ["mi", "Si"], ["rm", ", it becomes"]],
        [["rm", "a particular instance of the problem."]],
        [],
        [["rm", "• We define "], ["mi", "u"], ["r10", "("], ["mi", "x"], ["r10", ")"], ["rm", " as Definition D.35."]],
        [["rm", "• We construct "], ["mi", "Si"], ["sy", " ← "], ["r10", "("], ["mi", "Si"], ["sy", "−"], ["r10", "1 "], ["sy", "∪ {"], ["mi", "i"], ["sy", "}) \\ {"], ["mi", "u"], ["sy", "}"], ["rm", " as "], ["mi", "u"], ["sy", " ← "], ["r10", "arg max "], ["mi", "F"], ["r10", "("], ["mi", "S"], ["r10", ")"]],
        [],
        [["rm", "For a matrix "], ["mi", "A"], ["sy", " ∈ "], ["mi", "R"], ["mi", "n×k", 7, 3.5], ["r10", " ("], ["rm", "suppose "], ["mi", "n"], ["sy", " ≥ "], ["mi", "k"], ["r10", "), "], ["rm", "we use "], ["sy", "∥"], ["mi", "A"], ["sy", "∥"], ["rm", " to denote its norm, i.e., "], ["sy", "∥"], ["mi", "A"], ["sy", "∥"], ["r10", " ="]],
      ),
    ]);
    expect(layout.blocks.map((b) => [b.kind, b.text.slice(0, 16)])).toEqual([
      ["text", "and so the text "],
      ["text", "If we load the s"],
      ["text", "• We define u(x)"],
      ["text", "• We construct S"],
      ["text", "For a matrix A ∈"],
    ]);
  });

  it("skips algorithms, contents, tables and code, however many words they have", () => {
    const layout = analyze([
      page(
        filler,
        [],
        [["r10", "1: "], ["bf", "procedure"], ["rm", " Eviction("], ["mi", "Q, K, k"], ["r10", ")"]],
        [["r10", "2: "], ["mi", "S"], ["r7", "0", 7, -1.5], ["sy", " ← ∅"], ["rm", "   ▷ Initialize the set of the tokens"]],
        [["r10", "3: "], ["bf", "for"], ["mi", " i"], ["r10", " = 1 "], ["sy", "→"], ["mi", " n "], ["bf", "do"], ["rm", "   ▷ Linear scan of each token"]],
        [["r10", "4: "], ["bf", "if"], ["rm", " the cache is not full yet with the tokens "], ["bf", "then"]],
        [],
        [["rm", "D.1 Notations . . . . . . . . . . . . . . . . . . . . . . . . . . 32"]],
        [["rm", "D.2 Submodular . . . . . . . . . . . . . . . . . . . . . . . . . 33"]],
        [["rm", "D.3 Dynamic Submodular . . . . . . . . . . . . . . . . . . . . 34"]],
        [],
        [["rm", "Methods PiQA COPA OpenbookQA Winogrande"]],
        [["rm", "Full 80.09 81.00 44.80 71.51 0-shot Full 78.89 76.00"]],
        [["rm", "Local 57.94 56.00 28.40 51.30 H2O 79.22 85.00 43.80"]],
        [],
        [["tt", "k_new , v_new , evict_ids = cache_write_buffer . pop ()"]],
        [["tt", "# circular queue for the last K entries"]],
        [["tt", "new_k_cache , new_v_cache = compute_attention (h , ...)"]],
      ),
    ]);
    expect(layout.blocks.map((b) => b.text)).toEqual([filler[0]![1]]);
  });

  it("keeps a line whole where an accent is drawn before its letter", () => {
    // \widetilde{S}: cmex's tilde, which pdf.js reads as "e", raised, then
    // the S, set back under it, starting left of the tilde's end.
    const tilde: Part[] = [["ex", "e", 10, 2.5, 1], ["mi", "S", 10, 0, -6.4], ["mi", "i", 7, -1.5]];
    const layout = analyze([
      page(
        [["bf", "Theorem 4.4"], ["it", " Under the mild assumption, let "], ["mi", "k"], ["it", " denote the budget, then we can show"]],
        [["it", "the set "], ...tilde, ["it", " we generate each for token "], ["mi", "i"], ["it", " satisfy that "], ["mi", "f"], ["r10", "("], ...tilde, ["r10", ") "], ["sy", "≥"], ["r10", " (1 "], ["sy", "−"], ["mi", " α"], ["r10", ") max "], ["mi", "f"], ["r10", "("], ["mi", "S"], ["r10", ")"], ["sy", " −"], ["mi", " β,"]],
        [["it", "where "], ["mi", "α, β >"], ["r10", " 0"], ["it", " are parameters."]],
        [],
        filler,
      ),
    ]);
    expect(layout.blocks).toHaveLength(2);
    const text = layout.blocks[0]!.text.replace(/<\/?[bi]>/g, "");
    expect(text).toContain("then we can show the set S\u0303i we generate each for token i satisfy that f(S\u0303i) ≥ (1 − α) max f(S) − β, where α, β > 0 are parameters.");
  });

  it("joins a URL broken across lines to its paragraph", () => {
    const layout = analyze([
      page(filler, filler, [["rm", "and the code of the paper and its data is available at https:"]], [["tt", "//github.com/FMInference/H2O."]]),
    ]);
    expect(layout.blocks).toHaveLength(1);
    expect(layout.blocks[0]!.text).toMatch(/ available at https:\/\/github\.com\/FMInference\/H2O\.$/);
  });

  it("goes on with a sentence when the next line opens in another font", () => {
    // The short line is set mostly in italics, the one above in roman; the
    // second one, without math, would look like a heading.
    for (const rest of [". For each i ∈ [n], for the i-th token, we have", ". For each token in turn, we have"]) {
      const layout = analyze([
        page(
          filler,
          filler,
          [["bf", "Definition 2.2"], ["rm", " (The generative process, informal). "], ["it", "Let k denote the size of the"]],
          [["ss", "KV cache"], ["it", rest]],
          filler,
        ),
      ]);
      expect(layout.blocks, rest).toHaveLength(1);
      expect(layout.blocks[0]!.text.replace(/<\/?[bi]>/g, "")).toContain(`Let k denote the size of the KV cache${rest} and so`);
    }
  });

  it("leaves scripts out where the text has a $ of its own", () => {
    const layout = analyze([page([["rm", "It costs $5 and H"], ["ss8", "2", 7, -1.5], ["rm", " costs more, and so the text goes"]], filler, filler)]);
    expect(layout.blocks[0]!.text).toMatch(/^It costs \$5 and H2 costs more/);
  });

  it("keeps line breaks in superscript affiliation lists and metadata blocks, not in prose", () => {
    const layout = analyze([
      page(
        // Affiliation list with raised superscripts (like Guava page 1).
        [["rm", "1", 6, 3.5], ["rm", "University of Maryland College Park"]],
        [["rm", "2", 6, 3.5], ["rm", "University of Illinois Urbana-Champaign"]],
        [["rm", "3", 6, 3.5], ["rm", "University of Waterloo"]],
        [["rm", "* Equal contribution"]],
        [],
        // Key-value metadata block.
        [["rm", "Date: June 18, 2026"]],
        [["rm", "Author E-mails: hwl@umd.edu, xiruili@umd.edu"]],
        [["rm", "Project Page: https://guava-harness.github.io"]],
        [["rm", "Code: https://github.com/hdacnw/guava-release"]],
        [],
        // Ordinary prose paragraph: must stay on a single line.
        [["rm", "Recent progress in vision language models and driven agents has shown"]],
        [["rm", "broad capabilities in visual understanding, reasoning, and tool use."]],
        [["rm", "When equipped with an agentic harness, they interpret instructions."]],
      ),
    ]);
    expect(layout.version).toBe(LAYOUT_VERSION);
    expect(layout.version).toBeGreaterThanOrEqual(11);
    expect(layout.blocks.map((b) => b.text)).toEqual([
      "$^{1}$University of Maryland College Park\n$^{2}$University of Illinois Urbana-Champaign\n$^{3}$University of Waterloo\n* Equal contribution",
      "Date: June 18, 2026\nAuthor E-mails: hwl@umd.edu, xiruili@umd.edu\nProject Page: https://guava-harness.github.io\nCode: https://github.com/hdacnw/guava-release",
      "Recent progress in vision language models and driven agents has shown broad capabilities in visual understanding, reasoning, and tool use. When equipped with an agentic harness, they interpret instructions.",
    ]);
    // Line-list blocks do not chain via next.
    expect(layout.blocks.every((b) => b.next === undefined)).toBe(true);
  });

  it("keeps a wrapped item with its continuation, and bold labels to their own lines", () => {
    const layout = analyze([
      page(
        filler,
        filler,
        [],
        [["rm", "1", 6, 3.5], ["rm", "University of Maryland College Park"]],
        [["rm", "2", 6, 3.5], ["rm", "Mohamed bin Zayed University of Artificial"]],
        [["rm", "Intelligence"]],
        [["rm", "3", 6, 3.5], ["rm", "Amazon FAR"]],
        [],
        [["bf", "Date:"], ["rm", " June 18, 2026"]],
        [["bf", "Author E-mails:"], ["rm", " hwl@umd.edu, shaoxiong@illinois.edu"]],
        [["bf", "Project Page:"], ["rm", " https://guava-harness.github.io"]],
        [["bf", "Code:"], ["rm", " https://github.com/hdacnw/guava-release"]],
      ),
    ]);
    expect(layout.blocks.slice(1).map((b) => b.text)).toEqual([
      "$^{1}$University of Maryland College Park\n$^{2}$Mohamed bin Zayed University of Artificial Intelligence\n$^{3}$Amazon FAR",
      "<b>Date:</b> June 18, 2026\n<b>Author E-mails:</b> hwl@umd.edu, shaoxiong@illinois.edu\n" +
        "<b>Project Page:</b> https://guava-harness.github.io\n<b>Code:</b> https://github.com/hdacnw/guava-release",
    ]);
  });

  it("keeps line breaks before the entries of a reference block", () => {
    const layout = analyze([
      page(
        [["bf", "References", 12]],
        // The end of an entry from the column before, then a whole one.
        [670, [["rm", "other things. In Proceedings of ICML, 2024.", 10, 0, 10]]],
        [["rm", "[2] Carol Lee. Vision language models for manipulation tasks and"]],
        [["rm", "other things. In Proceedings of NeurIPS, 2025.", 10, 0, 10]],
        [],
        filler,
      ),
    ]);
    expect(layout.blocks[1]!.text).toBe(
      "other things. In Proceedings of ICML, 2024.\n[2] Carol Lee. Vision language models for manipulation tasks and other things. In Proceedings of NeurIPS, 2025.",
    );
  });
});

describe("underlines", () => {
  // Fonts whose glyphs are half an em wide, as page sets them.
  const half = Object.fromEntries(Array.from({ length: 95 }, (_, i) => [i + 32, 500]));
  const even = Object.fromEntries(Object.entries(fonts!).map(([id, f]) => [id, { ...f, widths: half }]));
  /** The page of lines, with rules. */
  const ruled = (rules: Rule[], ...lines: Parameters<typeof page>) => ({ ...page(...lines), fonts: even, rules });
  /** A rule under the line whose baseline is y (in PDF space) from x0 to
   * x1: as LaTeX's \underline sets it, 0.4 thick, its top dy below the
   * baseline. */
  const under = (y: number, x0: number, x1: number, dy = 3.2, h = 0.4): Rule => ({ x0, x1, y0: 792 - y + dy, y1: 792 - y + dy + h });
  /** Where the k-th character of a line set from x = 72 at size 10 starts. */
  const at = (k: number) => 72 + 5 * k;
  const texts = (p: PageText) => analyze([p]).blocks.map((b) => b.text);

  it("underlines the words a rule is drawn under, in italics or not", () => {
    // 2306.14048, p2: "Sparsity for small cache size" in italics and
    // underlined, not the colon after it.
    const lead = "Sparsity for small cache size";
    const p = ruled(
      [under(700, at(0), at(lead.length)), under(676, at(28), at(41))],
      [["it", lead], ["rm", ": We observe that even when trained densely, the attention"]],
      [["rm", "matrices of LLMs are over 95% sparse at inference time, as is"]],
      [["rm", "shown in our figures and in heavy hitters of this paper here."]],
    );
    expect(texts(p)).toEqual([
      "<i><u>Sparsity for small cache size</u></i>: We observe that even when trained densely, the attention " +
        "matrices of LLMs are over 95% sparse at inference time, as is shown in our figures and in <u>heavy hitters</u> of this paper here.",
    ]);
  });

  it("underlines word by word, as ulem does, the same word at the same place on two lines too", () => {
    // ulem draws a rule under each word, and one under each space.
    const words = (y: number, from: number, ws: string[]) => {
      const out: Rule[] = [];
      let k = from;
      for (const w of ws) {
        out.push(under(y, at(k), at(k + w.length), 2.2), under(y, at(k + w.length) - 0.5, at(k + w.length + 1) + 0.5, 2.2));
        k += w.length + 1;
      }
      return out.slice(0, -1);
    };
    const p = ruled(
      [...words(700, 0, ["arXiv", "preprint"]), ...words(688, 0, ["arXiv", "preprint"])],
      [["rm", "arXiv preprint arXiv:2307.03109, by many authors of the paper"]],
      [["rm", "arXiv preprint with more of the reference going on and on here."]],
    );
    expect(texts(p)[0]).toMatch(/^<u>arXiv preprint<\/u> arXiv:2307\.03109, by many authors of the paper <u>arXiv preprint<\/u> with more/);
  });

  it("leaves out the footnote rule, a separator and a figure's lines", () => {
    const body: Part[] = [["rm", "the last line of the page's text, before the footnotes go on."]];
    const p = ruled(
      [
        // The footnote rule: 11 points under the text, 3 above the footnote.
        { x0: 72, x1: 220, y0: 792 - 400 + 11, y1: 792 - 400 + 11.4 },
        // A rule across the page under a short line.
        under(500, 72, 540),
        // A figure's axis, with no text above it.
        under(300, 72, 300, 8),
      ],
      [400, body],
      [380, [["rm", "1", 6, 3], ["rm", "Belady's Algorithm is optimal for standard cache, but not KV.", 8]]],
      [500, [["rm", "A short line here."]]],
      [520, filler],
    );
    for (const t of texts(p)) expect(t).not.toContain("<u>");
  });

  it("leaves out a table's rules: wider than the caption, or under it with their twins", () => {
    const caption = "Table 1: Results of the methods on the benchmark we use here.";
    const wide = ruled([under(700, 60, 560)], [["rm", caption]], [600, filler]);
    expect(texts(wide)[0]).toBe(caption);
    // Running on well past the end of the text, or from well before its
    // start, which covers most of it.
    const past = ruled([under(700, 72, at(caption.length) + 40)], [["rm", caption]], [600, filler]);
    expect(texts(past)[0]).toBe(caption);
    const before = ruled([under(700, 30, at(caption.length))], [["rm", caption]], [600, filler]);
    expect(texts(before)[0]).toBe(caption);
    // Within the text's ends, but over a wide gap: across a table's cells.
    const cells = ruled([under(700, 72, 312)], [["rm", "Method name"], ["rm", "Score of it", 10, 0, 130]], [600, filler]);
    expect(linesOf(cells)[0]!.under.some((u) => u)).toBe(false);
    // A table narrower than its caption: \toprule just under it, and
    // \midrule and \bottomrule as wide below.
    const rules = [under(700, at(9) + 2, at(48) + 2, 3.3, 0.8), under(680, at(9) + 2, at(48) + 2, 3, 0.5), under(640, at(9) + 2, at(48) + 2, 3, 0.8)];
    const narrow = ruled(rules, [["rm", caption]], [690, [["rm", "Method", 9, 0, 60], ["rm", "Score", 9, 0, 80]]], [600, filler]);
    expect(texts(narrow).join(" ")).not.toContain("<u>");
  });

  it("leaves out a fraction's bar and an overline", () => {
    // Text, then 1/2 inline: the numerator raised, the denominator lowered,
    // the bar on the axis, under the numerator.
    const frac = ruled(
      [{ x0: at(26), x1: at(26) + 4, y0: 792 - 700 - 2.7, y1: 792 - 700 - 2.3 }],
      [["rm", "the share of tokens kept is "], ["r7", "1", 7, 3.9, -10], ["r7", "2", 7, -3.4, -3.5], ["rm", " of all of them, and so on and so"]],
      filler,
    );
    expect(texts(frac)[0]).not.toContain("<u>");
    // \overline{AB} on the second line, set close: the bar is as far under
    // the first line's baseline as an underline would be.
    const over = ruled(
      [{ x0: at(8), x1: at(10), y0: 792 - 689 - 8.2, y1: 792 - 689 - 7.8 }],
      [["rm", "the set of all the inputs that we have seen so far in the run"]],
      [689, [["rm", "and the "], ["mi", "AB"], ["rm", " is closed under the operations we use here"]]],
    );
    expect(texts(over)[0]).not.toContain("<u>");
    // A bar through small letters: a strikeout, or \overline{xy}.
    const through = ruled([{ x0: at(4), x1: at(10), y0: 792 - 700 - 3, y1: 792 - 700 - 2.6 }], [["rm", "the struck words are not underlined at all, and so on"]], filler);
    expect(texts(through)[0]).not.toContain("<u>");
  });

  it("leaves out a bar too thick for the text", () => {
    const p = ruled([under(700, at(4), at(9), 2, 1.5)], [["rm", "the words over a thick bar, as in a chart, and so on"]], filler);
    expect(texts(p)[0]).not.toContain("<u>");
  });

  it("keeps a line's characters as they were, rules or not", () => {
    const p = ruled([under(700, at(4), at(9))], [["rm", "the words and so on"]]);
    const [l] = linesOf(p);
    expect(l!.text).toBe("the words and so on");
    expect(l!.under.map((u) => (u ? "^" : " ")).join("")).toBe("    ^^^^^          ");
  });

  it("writes <u> nested with bold and italics", () => {
    const U = 4;
    expect(writeTags([..."abcd"], [U | 2, U | 2, U, 0])).toBe("<u><i>ab</i>c</u>d");
    expect(writeTags([..."abcd"], [2, 2 | U, 2 | U, 1])).toBe("<i>a<u>bc</u></i><b>d</b>");
  });

  it("records only accepted underline rules on the owning block", () => {
    const lead = "Sparsity for small cache size";
    const u1 = under(700, at(0), at(lead.length));
    const u2 = under(676, at(28), at(41));
    const footnoteRule: Rule = { x0: 72, x1: 220, y0: 792 - 400 + 11, y1: 792 - 400 + 11.4 };
    const separator = under(500, 72, 540);
    const thickBar = under(688, at(0), at(10), 2, 1.5);
    const p = ruled(
      [u1, u2, footnoteRule, separator, thickBar],
      [["it", lead], ["rm", ": We observe that even when trained densely, the attention"]],
      [["rm", "matrices of LLMs are over 95% sparse at inference time, as is"]],
      [["rm", "shown in our figures and in heavy hitters of this paper here."]],
      [500, [["rm", "A short line here."]]],
      [400, [["rm", "the last line of the page's text, before the footnotes go on."]]],
    );
    const blocks = analyze([p]).blocks;
    const first = blocks.find((b) => b.text.includes("Sparsity"))!;
    expect(first.underlines).toEqual([
      { x: u1.x0, y: u1.y0, w: u1.x1 - u1.x0, h: 0.4 },
      { x: u2.x0, y: u2.y0, w: u2.x1 - u2.x0, h: 0.4 },
    ]);
    for (const other of blocks.filter((b) => b !== first)) {
      expect(other.underlines).toBeUndefined();
    }
  });

  it("matchesUnderline matches thin horizontal rules within tolerance and rejects others", () => {
    const rec = [{ x: 108, y: 528.27, w: 113.76, h: 0.4 }];
    expect(matchesUnderline({ x0: 108, x1: 221.762, y0: 528.267, y1: 528.665 }, rec)).toBe(true);
    // Slightly shifted or different length (e.g. a table rule or frame)
    expect(matchesUnderline({ x0: 108, x1: 250, y0: 528.27, y1: 528.67 }, rec)).toBe(false);
    expect(matchesUnderline({ x0: 108, x1: 221.76, y0: 530.27, y1: 530.67 }, rec)).toBe(false);
    // Thick filled box
    expect(matchesUnderline({ x0: 108, x1: 221.76, y0: 520, y1: 535 }, rec)).toBe(false);
    // Zero-thickness hairline stroke recorded with h=0
    expect(matchesUnderline({ x0: 100, x1: 160, y0: 200, y1: 200 }, [{ x: 100, y: 200, w: 60, h: 0 }])).toBe(true);
  });
});

describe("fonts", () => {
  it("tells italic faces from the math italic", () => {
    const italic = ["NimbusRomNo9L-ReguItal", "NimbusRomNo9L-MediItal", "Times-Italic", "TimesNewRomanPS-ItalicMT", "Helvetica-Oblique",
      "MinionPro-It", "MinionPro-BoldIt", "CMTI10", "CMSL10", "CMBXTI10", "LMRoman10-Italic", "SFTI1000", "ECTI1000", "LinLibertineTI", "LinBiolinumTBI"];
    const not = ["NimbusRomNo9L-Regu", "CMR10", "CMSS10", "CMMI10", "CMMI7", "LMMathItalic10-Regular", "rtxmi", "NewTXMI", "CMSY10", "LinLibertineT", "Unit-Regular"];
    for (const name of italic) expect(italicFont({ name: `ABCDEF+${name}` }), name).toBe(true);
    for (const name of not) expect(italicFont({ name: `ABCDEF+${name}` }), name).toBe(false);
    expect(mathFont({ name: "CMMI10" }) && mathFont({ name: "LMMathItalic10-Regular" }) && !mathFont({ name: "CMSS10" })).toBe(true);
    expect(italicFont({ name: "CMMI10", italic: true })).toBe(false);
    expect(boldFont({ name: "NimbusRomNo9L-MediItal" }) && italicFont({ name: "NimbusRomNo9L-MediItal" })).toBe(true);
  });

  it("tells TeX's bold text faces from their regular ones", () => {
    const bold = ["ptmb8r", "ptmbi8r", "phvb8t", "pplb8r", "bchb8t", "putb8r", "qtmb8t", "qplb8r", "qhvb8t", "rtxb", "ntxb", "t1xb", "zplb", "SFXC1095", "ECXC1095"];
    const regular = ["ptmr8r", "phvr8t", "pplr8r", "bchr8t", "putr8r", "qtmr8t", "qplr8r", "qhvr8t", "rtxr", "ntxr", "t1xr", "zplr", "SFXM1095", "ECRM1000"];
    for (const name of bold) expect(boldFont({ name: `ABCDEF+${name}` }), name).toBe(true);
    for (const name of regular) expect(boldFont({ name: `ABCDEF+${name}` }), name).toBe(false);
  });
});

describe("writeTags", () => {
  const B = 1;
  const I = 2;
  const w = (s: string, marks: number[]) => writeTags([...s], marks);
  it("nests the longer span outside", () => {
    expect(w("abcd", [I, I | B, I | B, I])).toBe("<i>a<b>bc</b>d</i>");
    expect(w("abcd", [B | I, B, B, 0])).toBe("<b><i>a</i>bc</b>d");
    expect(w("abcd", [B, B | I, I, I])).toBe("<b>a<i>b</i></b><i>cd</i>");
  });
});

describe("tables", () => {
  /** A cell: its font, its text, where it starts, and its size if not 9. */
  type Cell = [font: string, str: string, x: number, size?: number];
  /** A page of lines set at y (in PDF space), each of cells placed where
   * they start, with rules (y in PDF space too, from x0 to x1). Characters
   * are half their size wide, as page sets them. */
  function sheet(lines: [y: number, cells: Cell[]][], rules: [y: number, x0: number, x1: number][] = []): PageText {
    const items: TextItem[] = [];
    for (const [y, cells] of lines)
      for (const [font, str, x, size = 9] of cells) items.push({ str, fontName: font, width: str.length * size * 0.5, transform: [size, 0, 0, size, x, y] });
    return {
      width: 612, height: 792, viewportTransform: [1, 0, 0, -1, 0, 792], items, fonts,
      rules: rules.map(([y, x0, x1]) => ({ x0, x1, y0: 792 - y - 0.2, y1: 792 - y + 0.2 })),
    };
  }
  /** The paragraph below the tables, its lines of filler, from y down. */
  const prose = (y: number): [number, Cell[]][] => [0, 1, 2].map((k) => [y - 12 * k, [["rm", filler[0]![1], 72, 10]]]);
  const paragraph = [filler[0]![1], filler[0]![1], filler[0]![1]].join(" ");
  const shown = (p: PageText) => analyze([p]).blocks.map((b) => [b.kind, b.text, ...(b.align ? [b.align] : [])]);

  it("makes each text cell of a booktabs table a block, and no block of its numbers", () => {
    const p = sheet(
      [
        [700, [["rm", "Table 1: Harness study across model scales, over seven tasks.", 72, 10]]],
        [676, [["rm", "Harness configuration", 150], ["rm", "GPT-5.4", 300], ["rm", "Qwen3.5-4B", 360]]],
        [662, [["rm", "Full", 150], ["bf", "88.6", 300], ["bf", "22.9", 360]]],
        [651, [["rm", "Image only", 150], ["rm", "56.2", 300], ["rm", "3.8", 364]]],
        [640, [["rm", "Image + gripper state", 150], ["rm", "77.1", 300], ["rm", "10.5", 360]]],
        [629, [["rm", "Low-level tools", 150], ["rm", "73.3", 300], ["rm", "4.8", 364]]],
        ...prose(590),
      ],
      [[690, 148, 410], [672, 148, 410], [625, 148, 410]],
    );
    expect(shown(p)).toEqual([
      ["caption", "Table 1: Harness study across model scales, over seven tasks."],
      ["cell", "Harness configuration"],
      ["cell", "Full"],
      ["cell", "Image only"],
      ["cell", "Image + gripper state"],
      ["cell", "Low-level tools"],
      ["text", paragraph],
    ]);
    // Each in its own box, as wide as the column of row names, short of
    // the numbers beside it.
    const cells = analyze([p]).blocks.filter((b) => b.kind === "cell");
    for (const b of cells) {
      expect(b.x).toBeCloseTo(149.4, 0);
      expect(b.x + b.w).toBeLessThan(300);
      expect(b.lines).toBe(1);
    }
    expect(new Set(cells.map((b) => b.w)).size).toBe(1);
  });

  it("keeps a bold number in a cell that has words", () => {
    const p = sheet(
      [
        [700, [["rm", "Table 9: Best values across methods.", 72, 10]]],
        [676, [["rm", "Method", 150], ["rm", "Score", 300]]],
        [662, [["rm", "Ours ", 150], ["bf", "71.2", 172.5], ["rm", "0.1", 300]]],
        [651, [["rm", "Ours ", 150], ["bf", "3.928", 172.5], ["rm", "0.2", 300]]],
        [640, [["rm", "Ours ", 150], ["bf", "98.5%", 172.5], ["rm", "0.3", 300]]],
        ...prose(600),
      ],
      [[690, 148, 410], [672, 148, 410], [625, 148, 410]],
    );
    expect(shown(p)).toEqual([
      ["caption", "Table 9: Best values across methods."],
      ["cell", "Method"],
      ["cell", "Score"],
      ["cell", "Ours <b>71.2</b>"],
      ["cell", "Ours <b>3.928</b>"],
      ["cell", "Ours <b>98.5%</b>"],
      ["text", paragraph],
    ]);
  });

  it("gives the names of groups of rows blocks of their own, a group of two rows too", () => {
    const p = sheet(
      [
        [700, [["rm", "Table 2: Quantitative comparison on simulation tasks.", 72, 10]]],
        [676, [["rm", "Task", 100], ["tt", "GPT-5.4", 300], ["tt", "Guava-4B", 380]]],
        [662, [["it", "Seen tasks", 106]]],
        [651, [["rm", "Place can in box", 100], ["bf", "100.0", 300], ["bf", "100.0", 380]]],
        [640, [["rm", "Arrange by size", 100], ["bf", "100.0", 300], ["rm", "90.0", 382]]],
        [629, [["rm", "Remove cube from tray", 100], ["rm", "83.3", 302], ["bf", "100.0", 380]]],
        [614, [["it", "Unseen instructions", 106]]],
        [603, [["rm", "Reverse cube stacking", 100], ["bf", "96.7", 302], ["rm", "93.3", 382]]],
        [592, [["rm", "Arrange by decreasing size", 100], ["bf", "93.3", 302], ["rm", "83.3", 382]]],
        ...prose(560),
      ],
      [[690, 98, 430], [672, 98, 430], [625, 98, 430], [588, 98, 430]],
    );
    expect(shown(p)).toEqual([
      ["caption", "Table 2: Quantitative comparison on simulation tasks."],
      ["cell", "Task"],
      ["cell", "<i>Seen tasks</i>"],
      ["cell", "Place can in box"],
      ["cell", "Arrange by size"],
      ["cell", "Remove cube from tray"],
      ["cell", "<i>Unseen instructions</i>"],
      ["cell", "Reverse cube stacking"],
      ["cell", "Arrange by decreasing size"],
      ["text", paragraph],
    ]);
  });

  it("centres the name of a group centred over the table, and finds a caption without a colon", () => {
    const p = sheet(
      [
        [700, [["rm", "Table 5 Results of the harness with additional models.", 72, 10]]],
        [676, [["bf", "Task Name", 80], ["tt", "Gemini-3.1-Pro", 250], ["tt", "Qwen3.5-2B", 400]]],
        [662, [["it", "Unseen instructions", 220]]],
        [651, [["rm", "stack cube reverse order", 80], ["rm", "100.0", 260], ["rm", "6.7", 410]]],
        [640, [["rm", "arrange by size reverse direction", 80], ["rm", "86.7", 262], ["rm", "0.0", 410]]],
        [625, [["it", "Unseen objects", 231]]],
        [614, [["rm", "pick up carrot", 80], ["bf", "100.0", 260], ["rm", "26.7", 408]]],
        [603, [["rm", "push pot", 80], ["rm", "60.0", 262], ["rm", "0.0", 410]]],
        ...prose(560),
      ],
      [[690, 78, 440], [672, 78, 440], [599, 78, 440]],
    );
    expect(shown(p)).toEqual([
      ["text", "Table 5 Results of the harness with additional models."],
      ["cell", "<b>Task Name</b>"],
      ["cell", "<i>Unseen instructions</i>", "center"],
      ["cell", "stack cube reverse order"],
      ["cell", "arrange by size reverse direction"],
      ["cell", "<i>Unseen objects</i>", "center"],
      ["cell", "pick up carrot"],
      ["cell", "push pot"],
      ["text", paragraph],
    ]);
    // Its box is centred where it is, in the middle of the table.
    const b = analyze([p]).blocks.find((b) => b.text.includes("Unseen instructions"))!;
    expect(b.x + b.w / 2).toBeCloseTo(220 + (19 * 4.5) / 2, 0);
    expect(b.w).toBeGreaterThan(19 * 4.5 + 100);
  });

  it("joins a row name wrapped onto a line of its own, and centres a centred column", () => {
    const p = sheet(
      [
        [700, [["rm", "Table 3: Ablations of the harness.", 72, 10]]],
        [676, [["rm", "Variant", 150], ["rm", "Success", 300]]],
        [662, [["rm", "Image + gripper", 150], ["rm", "77.1", 304]]],
        [652, [["rm", "state and tools", 150]]],
        [640, [["rm", "Full", 188.25], ["rm", "88.6", 304]]],
        [629, [["rm", "Multi-action planning", 150], ["rm", "82.9", 304]]],
        ...prose(590),
      ],
      [[690, 148, 340], [672, 148, 340], [625, 148, 340]],
    );
    expect(shown(p)).toEqual([
      ["caption", "Table 3: Ablations of the harness."],
      ["cell", "Variant"],
      ["cell", "Success"],
      ["cell", "Image + gripper state and tools"],
      ["cell", "Full", "center"],
      ["cell", "Multi-action planning"],
      ["text", paragraph],
    ]);
    expect(analyze([p]).blocks.find((b) => b.text.startsWith("Image"))!.lines).toBe(2);
  });

  it("finds a table above its caption, and leaves a paragraph set beside it whole", () => {
    // A table on the right of the column, its caption below it, and a
    // paragraph's lines on the left, on the same baselines.
    const left = (y: number, s: string): [number, Cell[]] => [y, [["rm", s, 72, 10]]];
    const p = sheet(
      [
        [700, [["rm", "Methods", 330], ["rm", "PiQA", 420], ["rm", "COPA", 480]]],
        left(700, "We evaluate the models with a cache budget"),
        [688, [["rm", "Full cache", 330], ["rm", "80.09", 420], ["rm", "81.00", 480]]],
        left(688, "ranging from four to one hundred percent on"),
        [676, [["rm", "Local window", 330], ["rm", "57.94", 420], ["rm", "56.00", 480]]],
        left(676, "the shot tasks. The results are summarized"),
        [664, [["rm", "Heavy hitters", 330], ["rm", "79.22", 420], ["rm", "85.00", 480]]],
        left(664, "in the table beside this text, where a few"),
        [646, [["rm", "Table 1: Comparison with the full cache.", 330, 9]]],
        left(652, "observations can be drawn from the numbers."),
      ],
      [[710, 328, 510], [697, 328, 510], [660, 328, 510]],
    );
    expect(shown(p)).toEqual([
      ["text", "We evaluate the models with a cache budget ranging from four to one hundred percent on the shot tasks. The results are summarized in the table beside this text, where a few observations can be drawn from the numbers."],
      ["cell", "Methods"],
      ["cell", "Full cache"],
      ["cell", "Local window"],
      ["cell", "Heavy hitters"],
      ["caption", "Table 1: Comparison with the full cache."],
    ]);
  });

  it("leaves paragraphs, lists and algorithms after a table caption alone", () => {
    const p = (caption: string) => sheet(
      [
        // A caption over an algorithm, its lines numbered apart.
        [700, [["rm", caption, 72, 10]]],
        [684, [["r10", "1:", 80], ["bf", "procedure Evict(Q, K, 4)", 96]]],
        [672, [["r10", "2:", 80], ["rm", "for i = 1 to 10 do", 108]]],
        [660, [["r10", "3:", 80], ["rm", "keep the 16 tokens", 120]]],
        // A numbered list.
        [630, [["rm", "1.", 72, 10], ["rm", "The first item of the list goes on for some words.", 90, 10]]],
        [618, [["rm", "2.", 72, 10], ["rm", "The second item of the list goes on for some words.", 90, 10]]],
        [606, [["rm", "3.", 72, 10], ["rm", "The third item of the list goes on for some words too.", 90, 10]]],
        // A paragraph that names a table, and one with numbers in it.
        [576, [["rm", "Table 6 demonstrates that the method keeps 20.4 points and 15.5 points", 72, 10]]],
        [564, [["rm", "of accuracy at 4 and 8 bits, about as much as the full model keeps.", 72, 10]]],
      ],
      [[692, 72, 540], [654, 72, 540]],
    );
    // As they are under a figure's caption, which no table is under.
    const blocks = analyze([p("Table 4: The eviction procedure, step by step.")]).blocks;
    const figure = analyze([p("Figure 4: The eviction procedure, step by step.")]).blocks;
    const geometry = (b: Block) => [b.kind, b.text, b.x, b.y, b.w, b.h];
    expect(blocks.some((b) => b.kind === "cell")).toBe(false);
    expect(blocks.slice(1).map(geometry)).toEqual(figure.slice(1).map(geometry));
    expect(blocks.at(-1)!.text).toBe(
      "Table 6 demonstrates that the method keeps 20.4 points and 15.5 points of accuracy at 4 and 8 bits, about as much as the full model keeps.",
    );
  });

  it("keeps table cells as kind cell inside an appendix with appendix: true", () => {
    const p = sheet(
      [
        [740, [["bf", "1 Introduction", 72, 12]]],
        ...prose(716),
        [670, [["bf", "Appendix", 72, 12]]],
        [648, [["rm", "Table 1: Appendix ablations.", 72, 9]]],
        [626, [["rm", "Method", 150], ["rm", "Score", 300]]],
        [612, [["rm", "Baseline", 150], ["rm", "77.1", 304]]],
        [600, [["rm", "Ours", 150], ["rm", "88.6", 304]]],
      ],
      [[634, 148, 340], [620, 148, 340], [594, 148, 340]],
    );
    const blocks = analyze([p]).blocks;
    const cells = blocks.filter((b) => b.kind === "cell");
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((b) => b.appendix === true)).toBe(true);
  });
});

describe("appendix detection", () => {
  const bodyLine = (s: string): Part[] => [["rm", s]];

  it("marks blocks after References starting at the next heading, keeping reference blocks out", () => {
    const layout = analyze([
      page(
        [["bf", "1 Introduction", 12]],
        bodyLine("This paper introduces a fast method for long context inference in practice."),
        [],
        [["bf", "References", 12]],
        bodyLine("[1] Alice Smith. Efficient inference for language models. NeurIPS, 2024."),
        [],
        // Stray italic continuation line inside References must not end References.
        [["it", "In Proceedings of the 30th International Conference on"]],
        [],
        bodyLine("[2] Bob Lee. Sparse attention at scale. ICML, 2025."),
        [],
        [["bf", "Appendix", 12]],
        bodyLine("Here we provide complete proofs of the theorems stated in the main paper."),
        [],
        bodyLine("Figure 1: Additional ablation results across sequence lengths."),
      ),
    ]);
    expect(layout.version).toBe(LAYOUT_VERSION);
    expect(LAYOUT_VERSION).toBe(16);
    const byText = (part: string) => layout.blocks.find((b) => b.text.includes(part))!;
    expect(byText("1 Introduction").appendix).toBeUndefined();
    expect(byText("This paper").appendix).toBeUndefined();
    expect(byText("References").kind).toBe("heading");
    expect(byText("References").appendix).toBeUndefined();
    expect(byText("[1]").kind).toBe("reference");
    expect(byText("[1]").appendix).toBeUndefined();
    expect(byText("In Proceedings").kind).toBe("reference");
    expect(byText("In Proceedings").appendix).toBeUndefined();
    expect(byText("[2]").kind).toBe("reference");
    expect(byText("[2]").appendix).toBeUndefined();
    expect(byText("Appendix").kind).toBe("heading");
    expect(byText("Appendix").appendix).toBe(true);
    expect(byText("Here we provide").kind).toBe("text");
    expect(byText("Here we provide").appendix).toBe(true);
    expect(byText("Figure 1:").kind).toBe("caption");
    expect(byText("Figure 1:").appendix).toBe(true);
  });

  it("marks any heading after References as appendix even without the word Appendix", () => {
    const layout = analyze([
      page(
        [["bf", "1 Introduction", 12]],
        bodyLine("Attention mechanisms allow modeling of dependencies without regard to distance."),
        [],
        [["bf", "References", 12]],
        bodyLine("[1] Vaswani et al. Attention is all you need. NeurIPS, 2017."),
        [],
        [["bf", "Attention Visualizations", 14]],
        bodyLine("Figure 3: An example of the attention mechanism following long-distance links."),
      ),
    ]);
    const vis = layout.blocks.find((b) => b.text === "Attention Visualizations")!;
    const fig = layout.blocks.find((b) => b.text.startsWith("Figure 3:"))!;
    expect(vis.kind).toBe("heading");
    expect(vis.appendix).toBe(true);
    expect(fig.kind).toBe("caption");
    expect(fig.appendix).toBe(true);
  });

  it("detects explicit and numbered appendix headings before References, leaving References as reference", () => {
    for (const heading of [
      "Appendix",
      "Appendices",
      "Appendix A: Proofs",
      "10 APPENDIX",
      "A. Proofs",
      "Supplementary Material",
      "Supplemental",
      "附录",
      "附录 A：实验细节",
    ]) {
      const layout = analyze([
        page(
          [["bf", "1 Introduction", 12]],
          bodyLine("We present our main theorem and empirical findings in the body of the paper."),
          [],
          [["bf", heading, 12]],
          bodyLine("Detailed derivation of the bound used in Section 2 of the paper."),
          [],
          [["bf", "References", 12]],
          bodyLine("[1] Carol Chen. Optimization bounds for neural networks. ICLR, 2025."),
        ),
      ]);
      const intro = layout.blocks.find((b) => b.text === "1 Introduction")!;
      const appHead = layout.blocks.find((b) => b.text === heading.normalize("NFKC"))!;
      const appBody = layout.blocks.find((b) => b.text.startsWith("Detailed derivation"))!;
      const refHead = layout.blocks.find((b) => b.text === "References")!;
      const refEntry = layout.blocks.find((b) => b.text.startsWith("[1]"))!;
      expect(intro.appendix, heading).toBeUndefined();
      expect(appHead.appendix, heading).toBe(true);
      expect(appBody.appendix, heading).toBe(true);
      expect(refHead.appendix, heading).toBeUndefined();
      expect(refEntry.kind, heading).toBe("reference");
      expect(refEntry.appendix, heading).toBeUndefined();
    }
  });

  it("detects space-separated lettered appendix before References without misfiring on TOC or Roman numerals", () => {
    const layout = analyze([
      page(
        [["bf", "A Survey of Attention Methods", 16]],
        [],
        [["bf", "Contents", 12]],
        [["bf", "1 Introduction", 10]],
        [["bf", "A Details of Filtering", 10]],
        [["bf", "B Details of Training", 10]],
      ),
      page(
        [["bf", "1 Introduction", 12]],
        bodyLine("In this work we study large language models across diverse benchmarks."),
        [],
        [["bf", "A Details of Filtering", 12]],
        bodyLine("We remove near-duplicate documents from the training corpus before tokenizing."),
        [],
        [["bf", "B Details of Training", 12]],
        bodyLine("All models are trained with cosine learning rate decay and weight decay."),
        [],
        [["bf", "References", 12]],
        bodyLine("[1] Tom Brown et al. Language models are few-shot learners. NeurIPS, 2020."),
      ),
    ]);
    const p1 = layout.blocks.filter((b) => b.page === 1);
    expect(p1.every((b) => !b.appendix)).toBe(true);
    const p2 = layout.blocks.filter((b) => b.page === 2);
    const byText = (prefix: string) => p2.find((b) => b.text.startsWith(prefix))!;
    expect(byText("1 Introduction").appendix).toBeUndefined();
    expect(byText("In this work").appendix).toBeUndefined();
    expect(byText("A Details of Filtering").appendix).toBe(true);
    expect(byText("We remove").appendix).toBe(true);
    expect(byText("B Details of Training").appendix).toBe(true);
    expect(byText("All models").appendix).toBe(true);
    expect(byText("References").appendix).toBeUndefined();
    expect(byText("[1]").kind).toBe("reference");
    expect(byText("[1]").appendix).toBeUndefined();

    // IEEE-style Roman numeral body sections must not trigger appendix.
    const ieee = analyze([
      page(
        [["bf", "I. Introduction", 12]],
        bodyLine("We investigate distributed optimization over unreliable networks in detail."),
        [],
        [["bf", "II. Related Work", 12]],
        bodyLine("Prior work considers synchronous gradient updates with bounded delay."),
      ),
    ]);
    expect(ieee.blocks.every((b) => !b.appendix)).toBe(true);
  });

  it("handles a References section inside an appendix and resumes appendix afterwards", () => {
    const layout = analyze([
      page(
        [["bf", "1 Introduction", 12]],
        bodyLine("Main paper body paragraph describing the core contribution cleanly."),
        [],
        [["bf", "Appendix A", 12]],
        bodyLine("First appendix paragraph proving the auxiliary lemma in detail."),
        [],
        [["bf", "References", 12]],
        bodyLine("[A1] Appendix-only citation for supplementary theorem verification."),
        [],
        [["bf", "Appendix B", 12]],
        bodyLine("Second appendix paragraph with extended experimental tables and notes."),
      ),
    ]);
    const byText = (part: string) => layout.blocks.find((b) => b.text.includes(part))!;
    expect(byText("First appendix").appendix).toBe(true);
    expect(byText("[A1]").kind).toBe("reference");
    expect(byText("[A1]").appendix).toBeUndefined();
    expect(byText("Appendix B").appendix).toBe(true);
    expect(byText("Second appendix").appendix).toBe(true);
  });
});
