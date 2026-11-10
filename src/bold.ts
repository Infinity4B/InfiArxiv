// Bold spans in a translation, marked <b>…</b> (see internal/engine/bold.go).
// The tags are the only markup in it: everything else is text.

export interface BoldRun {
  text: string;
  bold: boolean;
}

/** Inline math, as the translation view renders it. */
const MATH = /\$[^$\n]{1,400}?\$/g;
const TAG = /<(\/?)b>/g;

type Token = { text: string } | { close: boolean; ok?: boolean };

/** boldRuns splits a translation into runs of plain and bold text, with
 * the tags taken out. Only whole, unnested spans count; any other tag, and
 * one inside $…$, is dropped, so that it never shows. A run never splits
 * $…$ math. */
export function boldRuns(text: string): BoldRun[] {
  if (!text.includes("<")) return text ? [{ text, bold: false }] : [];
  const tokens: Token[] = [];
  const words = (s: string) => {
    let last = 0;
    for (const m of s.matchAll(TAG)) {
      tokens.push({ text: s.slice(last, m.index) });
      tokens.push({ close: m[1] === "/" });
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
  // Pair the tags.
  let open: { close: boolean; ok?: boolean } | null = null;
  for (const t of tokens) {
    if ("text" in t) continue;
    if (!t.close && !open) open = t;
    else if (t.close && open) {
      open.ok = t.ok = true;
      open = null;
    }
  }
  const out: BoldRun[] = [];
  let bold = false;
  for (const t of tokens) {
    if (!("text" in t)) {
      if (t.ok) bold = !t.close;
      continue;
    }
    if (!t.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.bold === bold) prev.text += t.text;
    else out.push({ text: t.text, bold });
  }
  return out;
}
