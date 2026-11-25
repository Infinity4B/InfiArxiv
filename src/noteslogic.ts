// Pure, DOM-free logic for paper Markdown notes: editor text edits,
// image & screenshot insertion, infiarxiv:// backlink building/parsing,
// assistant Q&A formatting, preview image rewriting, auto-save timing,
// and conflict diffing.

export type SideTab = "assistant" | "notes";
export type NotesViewMode = "edit" | "preview" | "split" | "annotations";

export interface PaperLinkTarget {
  paperId: string;
  page?: number;
  annotationId?: string;
}

export interface TextEdit {
  value: string;
  start: number;
  end: number;
}

/** buildPaperLink formats an infiarxiv:// backlink to a paper, optional page,
 * and optional annotation ID (reserved for #181). */
export function buildPaperLink(paperId: string, page?: number, annotationId?: string): string {
  const base = `infiarxiv://paper/${encodeURIComponent(paperId)}`;
  const params: string[] = [];
  if (page !== undefined && Number.isInteger(page) && page > 0) {
    params.push(`page=${page}`);
  }
  if (annotationId && annotationId.trim()) {
    params.push(`annotation=${encodeURIComponent(annotationId.trim())}`);
  }
  return params.length > 0 ? `${base}?${params.join("&")}` : base;
}

/** parsePaperLink parses infiarxiv://paper/<id>?page=<N>&annotation=<annId>. */
export function parsePaperLink(href: string): PaperLinkTarget | null {
  const raw = href.trim();
  if (!/^infiarxiv:/i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol.toLowerCase() !== "infiarxiv:") return null;
  if (u.hostname.toLowerCase() !== "paper") return null;
  const seg = u.pathname.replace(/^\/+|\/+$/g, "");
  if (!seg) return null;
  let paperId: string;
  try {
    paperId = decodeURIComponent(seg);
  } catch {
    paperId = seg;
  }
  if (!paperId) return null;
  const out: PaperLinkTarget = { paperId };
  const pageRaw = u.searchParams.get("page");
  if (pageRaw && /^\d+$/.test(pageRaw)) {
    const n = Number(pageRaw);
    if (n > 0) out.page = n;
  }
  const ann = u.searchParams.get("annotation")?.trim();
  if (ann) out.annotationId = ann;
  return out;
}

/** toggleWrap wraps or unwraps the selection [start, end) with marker (e.g. "**" or "*"). */
export function toggleWrap(value: string, start: number, end: number, marker: string, placeholder: string): TextEdit {
  const mLen = marker.length;
  const selected = value.slice(start, end);
  // If already wrapped immediately outside selection, unwrap.
  if (
    start >= mLen &&
    value.slice(start - mLen, start) === marker &&
    value.slice(end, end + mLen) === marker
  ) {
    return {
      value: value.slice(0, start - mLen) + selected + value.slice(end + mLen),
      start: start - mLen,
      end: end - mLen,
    };
  }
  // If selection itself starts and ends with marker and has inner content, unwrap.
  if (selected.length > mLen * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(mLen, -mLen);
    return {
      value: value.slice(0, start) + inner + value.slice(end),
      start,
      end: start + inner.length,
    };
  }
  const inner = selected || placeholder;
  const wrapped = marker + inner + marker;
  return {
    value: value.slice(0, start) + wrapped + value.slice(end),
    start: start + mLen,
    end: start + mLen + inner.length,
  };
}

/** indentLines indents (Tab) or outdents (Shift+Tab) the lines touched by [start, end). */
export function indentLines(value: string, start: number, end: number, outdent: boolean, spaces = 2): TextEdit {
  const pad = " ".repeat(spaces);
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  // If selection ends right after a newline on a multi-line selection, don't include the trailing empty line.
  const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextNl = value.indexOf("\n", effectiveEnd);
  const lineEnd = nextNl < 0 ? value.length : nextNl;
  const block = value.slice(lineStart, lineEnd);
  const lines = block.split("\n");

  let firstDelta = 0;
  let totalDelta = 0;
  const nextLines = lines.map((line, i) => {
    if (!outdent) {
      if (i === 0) firstDelta = pad.length;
      totalDelta += pad.length;
      return pad + line;
    }
    if (line.startsWith("\t")) {
      if (i === 0) firstDelta = -1;
      totalDelta -= 1;
      return line.slice(1);
    }
    let remove = 0;
    while (remove < spaces && line[remove] === " ") remove++;
    if (i === 0) firstDelta = -remove;
    totalDelta -= remove;
    return line.slice(remove);
  });

  const nextBlock = nextLines.join("\n");
  const nextValue = value.slice(0, lineStart) + nextBlock + value.slice(lineEnd);
  const nextStart = Math.max(lineStart, start + firstDelta);
  const nextEnd = Math.max(nextStart, end + totalDelta);
  return { value: nextValue, start: nextStart, end: nextEnd };
}

/** insertImageRef inserts `![alt](filename)` at [start, end), adding clean spacing if needed. */
export function insertImageRef(value: string, start: number, end: number, filename: string, alt = ""): TextEdit {
  const md = `![${alt}](${filename})`;
  const before = value.slice(0, start);
  const after = value.slice(end);
  const prefix = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
  const suffix = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
  const chunk = prefix + md + suffix;
  const caret = start + prefix.length + md.length;
  return {
    value: before + chunk + after,
    start: caret,
    end: caret,
  };
}

/** insertFigureCapture inserts a captured paper region PNG with caption and page backlink:
 * ![](note-xxx.png)
 * 图：[第 N 页](infiarxiv://paper/<id>?page=N) */
