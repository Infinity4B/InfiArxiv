// Pure logic for the library page table, filters, sorting, reading status,
// BibTeX export, PDF arXiv ID detection, virtual scrolling, and tag colors.
// Kept free of DOM dependencies so every rule is unit-tested in vitest.

import { isSameArxivPaper, parseArxivQuery } from "./discoverflow";
import type { LibraryPaper } from "./mygo";
import { readingProgress } from "./state";
import { texPlain } from "./texmeta";

export type ReadingStatus = "unread" | "reading" | "finished";
export type ReadingFilter = "all" | ReadingStatus;
export type TranslationFilter = "all" | "yes" | "no";
export type TagFilterMode = "all" | "any";
export type SortDir = "asc" | "desc";

export type ColumnKey =
  | "title"
  | "authors"
  | "year"
  | "arxivId"
  | "categories"
  | "tags"
  | "addedAt"
  | "openedAt"
  | "progress"
  | "translations"
  | "notes"
  | "annotations";

export interface ColumnDef {
  readonly key: ColumnKey;
  readonly label: string;
  readonly width: number;
  readonly minWidth: number;
  readonly defaultVisible: boolean;
  readonly pinned?: boolean;
  readonly defaultDir: SortDir;
}

export const ALL_COLUMNS: readonly ColumnDef[] = [
  { key: "title", label: "标题", width: 214, minWidth: 164, defaultVisible: true, pinned: true, defaultDir: "asc" },
  { key: "authors", label: "作者", width: 118, minWidth: 92, defaultVisible: true, defaultDir: "asc" },
  { key: "year", label: "年份", width: 50, minWidth: 46, defaultVisible: true, defaultDir: "desc" },
  { key: "arxivId", label: "arXiv 编号", width: 108, minWidth: 104, defaultVisible: true, defaultDir: "desc" },
  { key: "categories", label: "arXiv 分类", width: 112, minWidth: 88, defaultVisible: false, defaultDir: "asc" },
  { key: "tags", label: "标签", width: 172, minWidth: 120, defaultVisible: true, defaultDir: "asc" },
  { key: "addedAt", label: "加入时间", width: 92, minWidth: 84, defaultVisible: true, defaultDir: "desc" },
  { key: "openedAt", label: "最近打开", width: 92, minWidth: 84, defaultVisible: false, defaultDir: "desc" },
  { key: "progress", label: "页数 / 进度", width: 78, minWidth: 72, defaultVisible: true, defaultDir: "desc" },
  { key: "translations", label: "译文", width: 52, minWidth: 48, defaultVisible: true, defaultDir: "desc" },
  { key: "notes", label: "笔记", width: 48, minWidth: 44, defaultVisible: true, defaultDir: "desc" },
  { key: "annotations", label: "批注", width: 54, minWidth: 48, defaultVisible: true, defaultDir: "desc" },
];

export const DEFAULT_COLUMNS: readonly ColumnKey[] = ALL_COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key);

export const COLUMNS_STORAGE_KEY = "libraryPageColumns";
export const COLUMN_WIDTHS_STORAGE_KEY = "libraryPageColumnWidths";
export const COLUMN_MAX_WIDTH = 800;

export type ColumnWidths = Partial<Record<ColumnKey, number>>;

const columnSet = new Set<string>(ALL_COLUMNS.map((c) => c.key));
const columnMap = new Map<ColumnKey, ColumnDef>(ALL_COLUMNS.map((c) => [c.key, c]));

/** columnDef returns the static column definition for key. */
export function columnDef(key: ColumnKey): ColumnDef {
  return columnMap.get(key)!;
}

/** columnWidthVar returns the CSS custom property name for a column's width. */
export function columnWidthVar(key: ColumnKey): `--lp-w-${ColumnKey}` {
  return `--lp-w-${key}`;
}

/** clampColumnWidth rounds and bounds width to [col.minWidth, COLUMN_MAX_WIDTH]. */
export function clampColumnWidth(col: ColumnKey | ColumnDef, width: number): number {
  const def = typeof col === "string" ? columnDef(col) : col;
  if (!Number.isFinite(width)) return def.width;
  return Math.round(Math.max(def.minWidth, Math.min(COLUMN_MAX_WIDTH, width)));
}

