// Shared app state and small pub/sub, so views stay decoupled.
import type { LibraryPaper, Settings, Task } from "./mygo";
import { texPlain } from "./texmeta";

type Listener<T> = (value: T) => void;

export class Signal<T> {
  private listeners = new Set<Listener<T>>();
  constructor(public value: T) {}
  set(v: T) {
    this.value = v;
    for (const l of this.listeners) l(v);
  }
  on(l: Listener<T>, immediate = false): () => void {
    this.listeners.add(l);
    if (immediate) l(this.value);
    return () => this.listeners.delete(l);
  }
}

export const papers = new Signal<LibraryPaper[]>([]);
export const tasks = new Signal<Task[]>([]);
export const settings = new Signal<Settings | null>(null);
/** The paper open in the reader, or null for the home view. */
export const openPaperId = new Signal<string | null>(null);
/** Increments when the active library folder changes. */
export const libraryGeneration = new Signal(0);
/** Cached note text per paper ID for synchronous keyword filtering on the library page. */
export const noteTexts = new Signal<ReadonlyMap<string, string>>(new Map());

export function setAllNoteTexts(record: Record<string, string>) {
  const next = new Map<string, string>();
  for (const [id, text] of Object.entries(record)) {
    if (text) next.set(id, text);
  }
  noteTexts.set(next);
}

export function setNoteText(paperId: string, text: string) {
  const cur = noteTexts.value.get(paperId) ?? "";
  if (cur === text) return;
  const next = new Map(noteTexts.value);
  if (text) next.set(paperId, text);
  else next.delete(paperId);
  noteTexts.set(next);
}

export function paperById(id: string | null): LibraryPaper | undefined {
  return papers.value.find((p) => p.id === id);
}

/** A time as [milliseconds since 1970, nanoseconds past the millisecond]. */
type Instant = [number, number];

const timeRE = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/;

/** instant reads a time the Go side sent, keeping its nanoseconds: papers
 * imported together are apart by less than a millisecond. */
function instant(s: string | undefined): Instant {
  const m = s ? timeRE.exec(s) : null;
  if (!m) return [s ? Date.parse(s) || 0 : 0, 0];
  const frac = (m[2] ?? "").padEnd(9, "0").slice(0, 9);
  return [Date.parse(m[1]! + m[3]!) + Number(frac.slice(0, 3)), Number(frac.slice(3))];
}

function compareInstants(a: Instant, b: Instant): number {
  return a[0] - b[0] || a[1] - b[1];
}

/** How the library orders its papers. */
type SortKey = "recent" | "added" | "title" | "published";

/** The sort keys, in the order the sort menu lists them. */
export const sortKeys: readonly { key: SortKey; label: string }[] = [
  { key: "recent", label: "最近阅读" },
  { key: "added", label: "添加时间" },
  { key: "title", label: "标题" },
  { key: "published", label: "发表日期" },
];

const SORT_KEY = "librarySort";

export function parseSortKey(v: unknown): SortKey {
  return sortKeys.find((k) => k.key === v)?.key ?? "recent";
}

/** savedSortKey reads the order the user chose last from a storage; any
 * trouble with it, as with no storage at all, is the default order. */
export function savedSortKey(storage: Pick<Storage, "getItem"> | null | undefined): SortKey {
  try {
    return parseSortKey(storage?.getItem(SORT_KEY));
  } catch {
    return "recent";
  }
}

/** The order of the library's list. Changing it orders the papers again
 * (setSortKey); drawing the list follows papers. */
export const sortKey = new Signal<SortKey>(savedSortKey(globalThis.localStorage));

/** setSortKey chooses the library's order, keeps it for the next launch
 * and puts the papers in it. */
export function setSortKey(key: SortKey) {
  if (key === sortKey.value) return;
  sortKey.set(key);
  try {
    globalThis.localStorage?.setItem(SORT_KEY, key);
  } catch {
    // Not kept: the next launch lists the papers as it did before.
  }
  papers.set(sortPapers(papers.value));
}

/** recent is when a paper was last opened, or added if later. */
function recent(p: LibraryPaper): Instant {
  const added = instant(p.addedAt);
  const opened = instant(p.openedAt);
  return compareInstants(opened, added) > 0 ? opened : added;
}

const byId = (a: LibraryPaper, b: LibraryPaper) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Titles are compared for Chinese and English alike, digits by value
 * ("2" before "10"), case and accents set aside, punctuation ignored. */
const collator = new Intl.Collator(["zh", "en"], { numeric: true, sensitivity: "base", ignorePunctuation: true });

/** publishedAt is when a paper came out, or null when it is not known, as
 * for a local PDF. */
function publishedAt(p: LibraryPaper): number | null {
  const t = p.published ? Date.parse(p.published) : NaN;
  return Number.isNaN(t) ? null : t;
}

/**
 * comparePapers orders papers as the library lists them. The one place the
 * order is defined, but for the "recent" order (the default), which
 * library.List in internal/library/library.go also keeps: change both
 * together. Papers equal in the key go by ID, so the order never depends
 * on the order they were in.
 *
 * - recent: opened or added last first
 * - added: added last first
 * - title: A to Z, as it reads (TeX markup set aside)
 * - published: newest first, papers without a date last
 */