export function insertFigureCapture(
  value: string,
  start: number,
  end: number,
  filename: string,
  paperId: string,
  page: number,
): TextEdit {
  const link = buildPaperLink(paperId, page);
  const block = `![](${filename})\n图：[第 ${page} 页](${link})`;
  const before = value.slice(0, start);
  const after = value.slice(end);
  let prefix = "";
  if (before.length > 0) {
    if (before.endsWith("\n\n")) prefix = "";
    else if (before.endsWith("\n")) prefix = "\n";
    else prefix = "\n\n";
  }
  let suffix = "\n";
  if (after.length > 0 && !after.startsWith("\n")) suffix = "\n\n";
  const chunk = prefix + block + suffix;
  const caret = start + prefix.length + block.length;
  return {
    value: before + chunk + after,
    start: caret,
    end: caret,
  };
}

/** formatAssistantNote formats a question (as Markdown blockquote) and assistant
 * answer to append to the paper's Markdown note. */
export function formatAssistantNote(question: string, answer: string, paperId?: string, page?: number): string {
  const qLines = question
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"));
  if (paperId && page && page > 0) {
    qLines.push(`> — [第 ${page} 页](${buildPaperLink(paperId, page)})`);
  }
  const qBlock = qLines.join("\n");
  const aBlock = answer.trim();
  if (!qBlock) return aBlock;
  if (!aBlock) return qBlock;
  return `${qBlock}\n\n${aBlock}`;
}

/** appendMarkdownBlock appends chunk to existing text separated by a blank line. */
export function appendMarkdownBlock(existing: string, chunk: string): string {
  const trimmedChunk = chunk.replace(/^[\r\n]+/, "");
  if (!trimmedChunk.trim()) return existing;
  if (!existing.trim()) return trimmedChunk.endsWith("\n") ? trimmedChunk : `${trimmedChunk}\n`;
  const base = existing.replace(/[\r\n]+$/, "");
  const combined = `${base}\n\n${trimmedChunk}`;
  return combined.endsWith("\n") ? combined : `${combined}\n`;
}

const NOTE_IMAGE_MD_RE = /(!\[[^\]]*\]\()(?:\.\/)?(note-[0-9a-f]{12}\.(?:png|jpg|gif|webp))(\s+[^)]*)?\)/g;
const NOTE_IMAGE_HTML_RE = /(<img\b[^>]*\bsrc=["'])(?:\.\/)?(note-[0-9a-f]{12}\.(?:png|jpg|gif|webp))(["'][^>]*>)/gi;

/** rewriteNoteImages resolves relative `note-<hash>.<ext>` image links outside
 * code blocks/spans so the Markdown preview loads them via `paper://`. */
export function rewriteNoteImages(markdown: string, resolveImage: (filename: string) => string): string {
  const parts = markdown.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part
        .replace(NOTE_IMAGE_MD_RE, (_, open: string, file: string, title = "") => `${open}${resolveImage(file)}${title})`)
        .replace(NOTE_IMAGE_HTML_RE, (_, open: string, file: string, close: string) => `${open}${resolveImage(file)}${close}`);
    })
    .join("");
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
const IMAGE_MIME_SET = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);

/** isNoteImageFile reports whether a filename or MIME type is a supported note image. */
export function isNoteImageFile(nameOrMime: string): boolean {
  const s = nameOrMime.trim().toLowerCase();
  if (IMAGE_MIME_SET.has(s)) return true;
  return IMAGE_EXT_RE.test(s);
}

/** AutoSaver debounces saves after edits and guarantees immediate flush on demand
 * (e.g. tab switch or quit), coalescing edits that arrive while a save is in flight. */
export class AutoSaver {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private _dirty = false;
  private _saving = false;
  private inflight: Promise<boolean> | null = null;
  private version = 0;

  constructor(
    private readonly saveFn: () => Promise<boolean>,
    private readonly delayMs = 1000,
  ) {}

  get dirty(): boolean {
    return this._dirty;
  }

  get saving(): boolean {
    return this._saving;
  }

  /** markDirty marks the buffer modified and schedules a debounced save. */
  markDirty() {
    this._dirty = true;
    this.version++;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  /** reset clears dirty state and cancels any pending timer (e.g. after loading a paper). */
  reset() {
    this.clearTimer();
    this._dirty = false;
    this.version++;
  }

  /** flush immediately persists pending changes; if a save is already running,
   * waits for it and saves again if further edits occurred meanwhile. */
  async flush(): Promise<boolean> {
    this.clearTimer();
    if (this.inflight) {
      await this.inflight;
      if (!this._dirty) return true;
    }
    if (!this._dirty) return true;

    const run = async (): Promise<boolean> => {
      let ok = true;
      while (this._dirty) {
        const snapVersion = this.version;
        this._saving = true;
        try {
          ok = await this.saveFn();
        } catch {
          ok = false;
        } finally {
          this._saving = false;
        }
        if (!ok) {
          // Keep dirty=true on failure/conflict so caller decides next action.
          return false;
        }
        if (this.version === snapVersion) {
          this._dirty = false;
        }
      }
      return ok;
    };

    const p = run();
    this.inflight = p;
    try {
      return await p;
    } finally {
      if (this.inflight === p) this.inflight = null;
    }
  }

  private clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** computeLineDiff returns a concise line-by-line diff between left (current) and right (other). */
export function computeLineDiff(left: string, right: string): DiffLine[] {
  const a = left === "" ? [] : left.split(/\r?\n/);
  const b = right === "" ? [] : right.split(/\r?\n/);
  // Guard O(N*M) memory on very large files.
  if (a.length * b.length > 400_000) {
    return [
      ...a.map((text): DiffLine => ({ kind: "del", text })),
      ...b.map((text): DiffLine => ({ kind: "add", text })),
    ];
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const next = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "del", text: a[i]! });
      i++;
    } else {
      out.push({ kind: "add", text: b[j]! });
      j++;
    }
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}
