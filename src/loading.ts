// What the reader shows while a paper opens or its paragraphs are found,
// apart from the page: when a loading state shows, and what its progress
// reads.

/** How long a load runs before its loading state shows: an open that is
 * over sooner shows none, rather than a flash. */
export const SHOW_DELAY_MS = 150;

export interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (id: unknown) => void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/** DelayedShow shows something only once it has been wanted for a while:
 * start asks for it, and it shows after the delay unless stop came first;
 * now shows it at once, as for an error. onChange hears each change of
 * whether it shows. */
export class DelayedShow {
  private timer: unknown = null;
  private on = false;

  constructor(
    private delay: number,
    private onChange: (shown: boolean) => void,
    private timers: Timers = realTimers,
  ) {}

  get shown(): boolean {
    return this.on;
  }

  /** pending tells whether it waits to show. */
  get pending(): boolean {
    return this.timer !== null;
  }

  /** start asks to show after the delay; shown already, it stays. */
  start() {
    if (this.on || this.timer !== null) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.set(true);
    }, this.delay);
  }

  /** now shows at once. */
  now() {
    this.cancel();
    this.set(true);
  }

  /** stop hides, or keeps from showing. */
  stop() {
    this.cancel();
    this.set(false);
  }

  private cancel() {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
  }

  private set(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    this.onChange(on);
  }
}

/** fraction is how much of a whole is done, from 0 to 1, or null when
 * the whole is not known. */
export function fraction(done: number, total: number | null | undefined): number | null {
  if (!total || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(1, done / total));
}

/** byteSize writes a size in bytes as people read it. */
export function byteSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** How far a PDF is read: bytes so far, of the size if known, and
 * whether it is read and pdf.js is laying it out. */
export interface LoadProgress {
  loaded: number;
  total: number | null;
  parsing?: boolean;
}

/** openingText is what the loading state says as a PDF is read: the share
 * read, or the bytes when the size is not known, then that it is being
 * laid out. */
export function openingText(p: LoadProgress): string {
  if (p.parsing) return "正在打开论文…";
  const f = fraction(p.loaded, p.total);
  if (f !== null) return `正在读取论文… ${Math.round(f * 100)}%`;
  return p.loaded > 0 ? `正在读取论文… ${byteSize(p.loaded)}` : "正在打开论文…";
}

/** analyzingText is what the translate button says while the paper's
 * paragraphs are found, a page at a time. */
export function analyzingText(done: number, total: number): string {
  return total > 0 ? `正在分析段落 ${Math.min(done, total)}/${total}` : "正在分析段落…";
}

/** How far a translation being started is: about to see whether the
 * paper's paragraphs are found, finding them page by page, or queueing
 * the task. */
export interface Preparing {
  stage: "start" | "analyze" | "queue";
  done: number;
  total: number;
}

/** preparingText is what the toolbar says of a translation being started. */
export function preparingText(p: Preparing): string {
  if (p.stage === "analyze") return analyzingText(p.done, p.total);
  return p.stage === "queue" ? "正在加入翻译队列…" : "正在准备翻译…";
}

/** preparingShare is how much of its bar a translation being started
 * fills: the pages analysed, then all of it. */
export function preparingShare(p: Preparing): number {
  if (p.stage === "queue") return 1;
  return p.stage === "analyze" ? fraction(p.done, p.total) ?? 0 : 0;
}

/** joinChunks puts a body read in chunks together. */
export function joinChunks(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.length === length) return chunks[0]!;
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
