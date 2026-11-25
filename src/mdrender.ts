// The libraries that render model answers: Markdown with LaTeX math, and
// the sanitizer. They load apart from the window's first code; markdown.ts
// is how the app uses them.
import DOMPurify from "dompurify";
import "katex/dist/katex.min.css";
import { Marked } from "marked";
import markedKatex from "marked-katex-extension";

const md = new Marked({ gfm: true, breaks: false });
md.use(markedKatex({ throwOnError: false, nonStandard: true, output: "html" }));

/** parse is the HTML of src, Markdown whose math is normalized, unsanitized. */
export function parse(src: string): string {
  return md.parse(src, { async: false }) as string;
}

/** Allow DOMPurify's default safe schemes plus InfiArxiv's own paper:// (note images) and infiarxiv:// (backlinks). */
export const ALLOWED_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|paper|infiarxiv):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

/** sanitize makes html safe to show. */
export function sanitize(html: string): string {
  return DOMPurify.sanitize(html, { ADD_ATTR: ["target"], ALLOWED_URI_REGEXP });
}