/** resolvedColumnWidth returns the effective width of col given saved overrides. */
export function resolvedColumnWidth(col: ColumnKey | ColumnDef, widths: ColumnWidths): number {
  const def = typeof col === "string" ? columnDef(col) : col;
  const custom = widths[def.key];
  if (typeof custom === "number" && Number.isFinite(custom) && custom > 0) {
    return clampColumnWidth(def, custom);
  }
  return def.width;
}

/** normalizeColumnWidths sanitizes a parsed JSON value into valid, clamped per-column widths. */
export function normalizeColumnWidths(raw: unknown): ColumnWidths {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: ColumnWidths = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!columnSet.has(k)) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) continue;
    const key = k as ColumnKey;
    out[key] = clampColumnWidth(key, v);
  }
  return out;
}

export function loadColumnWidths(storage: Pick<Storage, "getItem"> | null | undefined): ColumnWidths {
  try {
    const raw = storage?.getItem(COLUMN_WIDTHS_STORAGE_KEY);
    if (!raw) return {};
    return normalizeColumnWidths(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveColumnWidths(storage: Pick<Storage, "setItem"> | null | undefined, widths: ColumnWidths) {
  try {
    storage?.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(normalizeColumnWidths(widths)));
  } catch {
    // Storage full or unavailable.
  }
}

/** autoFitColumnWidth chooses a column width from measured header and rendered
 * cell content widths, adding optional breathing room and clamping to bounds. */
export function autoFitColumnWidth(
  col: ColumnKey | ColumnDef,
  measuredWidths: readonly number[],
  extraPadding = 4,
): number {
  const def = typeof col === "string" ? columnDef(col) : col;
  let max = 0;
  for (const w of measuredWidths) {
    if (typeof w === "number" && Number.isFinite(w) && w > max) max = w;
  }
  if (max <= 0) return def.minWidth;
  return clampColumnWidth(def, Math.ceil(max + extraPadding));
}

/** commitColumnWidth computes the column widths to persist after resizing or
 * auto-fitting `key` to `width`. When `key` is not `"title"`, any temporary
 * freeze of the title column during drag is discarded by restoring
 * `savedTitleBefore` (or omitting `"title"` if it had no saved width before),
 * so the title column keeps absorbing spare viewport width. When `key` IS
 * `"title"`, the dragged or fitted width is persisted. */
export function commitColumnWidth(
  widths: ColumnWidths,
  key: ColumnKey,
  width: number,
  savedTitleBefore: number | undefined,
): ColumnWidths {
  const next: ColumnWidths = { ...widths };
  if (key === "title") {
    next.title = clampColumnWidth("title", width);
    return next;
  }
  if (savedTitleBefore === undefined) {
    delete next.title;
  } else {
    next.title = clampColumnWidth("title", savedTitleBefore);
  }
  next[key] = clampColumnWidth(key, width);
  return next;
}

/** effectiveTitleWidth computes the rendered width of the title column for a
 * given viewport width: when the visible columns' saved/default total width
 * is narrower than availableWidth, the title column absorbs the spare room;
 * otherwise (or when availableWidth <= 0) it keeps its saved/default width
 * so the table scrolls horizontally. */
export function effectiveTitleWidth(
  cols: readonly ColumnDef[],
  widths: ColumnWidths,
  availableWidth: number,
): number {
  const base = resolvedColumnWidth("title", widths);
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return base;
  if (!cols.some((c) => c.key === "title")) return base;
  let total = 0;
  for (const c of cols) total += resolvedColumnWidth(c, widths);
  const spare = Math.floor(availableWidth) - total;
  return spare > 0 ? base + spare : base;
}

/** columnWidthVars builds the CSS custom property map applied on the table container. */
export function columnWidthVars(
  widths: ColumnWidths,
  cols?: readonly ColumnDef[],
  availableWidth?: number,
): Record<`--lp-${string}`, string> {
  const vars = {} as Record<`--lp-${string}`, string>;
  for (const c of ALL_COLUMNS) {
    vars[columnWidthVar(c.key)] = `${resolvedColumnWidth(c, widths)}px`;
  }
  if (cols && typeof availableWidth === "number" && Number.isFinite(availableWidth) && availableWidth > 0) {
    vars[columnWidthVar("title")] = `${effectiveTitleWidth(cols, widths, availableWidth)}px`;
    vars[TITLE_GROW_VAR] = "0";
  } else {
    vars[TITLE_GROW_VAR] = titleFills(widths) ? "1" : "0";
  }
  return vars;
}

/** TITLE_GROW_VAR is the custom property that lets the title column take the
 * table's spare width: 1 while the title has no width of its own, 0 once it
 * has one. Every column then has a fixed width, so a resize handle follows
 * the pointer: were the title still taking up the slack, widening another
 * column would only narrow the title, and the edge being dragged would not
 * move, or the boundary left of the column would move the other way. */
export const TITLE_GROW_VAR = "--lp-title-grow";

/** titleFills reports whether the title column takes the spare width. */
export function titleFills(widths: ColumnWidths): boolean {
  return widths.title === undefined;
}

/** columnCellStyle returns the flex/width inline styles for a header or body cell,
 * referencing the container's --lp-w-<key> variable. */
export function columnCellStyle(c: ColumnDef): Record<string, string> {
  const v = `var(${columnWidthVar(c.key)}, ${c.width}px)`;
  if (c.key === "title") {
    return { flex: `var(${TITLE_GROW_VAR}, 1) 0 ${v}`, minWidth: `${c.minWidth}px` };
  }
  return { flex: `0 0 ${v}`, width: v, minWidth: `${c.minWidth}px` };
}

/** tableMinWidthExpr returns the CSS min-width expression for the table inner container
 * so the table stretches to fill the viewport when narrower and scrolls horizontally
 * when visible columns exceed the viewport. */
export function tableMinWidthExpr(cols: readonly ColumnDef[]): string {
  if (cols.length === 0) return "0px";
  return `calc(${cols.map((c) => `var(${columnWidthVar(c.key)}, ${c.width}px)`).join(" + ")})`;
}

/** normalizeColumns keeps valid column keys in canonical order, always
 * including pinned columns (title). */
export function normalizeColumns(raw: unknown): ColumnKey[] {
  if (!Array.isArray(raw)) return DEFAULT_COLUMNS.slice();
  const picked = new Set<ColumnKey>(["title"]);
  for (const item of raw) {
    if (typeof item === "string" && columnSet.has(item)) picked.add(item as ColumnKey);
  }
  return ALL_COLUMNS.map((c) => c.key).filter((k) => picked.has(k));
}

export function loadVisibleColumns(storage: Pick<Storage, "getItem"> | null | undefined): ColumnKey[] {
  try {
    const raw = storage?.getItem(COLUMNS_STORAGE_KEY);
    if (!raw) return DEFAULT_COLUMNS.slice();
    return normalizeColumns(JSON.parse(raw));
  } catch {
    return DEFAULT_COLUMNS.slice();
  }
}

export function saveVisibleColumns(storage: Pick<Storage, "setItem"> | null | undefined, cols: readonly ColumnKey[]) {
  try {
    storage?.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(normalizeColumns(cols)));
  } catch {
    // Storage full or unavailable.
  }
}

// ------------------------------------------------------------------ status

/** readingStatus derives unread / reading / finished from lastPage and pages. */
export function readingStatus(p: Pick<LibraryPaper, "lastPage" | "pages">): ReadingStatus {
  const last = p.lastPage ?? 0;
  const pages = p.pages ?? 0;
  if (last <= 0) return "unread";
  if (pages > 0 && last >= pages) return "finished";
  return "reading";
}

export function readingStatusLabel(s: ReadingStatus): string {
  switch (s) {
    case "unread":
      return "未读";
    case "reading":
      return "在读";
    case "finished":
      return "读完";
  }
}

/** paperYear extracts the 4-digit year from published, or "" when absent. */
export function paperYear(p: Pick<LibraryPaper, "published">): string {
  const m = /\b(\d{4})\b/.exec((p.published ?? "").trim());
  return m ? m[1]! : "";
}

/** isLocalPaper reports whether a paper was imported from a local PDF. */
export function isLocalPaper(p: Pick<LibraryPaper, "id">): boolean {
  return p.id.startsWith("local-");
}

// --------------------------------------------------------------- tags pane

export const TAGS_PANE_STORAGE_KEY = "libraryTagsPane";
export const TAGS_PANE_WIDTH = { min: 150, max: 320, initial: 196 };

export interface TagsPaneState {
  open: boolean;
  width: number;
}

/** parseTagsPane reads the library page's left tag-pane open state and width. */
export function parseTagsPane(raw: string | null): TagsPaneState {
  const defaults: TagsPaneState = { open: true, width: TAGS_PANE_WIDTH.initial };
  if (!raw) return defaults;
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || Array.isArray(v)) return defaults;
    const w = typeof v.width === "number" && Number.isFinite(v.width) && v.width >= TAGS_PANE_WIDTH.min && v.width <= TAGS_PANE_WIDTH.max
      ? Math.round(v.width)
      : TAGS_PANE_WIDTH.initial;
    return {
      open: v.open !== false,
      width: w,
    };
  } catch {
    return defaults;
  }
}

