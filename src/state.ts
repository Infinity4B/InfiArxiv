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

export function upsertPaper(p: LibraryPaper) {
  const list = papers.value.filter((x) => x.id !== p.id);
  papers.set([p, ...list]);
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
