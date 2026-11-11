// Bold, italic and underlined spans in a translation, marked <b>…</b>,
// <i>…</i> and <u>…</u> (see internal/engine/inline.go). The tags are the
// only markup in it: everything else is text.

export interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

/** Inline math, as the translation view renders it. */
const MATH = /\$[^$\n]{1,400}?\$/g;
const TAG = /<(\/?)([biu])>/g;

type Style = "b" | "i" | "u";
type Tag = { style: Style; close: boolean; ok?: boolean };
type Token = { text: string } | Tag;

/** inlineRuns splits a translation into runs of text, each bold or not, in
 * italics or not and underlined or not, with the tags taken out. Each
 * style pairs its own tags, so they may nest one in another; only whole
 * spans count, not one inside another of its style. Any other tag, and one
 * inside $…$, is dropped, so that it never shows. A run never splits $…$
 * math. */
export function inlineRuns(text: string): InlineRun[] {
  if (!text.includes("<")) return text ? [{ text, bold: false, italic: false, underline: false }] : [];
  const tokens: Token[] = [];
  const words = (s: string) => {
    let last = 0;
    for (const m of s.matchAll(TAG)) {
      tokens.push({ text: s.slice(last, m.index) });
      tokens.push({ style: m[2] as Style, close: m[1] === "/" });
      last = m.index + m[0].length;
    }
    tokens.push({ text: s.slice(last) });
  };
  let last = 0;
  for (const m of text.matchAll(MATH)) {
    words(text.slice(last, m.index));
    tokens.push({ text: m[0].replace(TAG, "") });
    last = m.index + m[0].length;
  }
  words(text.slice(last));
  // Pair the tags, each style on its own.
  const open: Partial<Record<Style, Tag>> = {};
  for (const t of tokens) {
    if ("text" in t) continue;
    const o = open[t.style];
    if (!t.close && !o) open[t.style] = t;
    else if (t.close && o) {
      o.ok = t.ok = true;
      delete open[t.style];
    }
  }
  const out: InlineRun[] = [];
  const on = { b: false, i: false, u: false };
  for (const t of tokens) {
    if (!("text" in t)) {
      if (t.ok) on[t.style] = !t.close;
      continue;
    }
    if (!t.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.bold === on.b && prev.italic === on.i && prev.underline === on.u) prev.text += t.text;
    else out.push({ text: t.text, bold: on.b, italic: on.i, underline: on.u });
  }
  return out;
}