export function comparePapers(a: LibraryPaper, b: LibraryPaper, key: SortKey = sortKey.value): number {
  switch (key) {
    case "added":
      return compareInstants(instant(b.addedAt), instant(a.addedAt)) || byId(a, b);
    case "title":
      return collator.compare(texPlain(a.title), texPlain(b.title)) || byId(a, b);
    case "published": {
      const pa = publishedAt(a);
      const pb = publishedAt(b);
      if (pa !== pb) return pa === null ? 1 : pb === null ? -1 : pb - pa;
      return byId(a, b);
    }
    default:
      return compareInstants(recent(b), recent(a)) || byId(a, b);
  }
}

/** sortPapers returns the papers in the library's order. */
export function sortPapers(list: readonly LibraryPaper[], key: SortKey = sortKey.value): LibraryPaper[] {
  return list.slice().sort((a, b) => comparePapers(a, b, key));
}

/** readingProgress is how far a paper was read, 0 to 1, or null when its
 * last page or its page count is not known. */
export function readingProgress(p: LibraryPaper): number | null {
  if (!p.lastPage || p.lastPage < 1 || !p.pages || p.pages < 1) return null;
  return Math.min(1, p.lastPage / p.pages);
}

/** setPapers replaces the list with the library's, which the Go side lists
 * as it orders the default way, in the order the user chose. */
export function setPapers(list: readonly LibraryPaper[]) {
  papers.set(sortPapers(list));
}

/**
 * upsertPaper puts a paper the Go side sent in the list. A changed paper
 * keeps its place unless what the list is ordered by changed, as being
 * opened does for the default order; so starring, translating or making
 * its PDF leave the list as it is after a restart.
 */
export function upsertPaper(p: LibraryPaper) {
  papers.set(withPaper(papers.value, p));
}

/** withPaper is the list with p added, or in place of its old version. */
export function withPaper(list: readonly LibraryPaper[], p: LibraryPaper): LibraryPaper[] {
  const i = list.findIndex((x) => x.id === p.id);
  if (i < 0) return sortPapers([...list, p]);
  const out = list.slice();
  const moved = comparePapers(list[i]!, p) !== 0;
  out[i] = p;
  return moved ? sortPapers(out) : out;
}

/**
 * markOpened notes that a paper was opened now, as LibraryService.opened
 * does on disk, and, when the list is ordered by it, moves it to the top. The
 * paper changes in place, so the reader's copy stays the list's.
 */
export function markOpened(id: string, at = new Date()) {
  const p = paperById(id);
  if (!p) return;
  p.openedAt = at.toISOString();
  const before = papers.value;
  const after = sortPapers(before);
  if (after.some((x, i) => x !== before[i])) papers.set(after);
}

/**
 * markRead notes how far a paper was read and how many pages it has, as
 * LibraryService.opened does on disk (page 0 and pages 0 leave them as
 * they are), and draws the list again for its progress.
 */
export function markRead(id: string, page: number, pages: number, at = new Date()) {
  const p = paperById(id);
  if (!p) return;
  if (page > 0) p.lastPage = page;
  if (pages > 0) p.pages = pages;
  p.openedAt = at.toISOString();
  papers.set(sortPapers(papers.value));
}

/** isActive reports whether a task is queued or under way. */
export function isActive(t: Task): boolean {
  return t.status === "queued" || t.status === "preparing" || t.status === "running";
}

/**
 * taskShape is what of the tasks decides how they are drawn: which there
 * are, in what order, and where each is. It stays the same while only
 * their progress changes (message, percent, usage and time), so a view can
 * update those in place instead of drawing again.
 */
export function taskShape(list: readonly Task[]): string {
  return JSON.stringify(list.map((t) => [t.id, t.status, t.paperId, t.title, t.target, t.model]));
}

/** busyPapers is the papers with an active task, as a key: what of the
 * tasks the library list shows. */
export function busyPapers(list: readonly Task[]): string {
  return [...new Set(list.filter(isActive).map((t) => t.paperId))].sort().join("\n");
}

export function upsertTask(t: Task) {
  const list = tasks.value.slice();
  const i = list.findIndex((x) => x.id === t.id);
  if (i >= 0) list[i] = t;
  else list.unshift(t);
  tasks.set(list);
}

/** paperURL is where the webview reads a file of a paper. */
export function paperURL(id: string, file: string): string {
  const path = `${encodeURIComponent(id)}/${encodeURIComponent(file)}`;
  // WebView2 serves custom schemes as http://<scheme>.localhost.
  return navigator.userAgent.includes("Windows") ? `http://paper.localhost/${path}` : `paper://localhost/${path}`;
}

/** fontURL is where the webview reads a font prepared for PDF export. */
export function fontURL(name: string): string {
  const path = encodeURIComponent(name);
  return navigator.userAgent.includes("Windows") ? `http://font.localhost/${path}` : `font://localhost/${path}`;
}

export const languageNames: Record<string, string> = {
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  fr: "Français",
  de: "Deutsch",
  es: "Español",
  it: "Italiano",
  "pt-BR": "Português (BR)",
  "pt-PT": "Português (PT)",
  ru: "Русский",
  tr: "Türkçe",
  vi: "Tiếng Việt",
  id: "Bahasa Indonesia",
  ms: "Bahasa Melayu",
  fil: "Filipino",
  pl: "Polski",
  ar: "العربية",
};

/** The short marks of the translation languages, for the library's rows:
 * a character for the languages written in them, the code for others. */
const languageTags: Record<string, string> = {
  "zh-Hans": "中",
  "zh-Hant": "繁",
  ja: "日",
  ko: "韩",
  "pt-BR": "PT-BR",
  "pt-PT": "PT",
};

/** languageTag is a translation language's short mark: 中, 繁, EN, 日… */
export function languageTag(code: string): string {
  return languageTags[code] ?? code.toUpperCase();
}
