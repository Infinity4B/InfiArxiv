// Inline LaTeX in paper metadata. Titles and abstracts from arXiv often
// carry $…$ math, as in "H$_2$O: Heavy-Hitter Oracle…". texHTML renders it
// with KaTeX for the views; texPlain turns it into Unicode text (H₂O) for
// file names, tooltips and search. The stored metadata stays as it is.
import katex from "katex";
import "katex/dist/katex.min.css";

type TexSegment = { text: string } | { math: string };

/** texSegments splits metadata into text and $…$ (or $$…$$) math. A \$ is a
 * dollar sign. As in Pandoc, an opening $ must have a non-space after it and
 * the closing $ a non-space before it and no digit after it, and the math
 * ends at the first $ that can close it: so "$5 and $10", "$5-$10" or an
 * unpaired $ stay as text. */
export function texSegments(s: string): TexSegment[] {
  const out: TexSegment[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ text });
    text = "";
  };
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\" && s[i + 1] === "$") {
      text += "$";
      i += 2;
      continue;
    }
    if (s[i] !== "$") {
      text += s[i++];
      continue;
    }
    const delim = s[i + 1] === "$" ? 2 : 1;
    const end = closing(s, i + delim, delim);
    if (end < 0) {
      text += s[i++];
      continue;
    }
    flush();
    out.push({ math: s.slice(i + delim, end) });
    i = end + delim;
  }
  flush();
  return out;
}

/** closing returns where the math that starts at from ends, or -1. */
function closing(s: string, from: number, delim: number): number {
  if (from >= s.length || /\s/.test(s[from] ?? "")) return -1;
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "\n") return -1;
    if (c !== "$") continue;
    if (delim === 2 && s[j + 1] !== "$") return -1;
    const after = s[j + delim] ?? "";
    if (j === from || /\s/.test(s[j - 1] ?? "") || /[0-9]/.test(after)) return -1;
    return j;
  }
  return -1;
}

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHTML = (s: string) => s.replace(/[&<>"']/g, (c) => escapes[c] ?? c);

const textCmdTags: Record<string, string> = {
  emph: "em",
  textit: "em",
  textbf: "strong",
  texttt: "code",
};
const TEXT_CMD_RE = /\\(emph|textit|textbf|texttt)\{/;

/** matchTextCmd checks if s at index i starts a text-mode formatting command
 * (\emph{}, \textit{}, \textbf{}, \texttt{}) with a matching closing brace. */
function matchTextCmd(s: string, i: number): { tag: string; inner: string; end: number } | null {
  if (s[i] !== "\\") return null;
  const m = /^\\(emph|textit|textbf|texttt)\{/.exec(s.slice(i));
  if (!m) return null;
  const contentStart = i + m[0].length;
  let depth = 1;
  for (let j = contentStart; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "$") {
      const delim = s[j + 1] === "$" ? 2 : 1;
      const mathEnd = closing(s, j + delim, delim);
      if (mathEnd >= 0) {
        j = mathEnd + delim - 1;
        continue;
      }
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        return { tag: textCmdTags[m[1]!]!, inner: s.slice(contentStart, j), end: j + 1 };
      }
    }
  }
  return null;
}

/** texHTML renders metadata as HTML: text escaped, text-mode formatting
 * commands (\emph, \textit, \textbf, \texttt) as semantic HTML, and math by
 * KaTeX, inline even for $$…$$. KaTeX runs untrusted (no \href, \htmlClass
 * and the like) with small limits; a formula it cannot parse shows as
 * texPlain text. A word with math in it does not wrap, so H₂O never splits
 * at the 2. */
export function texHTML(s: string): string {
  if (!s.includes("$") && !TEXT_CMD_RE.test(s)) return escapeHTML(s);
  let html = "";
  let word = "";
  let math = false;
  const endWord = () => {
    html += math ? `<span class="tex-nobr">${word}</span>` : word;
    word = "";
    math = false;
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && s[i + 1] === "$") {
      word += "$";
      i += 2;
      continue;
    }
    const cmd = matchTextCmd(s, i);
    if (cmd) {
      const rendered = `<${cmd.tag}>${texHTML(cmd.inner)}</${cmd.tag}>`;
      if (/\s/.test(cmd.inner)) {
        endWord();
        html += rendered;
      } else {
        word += rendered;
      }
      i = cmd.end;
      continue;
    }
    if (s[i] === "$") {
      const delim = s[i + 1] === "$" ? 2 : 1;
      const end = closing(s, i + delim, delim);
      if (end >= 0) {
        word += renderMath(s.slice(i + delim, end));
        math = true;
        i = end + delim;
        continue;
      }
    }
    if (/\s/.test(s[i]!)) {
      endWord();
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      html += s.slice(i, j);
      i = j;
      continue;
    }
    word += escapeHTML(s[i]!);
    i++;
  }
  endWord();
  return html;
}

function renderMath(src: string): string {
  try {
    const html = katex.renderToString(src, {
      throwOnError: false,
      output: "html",
      strict: "ignore",
      trust: false,
      maxSize: 5,
      maxExpand: 100,
    });
    if (!html.includes("katex-error")) return html;
  } catch {
    // Shown as text below.
  }
  return escapeHTML(plainMath(src));
}

/** texNode is metadata for h(): its text, or a span with its math/formatting rendered. */
export function texNode(s: string): Node | string {
  if (!s.includes("$") && !TEXT_CMD_RE.test(s)) return s;
  const span = document.createElement("span");
  span.className = "tex-meta";
  span.innerHTML = texHTML(s);
  return span;
}

/** texPlain is metadata as plain text, its math in Unicode and text-mode
 * formatting commands stripped: "H$_2$O" is "H₂O", "$\alpha$-entmax"
 * "α-entmax", "$O(n^2)$" "O(n²)", and "\emph{shape}" "shape". */
export function texPlain(s: string): string {
  if (!s.includes("$") && !TEXT_CMD_RE.test(s)) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && s[i + 1] === "$") {
      out += "$";
      i += 2;
      continue;
    }
    const cmd = matchTextCmd(s, i);
    if (cmd) {
      out += texPlain(cmd.inner);
      i = cmd.end;
      continue;
    }
    if (s[i] === "$") {
      const delim = s[i + 1] === "$" ? 2 : 1;
      const end = closing(s, i + delim, delim);
      if (end >= 0) {
        out += plainMath(s.slice(i + delim, end));
        i = end + delim;
        continue;
      }
    }
    out += s[i++];
  }
  return out;
}