export function loadTagsPane(storage: Pick<Storage, "getItem"> | null | undefined): TagsPaneState {
  try {
    return parseTagsPane(storage?.getItem(TAGS_PANE_STORAGE_KEY) ?? null);
  } catch {
    return { open: true, width: TAGS_PANE_WIDTH.initial };
  }
}

export function saveTagsPane(storage: Pick<Storage, "setItem"> | null | undefined, state: TagsPaneState) {
  try {
    const w = Math.round(Math.max(TAGS_PANE_WIDTH.min, Math.min(TAGS_PANE_WIDTH.max, state.width)));
    storage?.setItem(TAGS_PANE_STORAGE_KEY, JSON.stringify({ open: state.open, width: w }));
  } catch {
    // Storage full or unavailable.
  }
}

/** clampTagsPaneWidth bounds a dragged tag pane width while leaving room for the table. */
export function clampTagsPaneWidth(width: number, containerWidth: number, detailWidth = 0, minTableRoom = 360): number {
  const available = containerWidth > 0 ? containerWidth - detailWidth - minTableRoom : TAGS_PANE_WIDTH.max;
  return Math.round(Math.max(TAGS_PANE_WIDTH.min, Math.min(TAGS_PANE_WIDTH.max, width, available)));
}

// --------------------------------------------------------------- filtering

