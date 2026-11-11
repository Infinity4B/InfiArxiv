import { describe, expect, it } from "vitest";
import { analyze, boldFont, italicFont, mathFont, writeTags, type PageText, type TextItem } from "./layout";

const fonts: PageText["fonts"] = {
  rm: { name: "ABCDEF+NimbusRomNo9L-Regu" },
  it: { name: "ABCDEF+NimbusRomNo9L-ReguItal" },
  bf: { name: "ABCDEF+NimbusRomNo9L-Medi" },
  ss: { name: "ABCDEF+CMSS10" },
  ss8: { name: "ABCDEF+CMSS8" },
  mi: { name: "ABCDEF+CMMI10" },
  r7: { name: "ABCDEF+CMR7" },
  tt: { name: "ABCDEF+SFTT1000" },
};

/** A part of a line: its font, its text, and its size and rise if not
 * 10 and 0. */
type Part = [font: string, str: string, size?: number, rise?: number];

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
    for (const [font, str, size = 10, rise = 0] of parts) {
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
