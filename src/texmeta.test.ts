import { describe, expect, it } from "vitest";
import { plainMath, texHTML, texPlain, texSegments, titleMatches } from "./texmeta";

const H2O = "H$_2$O: Heavy-Hitter Oracle for Efficient Generative Inference of Large Language Models";

describe("texSegments", () => {
  it("finds inline math", () => {
    expect(texSegments("H$_2$O")).toEqual([{ text: "H" }, { math: "_2" }, { text: "O" }]);
    expect(texSegments("$O(n^2)$ time")).toEqual([{ math: "O(n^2)" }, { text: " time" }]);
    expect(texSegments("a $$x^2$$ b")).toEqual([{ text: "a " }, { math: "x^2" }, { text: " b" }]);
  });

  it("leaves an unpaired $ as text", () => {
    expect(texSegments("costs $5")).toEqual([{ text: "costs $5" }]);
    expect(texSegments("trailing $")).toEqual([{ text: "trailing $" }]);
    expect(texSegments("$x")).toEqual([{ text: "$x" }]);
  });

  it("leaves dollar amounts as text", () => {
    expect(texSegments("from $5 to $10")).toEqual([{ text: "from $5 to $10" }]);
    expect(texSegments("$5-$10 per hour")).toEqual([{ text: "$5-$10 per hour" }]);
    expect(texSegments("$5 and $x$")).toEqual([{ text: "$5 and " }, { math: "x" }]);
  });

  it("reads \\$ as a dollar sign", () => {
    expect(texSegments("\\$5")).toEqual([{ text: "$5" }]);
    expect(texSegments("\\$5 and \\$10")).toEqual([{ text: "$5 and $10" }]);
    expect(texSegments("$a\\$b$")).toEqual([{ math: "a\\$b" }]);
  });

  it("does not run math across lines", () => {
    expect(texSegments("$a\nb$")).toEqual([{ text: "$a\nb$" }]);
  });
});

describe("texPlain", () => {
  it("writes math in Unicode", () => {
    expect(texPlain(H2O)).toBe("H₂O: Heavy-Hitter Oracle for Efficient Generative Inference of Large Language Models");
    expect(texPlain("$\\alpha$-entmax")).toBe("α-entmax");
    expect(texPlain("$O(n^2)$ Attention")).toBe("O(n²) Attention");
    expect(texPlain("$O(n \\log n)$")).toBe("O(n log n)");
  });

  it("keeps text without math as is", () => {
    expect(texPlain("Attention Is All You Need")).toBe("Attention Is All You Need");
    expect(texPlain("costs $5")).toBe("costs $5");
    expect(texPlain("\\$5")).toBe("$5");
    expect(texPlain("from $5 to $10")).toBe("from $5 to $10");
  });

  it("has no $ or TeX left for file names", () => {
    for (const s of [H2O, "$\\mathcal{O}(1)$", "$\\ell_\\infty$", "$k$-NN", "$\\sqrt{n}$-Regret"]) {
      expect(texPlain(s)).not.toMatch(/[$\\{}]/);
    }
  });

  it("strips text-mode formatting commands", () => {
    expect(texPlain("captures \\emph{shape} and \\textit{target model}")).toBe("captures shape and target model");
    expect(texPlain("\\textbf{bold} and \\texttt{code_id}")).toBe("bold and code_id");
    expect(texPlain("\\textbf{\\emph{nested} H$_2$O}")).toBe("nested H₂O");
    expect(texPlain("unclosed \\emph{foo stays")).toBe("unclosed \\emph{foo stays");
  });
});

