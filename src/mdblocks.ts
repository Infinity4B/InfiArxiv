// Splitting an answer's Markdown, as it streams in, into the blocks that
// are done and the one still being written. Each done block renders on its
// own as it does in the whole text, so it is rendered once; only the block
// being written is rendered again as text arrives.

/** Blocks is a Markdown text split at block boundaries: done.join("") +
 * tail is the text. */
export interface Blocks {
  /** done are the blocks no text after them changes. */
  done: string[];
  /** tail is the rest: the block being written, or "". */
  tail: string;
}

const blank = /^[ \t]*$/;
/** A list item's marker, as marked finds one. */
const listMarker = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
/** A link reference definition: links anywhere in the text may use it. */
const definition = /^ {0,3}\[[^\]\n]+\]:/m;
const fenceStart = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const mathDelim = /^\${1,2}$/;
const commentStart = /^ {0,3}<!--/;
const rawStart = /^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i;

/**
 * splitBlocks splits src, Markdown being written, before each top-level
 * block that starts a line of its own after a blank line, and that nothing
 * written after it can join to the blocks before: not inside a fenced code
 * block, a $$ math block or an HTML block that can hold blank lines, and
 * not an item continuing a list. Where it cannot tell, it does not split:
 * the blocks are then rendered together, as the whole text is.
 */
export function splitBlocks(src: string): Blocks {
  // A definition may be used by links in any block: render all together.
  if (definition.test(src)) return { done: [], tail: src };
  const done: string[] = [];
  let start = 0; // where the block being gathered starts
  let pos = 0; // where the line being read starts
  let prevBlank = false;
  let content = false; // the block being gathered has text
  let list = false; // it holds a list item
  // What is open, which ends only at its closing line.
  let fence: { indent: number; mark: string } | null = null;
  let math: string | null = null;
  let raw: RegExp | null = null;
  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    const end = nl === -1 ? src.length : nl;
    const line = src.slice(pos, end);
    if (fence) {
      const m = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]!.length <= fence.indent + 3 && m[2]!.startsWith(fence.mark)) fence = null;
    } else if (math) {
      if (line === math) math = null;
    } else if (raw) {
      if (raw.test(line)) raw = null;
    } else if (blank.test(line)) {
      prevBlank = true;
    } else {
      if (prevBlank && content && !/^[ \t]/.test(line) && !(list && listMarker.test(line))) {
        done.push(src.slice(start, pos));
        start = pos;
        list = false;
      }
      prevBlank = false;
      content = true;
      if (listMarker.test(line)) list = true;
      const f = fenceStart.exec(line);
      // A backtick fence's info string holds no backtick.
      if (f && !(f[2]![0] === "`" && f[3]!.includes("`"))) fence = { indent: f[1]!.length, mark: f[2]! };
      else if (mathDelim.test(line)) math = line;
      else if (commentStart.test(line) && !line.slice(line.indexOf("<!--") + 4).includes("-->")) raw = /-->/;
      else {
        const r = rawStart.exec(line);
        if (r && !new RegExp(`</${r[1]}>`, "i").test(line)) raw = new RegExp(`</${r[1]}>`, "i");
      }
    }
    pos = end + 1;
  }
  return { done, tail: src.slice(start) };
}

/** kept is how many of the blocks before, rendered, are blocks of next
 * too, in the same places: those need not be rendered again. */
export function kept(before: readonly string[], next: readonly string[]): number {
  let i = 0;
  while (i < before.length && i < next.length && before[i] === next[i]) i++;
  return i;
}

/** wait is how long to wait at now before rendering again, rendering at
 * most once every interval and last having rendered at last. */
export function wait(now: number, last: number, interval: number): number {
  return Math.max(0, Math.min(interval, last + interval - now));
}
