// Bold and italic spans in a translation, marked <b>…</b> and <i>…</i> (see
// internal/engine/inline.go). The tags are the only markup in it:
// everything else is text.

export interface InlineRun {
  text: string;
  bold: boolean;
  italic: boolean;
}

/** Inline math, as the translation view renders it. */
const MATH = /\$[^$\n]{1,400}?\$/g;
const TAG = /<(\/?)([bi])>/g;

type Style = "b" | "i";
type Tag = { style: Style; close: boolean; ok?: boolean };
type Token = { text: string } | Tag;

/** inlineRuns splits a translation into runs of text, each bold or not and
 * in italics or not, with the tags taken out. Each style pairs its own
 * tags, so the two may nest one in the other; only whole spans count, not
 * one inside another of its style. Any other tag, and one inside $…$, is
 * dropped, so that it never shows. A run never splits $…$ math. */
export function inlineRuns(text: string): InlineRun[] {
  if (!text.includes("<")) return text ? [{ text, bold: false, italic: false }] : [];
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
  const on = { b: false, i: false };
  for (const t of tokens) {
    if (!("text" in t)) {
      if (t.ok) on[t.style] = !t.close;
      continue;
    }
    if (!t.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.bold === on.b && prev.italic === on.i) prev.text += t.text;
    else out.push({ text: t.text, bold: on.b, italic: on.i });
  }
  return out;
}
