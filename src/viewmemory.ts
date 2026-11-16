// What the app remembers of how it was left, kept in localStorage on this
// Mac (not synced): each paper's reading mode, zoom and place, the paper
// open at quit, and the side panels. Reading and writing it, without the
// DOM, for the tests; the page passes its storage in.
import { MAX_SCALE, MIN_SCALE } from "./zoom";

/** "hover" shows the original, and a paragraph's translation while the
 * pointer is over it. */
export type Mode = "original" | "translated" | "split" | "hover";
const MODES: readonly Mode[] = ["original", "translated", "split", "hover"];

export function isMode(v: unknown): v is Mode {
  return typeof v === "string" && (MODES as readonly string[]).includes(v);
}

/** How a paper was left in the reader: its mode, and its view's zoom and
 * place (as PdfView's ViewState). The page is also kept with the paper in
 * the library, which syncs it (LibraryService.opened). */
export interface PaperView {
  mode: Mode;
  scale: number;
  fit: boolean;
  page: number;
  top: number;
  x: number;
}

/** The storage the memory is kept in: localStorage, or a stand-in. */
export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** How many papers' views are kept; the least recently left go first. */
export const MAX_PAPER_VIEWS = 200;

export const VIEWS_KEY = "paperViews";
export const MODE_KEY = "readerMode";
export const LAST_PAPER_KEY = "lastPaper";
export const CHROME_KEY = "panels";

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));

/** paperView reads one paper's view, or undefined if it is not one; what
 * is out of range is brought into it. */
export function paperView(v: unknown): PaperView | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (!isMode(o.mode) || !finite(o.scale) || !finite(o.page) || o.page < 1) return undefined;
  return {
    mode: o.mode,
    scale: clamp(o.scale, MIN_SCALE, MAX_SCALE),
    fit: o.fit === true,
    page: Math.floor(o.page),
    top: finite(o.top) ? clamp(o.top, 0, 1) : 0,
    x: finite(o.x) ? clamp(o.x, 0, 1) : 0.5,
  };
}

/** The papers' views, least recently left first. */
export type PaperViews = [id: string, view: PaperView][];

/** parseViews reads the papers' views as writeViews wrote them, skipping
 * what it cannot read: a broken entry costs only its paper's view. */
export function parseViews(raw: string | null): PaperViews {
  let list: unknown;
  try {
    list = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: PaperViews = [];
  const seen = new Set<string>();
  // Later entries are the more recent: a paper twice keeps its last.
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i] as unknown;
    if (!Array.isArray(e) || typeof e[0] !== "string" || seen.has(e[0])) continue;
    const v = paperView(e[1]);
    if (!v) continue;
    seen.add(e[0]);
    out.push([e[0], v]);
  }
  return out.reverse();
}

/** rememberView puts a paper's view last, as the most recently left, and
 * drops the least recent beyond max. */
export function rememberView(list: PaperViews, id: string, view: PaperView, max = MAX_PAPER_VIEWS): PaperViews {
  const out = list.filter(([k]) => k !== id);
  out.push([id, view]);
  return out.slice(Math.max(0, out.length - max));
}

/** forgetView drops a paper's view, as when the paper is deleted. */
export function forgetView(list: PaperViews, id: string): PaperViews {
  return list.filter(([k]) => k !== id);
}

/** startMode is the mode a paper opens in: the one it was left in, or for
 * a paper not yet read here, the one the user last chose. A mode that
 * shows a translation needs one; without, the paper opens as the original. */
export function startMode(saved: Mode | undefined, lastChosen: Mode | undefined, hasTranslation: boolean): Mode {
  const m = saved ?? lastChosen ?? "original";
  return hasTranslation ? m : "original";
}

/** startPlace is where a paper opens: where it was left, unless the
 * library's page (lastPage, which syncs) says it was read further on
 * another Mac since; then at the top of that page, at the zoom it had.
 * Undefined for a paper not left here: it opens at the library's page,
 * the width fitted, as PdfView.load does. */
export function startPlace(saved: PaperView | undefined, lastPage: number | undefined): Omit<PaperView, "mode"> | undefined {
  if (!saved) return undefined;
  const page = lastPage && lastPage > 0 ? Math.floor(lastPage) : undefined;
  const { mode: _, ...place } = saved;
  if (page && page !== saved.page) return { ...place, page, top: 0 };
  return place;
}

/** ViewMemory keeps the papers' views in storage. */
export class ViewMemory {
  private list: PaperViews | null = null;
  constructor(private store: () => KeyValue | null) {}

  private read(): PaperViews {
    this.list ??= parseViews(this.get(VIEWS_KEY));
    return this.list;
  }

  private get(key: string): string | null {
    try {
      return this.store()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private set(key: string, value: string) {
    try {
      this.store()?.setItem(key, value);
    } catch {
      // Storage full or unavailable: the view is not remembered.
    }
  }

  view(id: string): PaperView | undefined {
    return this.read().find(([k]) => k === id)?.[1];
  }

  remember(id: string, view: PaperView) {
    this.list = rememberView(this.read(), id, view);
    this.set(VIEWS_KEY, JSON.stringify(this.list));
  }

  forget(id: string) {
    if (!this.view(id)) return;
    this.list = forgetView(this.read(), id);
    this.set(VIEWS_KEY, JSON.stringify(this.list));
  }

  /** The mode the user last chose, for papers not yet read here. */
  get lastMode(): Mode | undefined {
    const m = this.get(MODE_KEY);
    return isMode(m) ? m : undefined;
  }
  set lastMode(m: Mode | undefined) {
    if (m) this.set(MODE_KEY, m);
  }

  /** The paper open when the app was left, or null for the discover page. */
  get lastPaper(): string | null {
    return this.get(LAST_PAPER_KEY) || null;
  }
  set lastPaper(id: string | null) {
    this.set(LAST_PAPER_KEY, id ?? "");
  }
}

/** The app's memory, in the page's localStorage. */
export const memory = new ViewMemory(() => globalThis.localStorage ?? null);

/** The side panels as the user left them. */
export interface Chrome {
  sidebar: boolean;
  sidebarWidth: number;
  assistant: boolean;
  assistantWidth: number;
}

export const SIDEBAR_WIDTH = { min: 200, max: 420, initial: 264 };
export const ASSISTANT_WIDTH = { min: 300, max: 900, initial: 400 };

/** parseChrome reads the panels as writeChrome wrote them; what it cannot
 * read is as the app first shows it: the sidebar open, the assistant
 * closed. The assistant's width was once kept alone, as askWidth. */
export function parseChrome(raw: string | null, askWidth: string | null = null): Chrome {
  let o: Record<string, unknown> = {};
  try {
    const v = JSON.parse(raw ?? "{}") as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) o = v as Record<string, unknown>;
  } catch {
    // As first shown.
  }
  const width = (v: unknown, w: { min: number; max: number; initial: number }) =>
    finite(v) && v >= w.min && v <= w.max ? Math.round(v) : w.initial;
  const legacy = askWidth === null ? NaN : Number(askWidth);
  return {
    sidebar: o.sidebar !== false,
    sidebarWidth: width(o.sidebarWidth, SIDEBAR_WIDTH),
    assistant: o.assistant === true,
    assistantWidth: width(o.assistantWidth ?? legacy, ASSISTANT_WIDTH),
  };
}

/** clampWidth keeps a dragged panel's width within its bounds, and leaves
 * the reader at least `room` of the window. */
export function clampWidth(w: number, bounds: { min: number; max: number }, window: number, others: number, room = 560): number {
  return Math.round(Math.max(bounds.min, Math.min(bounds.max, w, window - others - room)));
}