export interface LibraryFilterState {
  query: string;
  tags: readonly string[];
  tagMode: TagFilterMode;
  starred: boolean;
  reading: ReadingFilter;
  translation: TranslationFilter;
}

export const defaultLibraryFilter: LibraryFilterState = {
  query: "",
  tags: [],
  tagMode: "all",
  starred: false,
  reading: "all",
  translation: "all",
};

/** matchesTags checks whether paperTags satisfies filterTags under mode
 * ("all" = intersection, "any" = union). Empty filterTags matches everything. */
export function matchesTags(
  paperTags: readonly string[] | undefined,
  filterTags: readonly string[],
  mode: TagFilterMode = "all",
): boolean {
  if (filterTags.length === 0) return true;
  const tags = paperTags ?? [];
  if (tags.length === 0) return false;
  return mode === "any" ? filterTags.some((t) => tags.includes(t)) : filterTags.every((t) => tags.includes(t));
}

interface SearchEntry {
  titleRaw: string;
  titleFold: string;
  authors: string;
  abstractRaw: string;
  abstractFold: string;
  arxivId: string;
}

const searchCache = new WeakMap<LibraryPaper, SearchEntry>();

function fold(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

function searchEntry(p: LibraryPaper): SearchEntry {
  let e = searchCache.get(p);
  if (e) return e;
  const titleRaw = p.title.toLowerCase();
  const titleFold = p.title.includes("$") || p.title.includes("\\") ? fold(texPlain(p.title)) : fold(p.title);
  const abs = p.abstract ?? "";
  const abstractRaw = abs.toLowerCase();
  const abstractFold = abs.includes("$") || abs.includes("\\") ? fold(texPlain(abs)) : "";
  e = {
    titleRaw,
    titleFold,
    authors: (p.authors ?? []).join(" ").toLowerCase(),
    abstractRaw,
    abstractFold,
    arxivId: `${p.arxivId ?? ""}${p.version ?? ""}`.toLowerCase(),
  };
  searchCache.set(p, e);
  return e;
}

export function matchesQuery(p: LibraryPaper, rawQuery: string, noteText?: string): boolean {
  const trimmed = rawQuery.trim();
  const q = trimmed.toLowerCase();
  if (!q) return true;
  const arxiv = parseArxivQuery(trimmed);
  if (arxiv && isSameArxivPaper(p, arxiv.id)) return true;
  const e = searchEntry(p);
  if (e.titleRaw.includes(q) || e.authors.includes(q) || e.arxivId.includes(q) || e.abstractRaw.includes(q)) {
    return true;
  }
  const qf = fold(q);
  if (e.titleFold.includes(qf) || (e.abstractFold !== "" && e.abstractFold.includes(qf))) {
    return true;
  }
  if (noteText) {
    if (noteText.toLowerCase().includes(q) || fold(noteText).includes(qf)) return true;
  }
  return false;
}

export function filterLibraryPapers(
  list: readonly LibraryPaper[],
  f: LibraryFilterState,
  noteTexts?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): LibraryPaper[] {
  const q = f.query.trim();
  const hasTags = f.tags.length > 0;
  const checkStar = f.starred;
  const checkRead = f.reading !== "all";
  const checkTr = f.translation !== "all";
  if (!q && !hasTags && !checkStar && !checkRead && !checkTr) return list.slice();

  const noteOf = (id: string): string | undefined => {
    if (!noteTexts) return undefined;
    return noteTexts instanceof Map ? noteTexts.get(id) : (noteTexts as Record<string, string>)[id];
  };

  const out: LibraryPaper[] = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    if (checkStar && !p.starred) continue;
    if (hasTags && !matchesTags(p.tags, f.tags, f.tagMode)) continue;
    if (checkRead && readingStatus(p) !== f.reading) continue;
    if (checkTr) {
      const has = (p.translations?.length ?? 0) > 0;
      if (f.translation === "yes" ? !has : has) continue;
    }
    if (q && !matchesQuery(p, q, noteOf(p.id))) continue;
    out.push(p);
  }
  return out;
}

