// Line breaks and justification the reader (overlay.ts) and the export
// (pdfexport.ts) share: where URLs and e-mails may break, which markers
// hold on to the text after them, and which lines are too short to justify.

/** A piece of text from splitBreakable. */
export interface BreakChunk {
  text: string;
  /** A line may break before it: it follows a /, . or @ in a URL or an
   * e-mail, where nothing else would let a line break. */
  allowBreak?: boolean;
}

const cjk = "⺀-鿿豈-﫿　-〿＀-￯";
/** URLs (with a scheme, www. or a domain and a path) and e-mails, with a
 * list of names in braces: {hwl,xiruili}@umd.edu. */
const breakable = new RegExp(
  `(?:https?://|ftp://|www\\.)[^\\s<>"'${cjk}]+` +
    `|[A-Za-z0-9][A-Za-z0-9.\\-]*\\.(?:com|org|edu|io|ai|gov|net|dev|app)/[^\\s<>"'${cjk}]+` +
    `|(?:\\{[A-Za-z0-9._%+\\-,]+\\}|[A-Za-z0-9._%+\\-]+\\}?)@[A-Za-z0-9.\\-]+\\.[A-Za-z]{2,}`,
  "gi",
);
/** Punctuation ending the sentence after a URL, not part of it. */
const trailing = /[.,;:!?)\]}]+$/;

/** After a hyphen in a word, before a letter or digit: Urbana-|Champaign,
 * Guava-|4B, where WebKit breaks a line too. */
const hyphen = /(?<=\p{L}-)(?=[\p{L}\p{N}])/u;

/**
 * splitBreakable cuts text where a line may break that has no space: after
 * a hyphen in a word, and in URLs and e-mails after each /, . and @, but
 * not in the :// after the scheme, nor right after it, nor before the
 * punctuation that ends them. The pieces after a cut allow a break before
 * them. Other text, 3.14 and e.g. included, stays one piece.
 */
export function splitBreakable(text: string): BreakChunk[] {
  const out: BreakChunk[] = [];
  const put = (t: string, after: boolean) =>
    t && t.split(hyphen).forEach((p, i) => out.push(after || i ? { text: p, allowBreak: true } : { text: p }));
  let last = 0;
  if (/[/@]|www\./i.test(text)) {
    for (const m of text.matchAll(breakable)) {
      const tail = trailing.exec(m[0])?.[0] ?? "";
      const parts = cut(m[0].slice(0, m[0].length - tail.length));
      if (!parts.length) continue;
      put(text.slice(last, m.index), false);
      parts[parts.length - 1] += tail;
      parts.forEach((p, i) => put(p, i > 0));
      last = m.index + m[0].length;
    }
  }
  put(text.slice(last), false);
  return out;
}

/** cut cuts one URL or e-mail after each /, . and @ with more after it. */
function cut(s: string): string[] {
  const out: string[] = [];
  const scheme = /^[a-z]+:\/\//i.exec(s)?.[0].length ?? 0;
  let start = 0;
  for (let i = scheme + 1; i < s.length; i++) {
    if (/[/.@]/.test(s[i - 1]!) && !/[/.,;:!?)\]}]/.test(s[i]!)) {
      out.push(s.slice(start, i));
      start = i;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out.filter(Boolean);
}

/** A formula that is a superscript alone: $^{1}$, $^3$, $^{*}$, $^{1,2}$. */
export const supFormula = /^\$\^\s*(?:\{[^}\n]+\}|[^\s{}$])\$$/;
/** Superscript digits, a list of them, or of them and marks: ¹, ¹,², ¹,∗. */
export const supDigits = /^[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?:[,，][⁰¹²³⁴⁵⁶⁷⁸⁹∗†‡§*]+)*$/;
/** The marks of footnotes and affiliations: ∗共同第一作者, *Co-first. */
export const footMark = /^[∗†‡§*]$/;

/** isLineList tells whether a block's text keeps its lines (layout.ts):
 * an affiliation list, a block of "Label: value" lines, a list. */
export function isLineList(text: string): boolean {
  return text.includes("\n");
}

/** asLaidOut is the translation of a block as it is set: a block whose
 * lines layout.ts kept keeps the translation's, and in any other the line
 * breaks a model left (older translations kept them) run on, with a space
 * but between two Chinese characters. */
export function asLaidOut(source: string, translation: string): string {
  if (isLineList(source) || !translation.includes("\n")) return translation;
  return translation.replace(/[ \t]*\n\s*/g, (_, at: number, s: string) => {
    const before = s[at - 1] ?? "";
    const after = s[at + _.length] ?? "";
    return cjkChar.test(before) && cjkChar.test(after) ? "" : " ";
  }).trim();
}
const cjkChar = new RegExp(`[${cjk}]`);

/** Justifying a line may take up at most this much room, in ems... */
export const MAX_STRETCH = 3;
/** ...and at most this much of the line's own width: a line of Chinese
 * has a gap between each two characters, about one an em, so this is as
 * far apart, in ems, as justifying may pull two of them. */
export const MAX_SPREAD = 0.12;

/** loose tells whether a line w wide, of text at size, is too short of max
 * to be justified: a long word, URL or formula went on to the next line,
 * and spreading what is left over the line would pull its characters
 * apart. Such a line is set flush left, in the reader and the export. */
export function loose(w: number, max: number, size: number): boolean {
  const extra = max - w;
  return extra > MAX_STRETCH * size || extra > MAX_SPREAD * w;
}

/** A box of text in the reader, in px (getClientRects). */
export interface LineRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** lineBoxes groups the boxes of a block's text into its lines, from the
 * top: boxes on one line are less than 0.65 of the font's size apart
 * vertically, a superscript's with its line's. */
export function lineBoxes(rects: Iterable<LineRect>, fontSize: number): LineRect[] {
  const lines: LineRect[] = [];
  for (const r of rects) {
    if (r.right - r.left <= 0.5 || r.bottom - r.top <= 0.5) continue;
    const mid = (r.top + r.bottom) / 2;
    const l = lines.find((l) => Math.abs((l.top + l.bottom) / 2 - mid) < 0.65 * fontSize);
    if (!l) lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    else Object.assign(l, { left: Math.min(l.left, r.left), right: Math.max(l.right, r.right), top: Math.min(l.top, r.top), bottom: Math.max(l.bottom, r.bottom) });
  }
  return lines.sort((a, b) => a.top - b.top);
}