/** foldSearch folds text for matching: H₂O and ｈ２ｏ become h2o. */
function foldSearch(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

/** titleMatches reports whether a title contains a query typed in the
 * search box, either as stored ("h$_2$o") or as it reads ("H2O", "H₂O"). */
export function titleMatches(title: string, query: string): boolean {
  const q = query.toLowerCase();
  return title.toLowerCase().includes(q) || foldSearch(texPlain(title)).includes(foldSearch(query));
}

// ------------------------------------------------------------ TeX to Unicode

const greek: Record<string, string> = Object.assign(Object.create(null), {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", omicron: "ο",
  pi: "π", varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
  phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ",
  Phi: "Φ", Psi: "Ψ", Omega: "Ω",
});

const symbols: Record<string, string> = Object.assign(Object.create(null), {
  ...greek,
  times: "×", cdot: "·", cdotp: "·", cdots: "⋯", ldots: "…", dots: "…", div: "÷",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", sim: "∼", simeq: "≃",
  equiv: "≡", propto: "∝", ll: "≪", gg: "≫", infty: "∞", pm: "±", mp: "∓",
  to: "→", rightarrow: "→", leftarrow: "←", gets: "←", Rightarrow: "⇒", Leftarrow: "⇐",
  leftrightarrow: "↔", Leftrightarrow: "⇔", mapsto: "↦", uparrow: "↑", downarrow: "↓",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇", cup: "∪", cap: "∩",
  emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃", neg: "¬", lnot: "¬",
  land: "∧", wedge: "∧", lor: "∨", vee: "∨", oplus: "⊕", otimes: "⊗", circ: "∘", star: "⋆", ast: "∗",
  bullet: "•", partial: "∂", nabla: "∇", sum: "∑", prod: "∏", int: "∫", ell: "ℓ", hbar: "ℏ",
  top: "⊤", bot: "⊥", perp: "⊥", prime: "′", langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋",
  lceil: "⌈", rceil: "⌉", mid: "|", vert: "|", Vert: "‖", parallel: "∥", lbrace: "{", rbrace: "}",
  backslash: "\\", dagger: "†", ddagger: "‡", angle: "∠", triangle: "△", checkmark: "✓", S: "§",
  colon: ":", quad: " ", qquad: " ", "{": "{", "}": "}", "%": "%", "&": "&", "#": "#", _: "_",
  $: "$", "|": "‖", ",": " ", ";": " ", ":": " ", ">": " ", " ": " ", "!": "",
});

const operators = new Set(["log", "ln", "exp", "sin", "cos", "tan", "max", "min", "arg", "argmax", "argmin", "lim", "det", "sup", "inf", "Pr", "dim", "ker", "deg", "gcd"]);

/** Commands that only size or pair a delimiter, which follows as is. */
const sizing = /^(left|right|middle|[bB]igg?[lmr]?)$/;

/** Commands that set their argument in a font or as text. */
const fonts = new Set([
  "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathnormal", "mathcal", "mathscr", "mathfrak",
  "boldsymbol", "bm", "text", "textrm", "textbf", "textit", "textsf", "texttt", "textup", "textnormal",
  "textsc", "emph", "mbox", "hbox", "operatorname", "operatorname*", "mathop", "mathbin", "mathrel",
]);

const doubleStruck: Record<string, string> = { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ", E: "𝔼" };

const accents: Record<string, string> = Object.assign(Object.create(null), {
  hat: "̂", widehat: "̂", tilde: "̃", widetilde: "̃", bar: "̄",
  overline: "̅", vec: "⃗", dot: "̇", ddot: "̈",
});

/** pairs maps each character of from to the one at its place in to. */
function pairs(from: string, to: string): Record<string, string> {
  const a = [...from];
  const b = [...to];
  if (a.length !== b.length) throw new Error("texmeta: script tables differ in length");
  return Object.fromEntries(a.map((c, i) => [c, b[i]!]));
}

const sup = pairs(
  "0123456789+-−=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVWαβγδθφχ′*∗⊤",
  "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂᵅᵝᵞᵟᶿᵠᵡ′**ᵀ",
);

const sub = pairs("0123456789+-−=()aehijklmnoprstuvxβγρφχ", "₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓᵦᵧᵨᵩᵪ");

/** script writes a sub- or superscript in Unicode, or as _x and ^(xy) when
 * Unicode has no form for one of its characters. */
function script(s: string, map: Record<string, string>, mark: string): string {
  const chars = [...s.replace(/\s+/g, "")];
  if (chars.length && chars.every((c) => map[c])) return chars.map((c) => map[c]).join("");
  return mark + (chars.length > 1 ? `(${chars.join("")})` : chars.join(""));
}

/** plainMath writes a formula in Unicode as well as plain text can. */
export function plainMath(src: string): string {
  let i = 0;
  // Whether the last command had spaces after it, which TeX drops.
  let spaced = false;

  const command = (): string => {
    // At a backslash.
    const m = /^\\([A-Za-z]+\*?|.?)( *)/.exec(src.slice(i))!;
    i += m[0].length;
    spaced = !!m[2] && /^[A-Za-z]/.test(m[1] ?? "");
    if (!spaced) i -= m[2]?.length ?? 0;
    return m[1] ?? "";
  };

  const group = (): string => {
    // At a "{": up to its "}".
    i++;
    const s = seq(true);
    if (src[i] === "}") i++;
    return s;
  };

  /** arg reads one argument: a group, a command or a character. */
  const arg = (): string => {
    while (src[i] === " ") i++;
    if (i >= src.length) return "";
    if (src[i] === "{") return group();
    if (src[i] === "\\") return atom(command());
    return src[i++] ?? "";
  };

  const atom = (name: string): string => {
    const sym = symbols[name];
    if (sym !== undefined) return sym;
    if (operators.has(name)) return name;
    if (sizing.test(name)) {
      while (src[i] === " ") i++;
      if (src[i] === ".") i++;
      return "";
    }
    if (fonts.has(name)) return arg();
    if (name === "mathbb" || name === "mathds") {
      const a = arg();
      return [...a].map((c) => doubleStruck[c] ?? c).join("");
    }
    if (name in accents) {
      const a = arg();
      return [...a].length === 1 ? a + accents[name] : a;
    }
    if (name === "frac" || name === "dfrac" || name === "tfrac") {
      const wrap = (s: string) => (/^[\p{L}\p{N}.]*$/u.test(s) || [...s].length === 1 ? s : `(${s})`);
      const a = arg();
      return `${wrap(a)}/${wrap(arg())}`;
    }
    if (name === "sqrt") {
      let n = "";
      if (src[i] === "[") {
        const end = src.indexOf("]", i);
        if (end > 0) {
          n = script(src.slice(i + 1, end), sup, "^");
          i = end + 1;
        }
      }
      const a = arg();
      return `${n}√${[...a].length === 1 ? a : `(${a})`}`;
    }
    // Any other command: its argument if it has one, else its name.
    if (src[i] === "{") return group();
    return /^[A-Za-z]/.test(name) ? name : "";
  };

  const seq = (inGroup: boolean): string => {
    let out = "";
    while (i < src.length) {
      const c = src[i]!;
      if (c === "}") {
        if (inGroup) break;
        i++;
        continue;
      }
      if (c === "{") out += group();
      else if (c === "\\") {
        const before = out;
        const name = command();
        const gap = spaced;
        const v = atom(name);
        out += v;
        // TeX drops the space after \log or \times; text keeps one where it
        // reads better: "log n", and "a × b" if there is one before.
        if (gap && v && ((/^[A-Za-z]+$/.test(v) && /[\p{L}\p{N}]/u.test(src[i] ?? "")) || before.endsWith(" "))) out += " ";
      } else if (c === "^") {
        i++;
        out += script(arg(), sup, "^");
      } else if (c === "_") {
        i++;
        out += script(arg(), sub, "_");
      } else if (c === "~") {
        out += " ";
        i++;
      } else if (/\s/.test(c)) {
        if (!out.endsWith(" ")) out += " ";
        i++;
      } else {
        out += c;
        i++;
      }
    }
    return out;
  };

  return seq(false).replace(/\s+/g, " ").trim();
}