// ----------------------------------------------------------------- sorting

const collator = new Intl.Collator(["zh", "en"], { numeric: true, sensitivity: "base", ignorePunctuation: true });
const plainTitleCache = new WeakMap<LibraryPaper, string>();

function cachedPlainTitle(p: LibraryPaper): string {
  let s = plainTitleCache.get(p);
  if (s === undefined) {
    s = texPlain(p.title);
    plainTitleCache.set(p, s);
  }
  return s;
}

function parseTimeMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function byId(a: LibraryPaper, b: LibraryPaper): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareNullableNum(a: number | null, b: number | null, mul: number): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * mul;
}

function compareNullableStr(a: string, b: string, mul: number): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return collator.compare(a, b) * mul;
}

/** compareLibraryPapers orders two papers by any table column and direction,
 * keeping empty values last and breaking ties deterministically by ID. */
export function compareLibraryPapers(a: LibraryPaper, b: LibraryPaper, col: ColumnKey, dir: SortDir): number {
  const mul = dir === "asc" ? 1 : -1;
  let c = 0;
  switch (col) {
    case "title":
      c = collator.compare(cachedPlainTitle(a), cachedPlainTitle(b)) * mul;
      break;
    case "authors":
      c = compareNullableStr((a.authors ?? []).join(", "), (b.authors ?? []).join(", "), mul);
      break;
    case "year": {
      const ya = paperYear(a);
      const yb = paperYear(b);
      const pa = parseTimeMs(a.published);
      const pb = parseTimeMs(b.published);
      if (ya !== yb) c = compareNullableNum(ya ? Number(ya) : null, yb ? Number(yb) : null, mul);
      else c = compareNullableNum(pa, pb, mul);
      break;
    }
    case "arxivId":
      c = compareNullableStr(a.arxivId ?? "", b.arxivId ?? "", mul);
      break;
    case "categories":
      c = compareNullableStr((a.categories ?? []).join(", "), (b.categories ?? []).join(", "), mul);
      break;
    case "tags":
      c = compareNullableStr((a.tags ?? []).join(", "), (b.tags ?? []).join(", "), mul);
      break;
    case "addedAt":
      c = compareNullableNum(parseTimeMs(a.addedAt), parseTimeMs(b.addedAt), mul);
      break;
    case "openedAt":
      c = compareNullableNum(parseTimeMs(a.openedAt), parseTimeMs(b.openedAt), mul);
      break;
    case "progress": {
      const pa = readingProgress(a);
      const pb = readingProgress(b);
      if (pa !== pb) c = compareNullableNum(pa, pb, mul);
      else c = compareNullableNum(a.pages && a.pages > 0 ? a.pages : null, b.pages && b.pages > 0 ? b.pages : null, mul);
      break;
    }
    case "translations": {
      const la = a.translations?.length ?? 0;
      const lb = b.translations?.length ?? 0;
      if (la !== lb) c = (la - lb) * mul;
      else c = compareNullableStr((a.translations ?? []).map((t) => t.language).join(","), (b.translations ?? []).map((t) => t.language).join(","), mul);
      break;
    }
    case "notes": {
      const na = a.hasNotes ? 1 : 0;
      const nb = b.hasNotes ? 1 : 0;
      c = (na - nb) * mul;
      break;
    }
    case "annotations": {
      const aa = a.annotationCount ?? 0;
      const ab = b.annotationCount ?? 0;
      c = (aa - ab) * mul;
      break;
    }
  }
  return c || byId(a, b);
}