describe("plainMath", () => {
  it("handles scripts", () => {
    expect(plainMath("x_{ij}^{2}")).toBe("xᵢⱼ²");
    expect(plainMath("W^T")).toBe("Wᵀ");
    expect(plainMath("x_{\\text{max}}")).toBe("xₘₐₓ");
    // No Unicode subscript q: falls back to _q.
    expect(plainMath("x_q")).toBe("x_q");
    expect(plainMath("x^{ab\\gamma Q}")).toBe("x^(abγQ)");
  });

  it("maps each script character to its own form", () => {
    const sup = "0123456789+-=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW";
    const sub = "0123456789+-=()aehijklmnoprstuvx";
    const s = plainMath(`x^{${sup}}`);
    const b = plainMath(`x_{${sub}}`);
    expect(s).not.toContain("^");
    expect(b).not.toContain("_");
    expect(s.normalize("NFKC").replace("−", "-")).toBe("x" + sup);
    expect(b.normalize("NFKC").replace("−", "-")).toBe("x" + sub);
  });

  it("handles commands", () => {
    expect(plainMath("\\mathcal{O}(1)")).toBe("O(1)");
    expect(plainMath("\\mathbb{R}^d")).toBe("ℝᵈ");
    expect(plainMath("\\ell_\\infty")).toBe("ℓ_∞");
    expect(plainMath("\\frac{1}{2}")).toBe("1/2");
    expect(plainMath("\\frac{a+b}{c}")).toBe("(a+b)/c");
    expect(plainMath("\\sqrt{n}")).toBe("√n");
    expect(plainMath("\\left( x \\right)")).toBe("( x )");
    expect(plainMath("1\\times 2")).toBe("1×2");
    expect(plainMath("a \\times b")).toBe("a × b");
    expect(plainMath("\\log n")).toBe("log n");
    expect(plainMath("\\alpha \\beta")).toBe("αβ");
    expect(plainMath("a\\ b")).toBe("a b");
    expect(plainMath("\\unknown{x}")).toBe("x");
  });

  it("survives broken input", () => {
    expect(plainMath("x^{2")).toBe("x²");
    expect(plainMath("a}b")).toBe("ab");
    expect(plainMath("\\")).toBe("");
  });
});

describe("texHTML", () => {
  it("renders math with KaTeX", () => {
    const html = texHTML(H2O);
    expect(html).toContain('class="katex"');
    expect(html).not.toContain("$");
    expect(html).toContain("O:</span> Heavy-Hitter Oracle");
    // The word around the math does not break.
    expect(html).toMatch(/^<span class="tex-nobr">H<span class="katex">.*<\/span>O:<\/span> Heavy/);
  });

  it("escapes text", () => {
    expect(texHTML("a < b & c")).toBe("a &lt; b &amp; c");
    expect(texHTML("<img src=x onerror=alert(1)> $x$")).toMatch(/^&lt;img src=x onerror=alert\(1\)&gt; <span class="tex-nobr"><span class="katex">/);
    expect(texHTML("\\$5 <b>")).toBe("$5 &lt;b&gt;");
  });

  it("keeps an unpaired $ and dollar amounts as text", () => {
    expect(texHTML("costs $5")).toBe("costs $5");
    expect(texHTML("from $5 to $10")).toBe("from $5 to $10");
  });

  it("does not trust the formula", () => {
    const html = texHTML("$\\href{javascript:alert(1)}{x}$");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<a");
  });

  it("falls back to plain text when KaTeX cannot parse", () => {
    const html = texHTML("$\\frac{1}{$ ok");
    expect(html).not.toContain("katex-error");
    expect(texHTML("$x^{2$")).toBe('<span class="tex-nobr">x²</span>');
  });

  it("renders text-mode formatting commands as semantic HTML", () => {
    expect(texHTML("captures \\emph{shape} of \\textit{target model}")).toBe("captures <em>shape</em> of <em>target model</em>");
    expect(texHTML("\\textbf{v1-v4} in \\texttt{code_id}")).toBe("<strong>v1-v4</strong> in <code>code_id</code>");
    expect(texHTML("\\textbf{\\emph{nested}}")).toBe("<strong><em>nested</em></strong>");
    expect(texHTML("\\emph{<script>alert(1)</script>}")).toBe("<em>&lt;script&gt;alert(1)&lt;/script&gt;</em>");
    const withMath = texHTML("\\textbf{H$_2$O}");
    expect(withMath).toMatch(/^<strong><span class="tex-nobr">H<span class="katex">.*<\/span>O<\/span><\/strong>$/);
    expect(texHTML("unclosed \\emph{foo")).toBe("unclosed \\emph{foo");
  });
});

describe("titleMatches", () => {
  it("matches what the user types", () => {
    expect(titleMatches(H2O, "h2o")).toBe(true);
    expect(titleMatches(H2O, "H₂O")).toBe(true);
    expect(titleMatches(H2O, "h$_2$o")).toBe(true);
    expect(titleMatches(H2O, "oracle")).toBe(true);
    expect(titleMatches("$\\alpha$-entmax", "α-ENTMAX")).toBe(true);
    expect(titleMatches(H2O, "h3o")).toBe(false);
  });
});

it("does not expose Object prototype names from math commands", () => {
  expect(texPlain("$\\toString$ $\\constructor$ $\\valueOf$")).not.toContain("native code");
});
