// Renders model answers: Markdown with LaTeX math, sanitized.
import DOMPurify from "dompurify";
import "katex/dist/katex.min.css";
import { Marked } from "marked";
import markedKatex from "marked-katex-extension";

const md = new Marked({ gfm: true, breaks: false });
md.use(markedKatex({ throwOnError: false, nonStandard: true, output: "html" }));

// Models often write \( … \) and \[ … \]; turn them into $ … $ forms the
// extension knows, outside code.
export function normalizeMath(src: string): string {
  const parts = src.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`),
    )
    .join("");
}

/** parseNormalized is the HTML of src, Markdown whose math is already
 * normalized, before it is sanitized. */
export function parseNormalized(src: string): string {
  return md.parse(src, { async: false }) as string;
}

/** renderNormalized renders src, Markdown whose math is already
 * normalized: a whole text, or one of its blocks (see splitBlocks). */
export function renderNormalized(src: string): string {
  return DOMPurify.sanitize(parseNormalized(src), { ADD_ATTR: ["target"] });
}

/** Rendered answers by their text, the most recently used last: rendering
 * a conversation again parses none of its answers. */
const rendered = new Map<string, string>();
const kept = 200;

export function renderMarkdown(src: string): string {
  const hit = rendered.get(src);
  if (hit !== undefined) {
    rendered.delete(src);
    rendered.set(src, hit);
    return hit;
  }
  const html = renderNormalized(normalizeMath(src));
  rendered.set(src, html);
  if (rendered.size > kept) rendered.delete(rendered.keys().next().value!);
  return html;
}