export function sortLibraryPapers(list: readonly LibraryPaper[], col: ColumnKey, dir: SortDir): LibraryPaper[] {
  return list.slice().sort((a, b) => compareLibraryPapers(a, b, col, dir));
}

// ------------------------------------------------------------------ BibTeX

const stopWords = new Set(["a", "an", "the", "on", "of", "for", "in", "to", "with", "and", "from", "by", "via", "towards"]);

function asciiWord(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toLowerCase();
}

function citeKey(p: LibraryPaper): string {
  const firstAuthor = (p.authors ?? [])[0] ?? "";
  const authorParts = firstAuthor.trim().split(/\s+/);
  const last = asciiWord(authorParts[authorParts.length - 1] ?? "");
  const year = paperYear(p);
  const titleWords = texPlain(p.title)
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 0 && !stopWords.has(w));
  const word = titleWords[0] ?? "";
  const combined = `${last}${year}${word}`;
  if (combined) return combined;
  return `paper_${p.id.replace(/[^A-Za-z0-9_-]/g, "")}`;
}

function bibValue(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** formatBibTeX returns a BibTeX entry for a paper (arXiv or local PDF). */
export function formatBibTeX(p: LibraryPaper): string {
  const key = citeKey(p);
  const fields: [string, string][] = [["title", `{${bibValue(p.title)}}`]];
  if (p.authors?.length) {
    fields.push(["author", bibValue(p.authors.join(" and "))]);
  }
  const year = paperYear(p);
  if (year) {
    fields.push(["year", year]);
  }
  if (p.arxivId) {
    fields.push(["eprint", p.arxivId]);
    fields.push(["archivePrefix", "arXiv"]);
    if (p.categories?.[0]) {
      fields.push(["primaryClass", p.categories[0]]);
    }
    const url = p.absUrl || `https://arxiv.org/abs/${p.arxivId}${p.version ?? ""}`;
    fields.push(["url", url]);
  }
  const lines = fields.map(([k, v], i) => `  ${k}={${v}}${i < fields.length - 1 ? "," : ""}`);
  return `@misc{${key},\n${lines.join("\n")}\n}`;
}

// ------------------------------------------------------ arXiv ID detection

export interface DetectedArxiv {
  id: string;
  version: string;
  full: string;
}

const ARXIV_PREFIX_RE = /arXiv\s*:\s*(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/i;
const ARXIV_URL_RE = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/i;
const BARE_ID_RE = /^(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/;

function matchExplicit(text: string): DetectedArxiv | null {
  if (!text) return null;
  const m = ARXIV_PREFIX_RE.exec(text) ?? ARXIV_URL_RE.exec(text);
  if (!m) return null;
  const id = m[1]!;
  const version = m[2] ?? "";
  return { id, version, full: `${id}${version}` };
}

/** extractArxivId searches PDF metadata, first-page text, page links, and
 * filename/title for an arXiv identifier, preferring explicit arXiv: stamps
 * and arxiv.org URLs to avoid false positives. */
export function extractArxivId(sources: {
  metadata?: readonly string[];
  pageText?: string;
  links?: readonly string[];
  title?: string;
}): DetectedArxiv | null {
  for (const s of sources.metadata ?? []) {
    const found = matchExplicit(s);
    if (found) return found;
  }
  for (const link of sources.links ?? []) {
    const found = matchExplicit(link);
    if (found) return found;
  }
  if (sources.pageText) {
    const found = matchExplicit(sources.pageText);
    if (found) return found;
  }
  if (sources.title) {
    const t = sources.title.trim().replace(/\.pdf$/i, "");
    const explicit = matchExplicit(t);
    if (explicit) return explicit;
    const bare = BARE_ID_RE.exec(t);
    if (bare) {
      const id = bare[1]!;
      const version = bare[2] ?? "";
      return { id, version, full: `${id}${version}` };
    }
  }
  return null;
}

// --------------------------------------------------------- virtual scrolling

export interface VirtualRange {
  start: number;
  end: number;
  totalHeight: number;
  offsetY: number;
}

export function virtualRange(
  scrollTop: number,
  viewportHeight: number,
  totalCount: number,
  rowHeight: number,
  overscan = 8,
): VirtualRange {
  const totalHeight = totalCount * rowHeight;
  if (totalCount === 0 || rowHeight <= 0) {
    return { start: 0, end: 0, totalHeight: 0, offsetY: 0 };
  }
  const top = Math.max(0, scrollTop);
  const vh = Math.max(rowHeight, viewportHeight);
  const first = Math.floor(top / rowHeight);
  const visible = Math.ceil(vh / rowHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(totalCount, first + visible + overscan);
  return { start, end, totalHeight, offsetY: start * rowHeight };
}

// -------------------------------------------------------------- tag colors

export interface TagColorDef {
  readonly id: string;
  readonly label: string;
  readonly swatch: string;
}

export const TAG_COLORS: readonly TagColorDef[] = [
  { id: "", label: "默认", swatch: "#8e8e93" },
  { id: "red", label: "红", swatch: "#dc2626" },
  { id: "orange", label: "橙", swatch: "#ea580c" },
  { id: "amber", label: "黄", swatch: "#d97706" },
  { id: "green", label: "绿", swatch: "#16a34a" },
  { id: "teal", label: "青", swatch: "#0d9488" },
  { id: "blue", label: "蓝", swatch: "#2563eb" },
  { id: "purple", label: "紫", swatch: "#7c3aed" },
  { id: "pink", label: "粉", swatch: "#db2777" },
];

const paletteIds = new Set(TAG_COLORS.map((c) => c.id).filter(Boolean));
const hexRE = /^#[0-9a-f]{6}$/i;

/** tagColorInfo resolves a saved color token into either a named palette class
 * ("red", "blue", …) or a safe custom hex color, or null for the default look. */
export function tagColorInfo(raw: string | undefined): { palette?: string; hex?: string } | null {
  const c = (raw ?? "").trim().toLowerCase();
  if (!c) return null;
  if (paletteIds.has(c)) return { palette: c };
  if (hexRE.test(c)) return { hex: c };
  return null;
}
