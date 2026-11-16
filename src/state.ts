// Shared app state and small pub/sub, so views stay decoupled.
import type { LibraryPaper, Settings, Task } from "./mygo";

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
/** The paper open in the reader, or null for the discover view. */
export const openPaperId = new Signal<string | null>(null);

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

/** recent is when a paper was last opened, or added if later. */
function recent(p: LibraryPaper): Instant {
  const added = instant(p.addedAt);
  const opened = instant(p.openedAt);
  return compareInstants(opened, added) > 0 ? opened : added;
}

/** comparePapers orders papers as the library lists them (library.List in
 * internal/library/library.go): most recently opened or added first, and
 * of papers as recent, by ID. Change both together. */
export function comparePapers(a: LibraryPaper, b: LibraryPaper): number {
  return compareInstants(recent(b), recent(a)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** sortPapers returns the papers in the library's order. */
export function sortPapers(list: readonly LibraryPaper[]): LibraryPaper[] {
  return list.slice().sort(comparePapers);
}

/**
 * upsertPaper puts a paper the Go side sent in the list. A changed paper
 * keeps its place unless it was opened since, which moves it where the
 * library lists it; so starring, translating or making its PDF leave the
 * list as it is after a restart.
 */
export function upsertPaper(p: LibraryPaper) {
  papers.set(withPaper(papers.value, p));
}

/** withPaper is the list with p added, or in place of its old version. */
export function withPaper(list: readonly LibraryPaper[], p: LibraryPaper): LibraryPaper[] {
  const i = list.findIndex((x) => x.id === p.id);
  if (i < 0) return sortPapers([...list, p]);
  const out = list.slice();
  const moved = compareInstants(recent(list[i]!), recent(p)) !== 0;
  out[i] = p;
  return moved ? sortPapers(out) : out;
}

/**
 * markOpened notes that a paper was opened now, as LibraryService.opened
 * does on disk, and moves it to the top as the library will list it. The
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
