// Renders model answers: Markdown with LaTeX math, sanitized. The renderer
// (mdrender.ts: marked, its KaTeX extension and DOMPurify) is not part of
// the window's first code: it loads as soon as this module runs, and an
// answer is shown only once the user opens a thread or asks, well after.
// Until it is loaded, an answer shows as plain text, and is not cached.
import { rewriteNoteImages } from "./noteslogic";

type Renderer = typeof import("./mdrender");

let renderer: Renderer | null = null;

/** markdownReady settles once answers render as Markdown. */
export const markdownReady: Promise<void> = load();
markdownReady.catch((err) => console.error("Markdown renderer failed to load:", err));

async function load(tries = 3): Promise<void> {
  try {
    renderer = await import("./mdrender");
  } catch (err) {
    if (tries <= 1) throw err;
    await new Promise((r) => setTimeout(r, 500));
    return load(tries - 1);
  }
}

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** plainHTML shows src as text: paragraphs at blank lines, its lines kept. */
export function plainHTML(src: string): string {
  return src
    .split(/\n[ \t]*\n/)
    .filter((p) => p.trim())
    .map((p) => `<p>${p.trim().replace(/[&<>"']/g, (c) => escapes[c]!).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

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
  return renderer ? renderer.parse(src) : plainHTML(src);
}

/** renderNormalized renders src, Markdown whose math is already
 * normalized: a whole text, or one of its blocks (see splitBlocks). */
export function renderNormalized(src: string): string {
  return renderer ? renderer.sanitize(renderer.parse(src)) : plainHTML(src);
}

/** Rendered answers by their text, the most recently used last: rendering
 * a conversation again parses none of its answers. */
const rendered = new Map<string, string>();
const kept = 200;

export function renderMarkdown(src: string): string {
  if (!renderer) return plainHTML(src);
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

/** renderNotesMarkdown renders paper Markdown notes with relative note images
 * resolved through resolveImage and KaTeX math normalized. */
export function renderNotesMarkdown(src: string, resolveImage: (filename: string) => string): string {
  if (!renderer) return plainHTML(src);
  return renderNormalized(normalizeMath(rewriteNoteImages(src, resolveImage)));
}
