// Bold, italic and underlined spans in a translation, marked <b>…</b>,
// <i>…</i> and <u>…</u>, its code <code>…</code> and its coloured spans
// <c=#rrggbb>…</c> (see internal/engine/inline.go). The tags are the only
// markup in it: everything else is text.

export interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  /** Code, set in a monospaced font: a $ in it is no math. */
  code: boolean;
  /** The colour it is drawn in, "#rrggbb", if not the ink's. */
  color?: string;
}

/** Inline math, as the translation view renders it. */
const MATH = /\$[^$\n]{1,400}?\$/g;
const TAG = /<(\/?)(b|i|u|code|c)(?:=(#[0-9a-fA-F]{6}))?>/g;

type Style = "b" | "i" | "u" | "code" | "c";
type Tag = { style: Style; close: boolean; color?: string; ok?: boolean };
type Token = { text: string } | Tag;

/** inlineRuns splits a translation into runs of text, each bold or not, in
 * italics or not, underlined or not, code or not and in a colour or not,
 * with the tags taken out. Each style pairs its own tags, so they may nest
 * one in another; only whole spans count, not one inside another of its
 * style. Any other tag, a colour's without a colour, and one inside $…$, is
 * dropped, so that it never shows. A run never splits $…$ math, which is
 * found outside code. */
export function inlineRuns(text: string): InlineRun[] {
  if (!text.includes("<")) return text ? [{ text, bold: false, italic: false, underline: false, code: false }] : [];
  const tags = [...text.matchAll(TAG)];
  // Code goes from an opening tag to the next closing one; math is outside.
  const codes: [number, number][] = [];
  let open = -1;
  for (const m of tags) {
    if (m[2] !== "code") continue;
    if (!m[1] && open < 0) open = m.index;
    else if (m[1] && open >= 0) (codes.push([open, m.index + m[0].length]), (open = -1));
  }
  const maths = [...text.matchAll(MATH)]
    .map((m) => [m.index, m.index + m[0].length] as const)
    .filter(([a, b]) => !codes.some(([c, d]) => a < d && b > c));
  const inMath = (i: number) => maths.some(([a, b]) => i > a && i < b);
  const tokens: Token[] = [];
  let last = 0;
  // The tags inside math are left in its text, and taken out of it there.
  const words = (s: string) => tokens.push({ text: s.replace(TAG, "") });
  for (const m of tags) {
    if (inMath(m.index)) continue;
    words(text.slice(last, m.index));
    last = m.index + m[0].length;
    const style = m[2] as Style;
    const close = m[1] === "/";
    const color = m[3]?.toLowerCase();
    if ((style === "c" && !close && !color) || (color && (style !== "c" || close))) continue;
    tokens.push({ style, close, ...(color ? { color } : {}) });
  }
  words(text.slice(last));
  // Pair the tags, each style on its own.
  const opened: Partial<Record<Style, Tag>> = {};
  for (const t of tokens) {
    if ("text" in t) continue;
    const o = opened[t.style];
    if (!t.close && !o) opened[t.style] = t;
    else if (t.close && o) {
      o.ok = t.ok = true;
      t.color = o.color;
      delete opened[t.style];
    }
  }
  const out: InlineRun[] = [];
  const on = { b: false, i: false, u: false, code: false, c: "" };
  for (const t of tokens) {
    if (!("text" in t)) {
      if (!t.ok) continue;
      if (t.style === "c") on.c = t.close ? "" : t.color!;
      else on[t.style] = !t.close;
      continue;
    }
    if (!t.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.bold === on.b && prev.italic === on.i && prev.underline === on.u && prev.code === on.code && (prev.color ?? "") === on.c) prev.text += t.text;
    else out.push({ text: t.text, bold: on.b, italic: on.i, underline: on.u, code: on.code, ...(on.c ? { color: on.c } : {}) });
  }
  return out;
}
