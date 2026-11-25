// Tab state management: pure logic kept apart from the DOM so every
// open/close/reopen/reorder/LRU-eviction/persistence/prune rule can be tested.

import type { SideTab } from "./noteslogic";
import type { KeyValue } from "./viewmemory";

/** Maximum number of paper tabs whose pdf.js document & canvases stay loaded simultaneously. */
export const MAX_LOADED_TABS = 4;

/** Maximum number of recently closed tabs remembered for ⌘⇧T reopen. */
export const MAX_CLOSED_HISTORY = 20;

/** localStorage key holding the tab list, order, and active tab. */
export const TABS_STORAGE_KEY = "openTabs";

/** Which view the pinned Home tab displays. */
export type HomeView = "discover" | "library";

/** Lightweight per-tab UI state kept in memory across LRU eviction.
 * Reading mode, zoom, and scroll position live in ViewMemory (viewmemory.ts). */
export interface TabSnapshot {
  splitRatio?: number;
  outlineOpen?: boolean;
  find?: {
    open: boolean;
    query: string;
    side: "original" | "translation";
  };
}

/** One open paper tab. The Home tab is always fixed at the left (activeId === null). */
export interface PaperTab {
  readonly paperId: string;
  /** Per-tab right panel open/closed state; undefined means follow global preference. */
  assistantOpen?: boolean;
  /** Per-tab right panel active tab ("assistant" or "notes"). */
  sideTab?: SideTab;
  /** Lightweight UI state preserved when the tab's Reader is evicted. */
  snapshot?: TabSnapshot;
}

/** Entry pushed to the closed-tab stack for ⌘⇧T reopening. */
export interface ClosedTab {
  readonly paperId: string;
  readonly index: number;
  readonly assistantOpen?: boolean;
  readonly sideTab?: SideTab;
  readonly snapshot?: TabSnapshot;
}

/** Persisted representation written to localStorage. */
export interface PersistedTabs {
  tabs: string[];
  active: string | null;
  homeView?: HomeView;
  assistant?: Record<string, boolean>;
  sideTab?: Record<string, SideTab>;
}

function isHomeView(v: unknown): v is HomeView {
  return v === "discover" || v === "library";
}

function isSideTab(v: unknown): v is SideTab {
  return v === "assistant" || v === "notes";
}

/** parseTabs reads persisted tab state from localStorage JSON.
 * When raw is null (first run after upgrading), falls back to fallbackLastPaper. */
export function parseTabs(raw: string | null, fallbackLastPaper: string | null = null): PersistedTabs {
  if (raw === null) {
    const id = typeof fallbackLastPaper === "string" && fallbackLastPaper.trim() ? fallbackLastPaper : null;
    return id ? { tabs: [id], active: id, homeView: "library" } : { tabs: [], active: null, homeView: "library" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { tabs: [], active: null, homeView: "library" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { tabs: [], active: null, homeView: "library" };
  }
  const o = parsed as Record<string, unknown>;
  const seen = new Set<string>();
  const tabs: string[] = [];
  if (Array.isArray(o.tabs)) {
    for (const item of o.tabs) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        tabs.push(item);
      }
    }
  }
  const active = typeof o.active === "string" && seen.has(o.active) ? o.active : null;
  const homeView: HomeView = isHomeView(o.homeView) ? o.homeView : "library";
  let assistant: Record<string, boolean> | undefined;
  if (o.assistant && typeof o.assistant === "object" && !Array.isArray(o.assistant)) {
    const map: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(o.assistant as Record<string, unknown>)) {
      if (seen.has(k) && typeof v === "boolean") map[k] = v;
    }
    if (Object.keys(map).length > 0) assistant = map;
  }
  let sideTab: Record<string, SideTab> | undefined;
  if (o.sideTab && typeof o.sideTab === "object" && !Array.isArray(o.sideTab)) {
    const map: Record<string, SideTab> = {};
    for (const [k, v] of Object.entries(o.sideTab as Record<string, unknown>)) {
      if (seen.has(k) && isSideTab(v)) map[k] = v;
    }
    if (Object.keys(map).length > 0) sideTab = map;
  }
  const out: PersistedTabs = { tabs, active, homeView };
  if (assistant) out.assistant = assistant;
  if (sideTab) out.sideTab = sideTab;
  return out;
}

export interface OpenResult {
  /** Whether a new tab was added (false if paperId was already open). */
  created: boolean;
  /** Whether activeId changed or became paperId. */
  activated: boolean;
  /** Background tab IDs evicted from the loaded LRU pool. */
  evicted: string[];
}

export interface ActivateResult {
  /** Whether activeId changed. */
  changed: boolean;
  /** Background tab IDs evicted from the loaded LRU pool. */
  evicted: string[];
}

export interface CloseResult {
  /** Paper IDs removed from open tabs. */
  closed: string[];
  /** Resulting active paper ID (or null for Home). */
  nextActive: string | null;
  /** Any background tab evicted if activating the neighbour exceeded maxLoaded. */
  evicted: string[];
}

export interface ReopenResult {
  paperId: string;
  evicted: string[];
}

export interface PruneResult {
  /** Paper IDs removed because they no longer exist in the library. */
  removed: string[];
  /** Whether the active tab changed as a result. */
  activeChanged: boolean;
  /** Any background tab evicted when activating a fallback tab. */
  evicted: string[];
}

/**
 * TabModel manages the ordered list of open paper tabs, the active tab
 * (null = pinned Home tab), the LRU set of loaded Readers (capped at maxLoaded),
 * and the stack of recently closed tabs for ⌘⇧T.
 */
export class TabModel {
  private _tabs: PaperTab[] = [];
  private _activeId: string | null = null;
  private _homeView: HomeView = "library";
  /** Loaded paper IDs in LRU order: index 0 is least recently used, last is most recent. */
  private _loaded: string[] = [];
  /** Recently closed tabs, most recently closed last. */
  private _closed: ClosedTab[] = [];
  readonly maxLoaded: number;

  constructor(maxLoaded = MAX_LOADED_TABS) {
    this.maxLoaded = Math.max(1, Math.floor(maxLoaded));
  }

  get tabs(): readonly PaperTab[] {
    return this._tabs;
  }

  get activeId(): string | null {
    return this._activeId;
  }

  get homeView(): HomeView {
    return this._homeView;
  }

  setHomeView(v: HomeView) {
    this._homeView = v;
  }

  /** Number of open paper tabs (excluding the fixed Home tab). */
  get count(): number {
    return this._tabs.length;
  }

  /** Loaded paper IDs in LRU order (oldest first, newest last). */
  get loadedIds(): readonly string[] {
    return this._loaded;
  }

  get canReopen(): boolean {
    return this._closed.length > 0;
  }

  has(paperId: string): boolean {
    return this._tabs.some((t) => t.paperId === paperId);
  }

  indexOf(paperId: string): number {
    return this._tabs.findIndex((t) => t.paperId === paperId);
  }

  get(paperId: string): PaperTab | undefined {
    return this._tabs.find((t) => t.paperId === paperId);
  }

  isLoaded(paperId: string): boolean {
    return this._loaded.includes(paperId);
  }

  /**
   * open activates paperId if already open, or inserts a new tab immediately to
   * the right of the current tab. With background=true, opens without switching
   * (and leaves the new tab unloaded until activated); if already open, does
   * not switch or duplicate.
   */
  open(paperId: string, opts: { background?: boolean } = {}): OpenResult {
    const background = !!opts.background;
    const existing = this.indexOf(paperId);
    if (existing >= 0) {
      if (background) return { created: false, activated: false, evicted: [] };
      const { changed, evicted } = this.activate(paperId);
      return { created: false, activated: changed || this._activeId === paperId, evicted };
    }
    const insertAt = this._activeId === null ? 0 : this.indexOf(this._activeId) + 1;
    this._tabs.splice(insertAt, 0, { paperId });
    // Remove from closed history so ⌘⇧T doesn't offer an already open tab.
    this._closed = this._closed.filter((c) => c.paperId !== paperId);
    if (background) {
      return { created: true, activated: false, evicted: [] };
    }
    this._activeId = paperId;
    const evicted = this.touchLoaded(paperId);
    return { created: true, activated: true, evicted };
  }

  /**
   * openMany opens multiple papers in background tabs in their given order,
   * inserted immediately to the right of the current tab. Papers already open
   * and duplicate IDs are skipped; the active tab does not change.
   */
  openMany(paperIds: readonly string[]): string[] {
    const toAdd: string[] = [];
    const seen = new Set<string>();
    for (const id of paperIds) {
      if (!id || seen.has(id) || this.has(id)) continue;
      seen.add(id);
      toAdd.push(id);
    }
    if (toAdd.length === 0) return [];
    const insertAt = this._activeId === null ? 0 : this.indexOf(this._activeId) + 1;
    this._tabs.splice(insertAt, 0, ...toAdd.map((paperId) => ({ paperId })));
    this._closed = this._closed.filter((c) => !seen.has(c.paperId));
    return toAdd;
  }

  /** activate switches to paperId (or null for Home) and updates the loaded LRU pool. */
  activate(paperId: string | null): ActivateResult {
    if (paperId === null) {
      const changed = this._activeId !== null;
      this._activeId = null;
      return { changed, evicted: [] };
    }
    if (!this.has(paperId)) return { changed: false, evicted: [] };
    const changed = this._activeId !== paperId;
    this._activeId = paperId;
    const evicted = this.touchLoaded(paperId);
    return { changed, evicted };
  }

  /** close closes paperId (never Home), records it for ⌘⇧T, and picks the next active tab. */
  close(paperId: string): CloseResult {
    const idx = this.indexOf(paperId);
    if (idx < 0) return { closed: [], nextActive: this._activeId, evicted: [] };
    const [removed] = this._tabs.splice(idx, 1);
    this.removeLoaded(paperId);
    this.pushClosed({
      paperId: removed!.paperId,
      index: idx,
      assistantOpen: removed!.assistantOpen,
      sideTab: removed!.sideTab,
      snapshot: removed!.snapshot,
    });
    let evicted: string[] = [];
    if (this._activeId === paperId) {
      const next = this._tabs[idx] ?? this._tabs[idx - 1] ?? null;
      this._activeId = next ? next.paperId : null;
      if (this._activeId !== null) evicted = this.touchLoaded(this._activeId);
    }
    return { closed: [paperId], nextActive: this._activeId, evicted };
  }

  /** closeOthers closes every paper tab except paperId and activates paperId. */
  closeOthers(paperId: string): CloseResult {
    if (!this.has(paperId)) return { closed: [], nextActive: this._activeId, evicted: [] };
    const closed: string[] = [];
    const kept: PaperTab[] = [];
    for (let i = 0; i < this._tabs.length; i++) {
      const t = this._tabs[i]!;
      if (t.paperId === paperId) {
        kept.push(t);
      } else {
        closed.push(t.paperId);
        this.removeLoaded(t.paperId);
        this.pushClosed({
          paperId: t.paperId,
          index: i,
          assistantOpen: t.assistantOpen,
          sideTab: t.sideTab,
          snapshot: t.snapshot,
        });
      }
    }
    this._tabs = kept;
    this._activeId = paperId;
    const evicted = this.touchLoaded(paperId);
    return { closed, nextActive: this._activeId, evicted };
  }

  /** closeRight closes all tabs to the right of paperId. */
  closeRight(paperId: string): CloseResult {
    const idx = this.indexOf(paperId);
    if (idx < 0 || idx === this._tabs.length - 1) return { closed: [], nextActive: this._activeId, evicted: [] };
    const removed = this._tabs.splice(idx + 1);
    const closed: string[] = [];
    let activeClosed = false;
    for (let i = 0; i < removed.length; i++) {
      const t = removed[i]!;
      closed.push(t.paperId);
      this.removeLoaded(t.paperId);
      if (this._activeId === t.paperId) activeClosed = true;
      this.pushClosed({
        paperId: t.paperId,
        index: idx + 1 + i,
        assistantOpen: t.assistantOpen,
        sideTab: t.sideTab,
        snapshot: t.snapshot,
      });
    }
    let evicted: string[] = [];
    if (activeClosed) {
      this._activeId = paperId;
      evicted = this.touchLoaded(paperId);
    }
    return { closed, nextActive: this._activeId, evicted };
  }

  /** reopen restores the most recently closed tab that still exists in the library. */
  reopen(exists: (id: string) => boolean = () => true): ReopenResult | null {
    while (this._closed.length > 0) {
      const entry = this._closed.pop()!;
      if (!exists(entry.paperId) || this.has(entry.paperId)) continue;
      const at = Math.max(0, Math.min(entry.index, this._tabs.length));
      this._tabs.splice(at, 0, {
        paperId: entry.paperId,
        assistantOpen: entry.assistantOpen,
        sideTab: entry.sideTab,
        snapshot: entry.snapshot,
      });
      this._activeId = entry.paperId;
      const evicted = this.touchLoaded(entry.paperId);
      return { paperId: entry.paperId, evicted };
    }
    return null;
  }

  /** move reorders paperId to toIndex (clamped to valid paper tab indices). */
  move(paperId: string, toIndex: number): boolean {
    const from = this.indexOf(paperId);
    if (from < 0) return false;
    const to = Math.max(0, Math.min(toIndex, this._tabs.length - 1));
    if (from === to) return false;
    const [tab] = this._tabs.splice(from, 1);
    this._tabs.splice(to, 0, tab!);
    return true;
  }

  /** step cycles to the next (+1) or previous (-1) tab across [Home, ...paperTabs]. */
  step(dir: 1 | -1): ActivateResult {
    const all: (string | null)[] = [null, ...this._tabs.map((t) => t.paperId)];
    if (all.length <= 1) return { changed: false, evicted: [] };
    const cur = all.indexOf(this._activeId);
    const next = all[(cur + dir + all.length) % all.length]!;
    return this.activate(next);
  }

  /**
   * activateByNumber jumps to the 1-based visual tab (⌘1…⌘9):
   * 1 = Home, 2..8 = paper tabs 0..6, 9 = rightmost tab (or Home if none).
   * Returns null if there is no tab at that slot.
   */
  activateByNumber(n: number): ActivateResult | null {
    if (!Number.isInteger(n) || n < 1 || n > 9) return null;
    if (n === 1) return this.activate(null);
    if (n === 9) {
      const last = this._tabs[this._tabs.length - 1]?.paperId ?? null;
      return this.activate(last);
    }
    const target = this._tabs[n - 2];
    if (!target) return null;
    return this.activate(target.paperId);
  }

  /** setAssistant records a tab's explicit assistant open/closed preference. */
  setAssistant(paperId: string, open: boolean) {
    const tab = this.get(paperId);
    if (tab) tab.assistantOpen = open;
  }

  /** setSideTab records which right-panel tab ("assistant" or "notes") a paper tab is on. */
  setSideTab(paperId: string, sideTab: SideTab) {
    const tab = this.get(paperId);
    if (tab) tab.sideTab = sideTab;
  }

  /** setSnapshot saves lightweight UI state for a tab across LRU eviction. */
  setSnapshot(paperId: string, snapshot: TabSnapshot) {
    const tab = this.get(paperId);
    if (tab) tab.snapshot = snapshot;
  }

  /**
   * removePaper permanently drops a deleted paper from open tabs, loaded LRU,
   * and closed-tab history (it cannot be reopened with ⌘⇧T).
   */
  removePaper(paperId: string): PruneResult {
    return this.prune((id) => id !== paperId);
  }

  /**
   * prune removes all tabs and closed-history entries whose papers no longer exist.
   * If the active tab is removed, switches to the nearest surviving neighbour or Home.
   */
  prune(exists: (id: string) => boolean): PruneResult {
    this._closed = this._closed.filter((c) => exists(c.paperId));
    const removed: string[] = [];
    const oldActive = this._activeId;
    const oldActiveIdx = oldActive === null ? -1 : this.indexOf(oldActive);
    const kept: PaperTab[] = [];
    let activeRemoved = false;
    let survivedBefore = 0;

    for (let i = 0; i < this._tabs.length; i++) {
      const t = this._tabs[i]!;
      if (exists(t.paperId)) {
        if (oldActiveIdx >= 0 && i < oldActiveIdx) survivedBefore++;
        kept.push(t);
      } else {
        removed.push(t.paperId);
        this.removeLoaded(t.paperId);
        if (t.paperId === oldActive) activeRemoved = true;
      }
    }
    this._tabs = kept;

    let evicted: string[] = [];
    if (activeRemoved) {
      // Pick the first surviving tab originally to the right of the removed
      // active tab, else the one to its left, else Home.
      const nextActive = kept[survivedBefore]?.paperId ?? kept[survivedBefore - 1]?.paperId ?? null;
      this._activeId = nextActive;
      if (nextActive !== null) evicted = this.touchLoaded(nextActive);
    }

    return {
      removed,
      activeChanged: this._activeId !== oldActive,
      evicted,
    };
  }

  /** restore hydrates tab order, homeView, and active tab from persisted state,
   * pruning missing papers. Only the active tab (if a paper) is marked loaded;
   * all others stay lazy. */
  restore(persisted: PersistedTabs, exists: (id: string) => boolean) {
    this._tabs = [];
    this._loaded = [];
    this._closed = [];
    this._homeView = isHomeView(persisted.homeView) ? persisted.homeView : "library";
    for (const id of persisted.tabs) {
      if (!exists(id) || this.has(id)) continue;
      const tab: PaperTab = { paperId: id };
      const assistantOpen = persisted.assistant?.[id];
      if (assistantOpen !== undefined) tab.assistantOpen = assistantOpen;
      const st = persisted.sideTab?.[id];
      if (st !== undefined) tab.sideTab = st;
      this._tabs.push(tab);
    }
    this._activeId = persisted.active !== null && this.has(persisted.active) ? persisted.active : null;
    if (this._activeId !== null) {
      this._loaded = [this._activeId];
    }
  }

  /** toPersisted produces the JSON-serializable state for localStorage. */
  toPersisted(): PersistedTabs {
    const assistant: Record<string, boolean> = {};
    const sideTab: Record<string, SideTab> = {};
    for (const t of this._tabs) {
      if (t.assistantOpen !== undefined) assistant[t.paperId] = t.assistantOpen;
      if (t.sideTab !== undefined) sideTab[t.paperId] = t.sideTab;
    }
    const out: PersistedTabs = {
      tabs: this._tabs.map((t) => t.paperId),
      active: this._activeId,
      homeView: this._homeView,
    };
    if (Object.keys(assistant).length > 0) out.assistant = assistant;
    if (Object.keys(sideTab).length > 0) out.sideTab = sideTab;
    return out;
  }

  /** save persists the current tab list, order, and active tab into storage. */
  save(store: KeyValue | null | undefined) {
    try {
      store?.setItem(TABS_STORAGE_KEY, JSON.stringify(this.toPersisted()));
    } catch {
      // Storage full or unavailable.
    }
  }

  /** touchLoaded moves paperId to most-recently-used and evicts oldest background tabs over maxLoaded. */
  private touchLoaded(paperId: string): string[] {
    this.removeLoaded(paperId);
    this._loaded.push(paperId);
    const evicted: string[] = [];
    while (this._loaded.length > this.maxLoaded) {
      // Never evict the currently active tab.
      const idx = this._loaded.findIndex((id) => id !== this._activeId);
      if (idx < 0) break;
      const [victim] = this._loaded.splice(idx, 1);
      if (victim) evicted.push(victim);
    }
    return evicted;
  }

  private removeLoaded(paperId: string) {
    const i = this._loaded.indexOf(paperId);
    if (i >= 0) this._loaded.splice(i, 1);
  }

  private pushClosed(entry: ClosedTab) {
    // Keep only the latest entry per paperId in the reopen stack.
    this._closed = this._closed.filter((c) => c.paperId !== entry.paperId);
    this._closed.push(entry);
    if (this._closed.length > MAX_CLOSED_HISTORY) {
      this._closed.splice(0, this._closed.length - MAX_CLOSED_HISTORY);
    }
  }
}

// --------------------------------------------------------- titlebar layout

/** isTabStripOverflowing reports whether the horizontal tab strip exceeds its
 * visible width by more than tolerance (sub-pixel rounding). */
export function isTabStripOverflowing(scrollWidth: number, clientWidth: number, tolerance = 1): boolean {
  return clientWidth > 0 && scrollWidth > clientWidth + tolerance;
}

/** tabDropTargetIndex calculates the destination array index when dragging a
 * tab from fromIdx and dropping it before or after targetIdx. */
export function tabDropTargetIndex(fromIdx: number, targetIdx: number, before: boolean): number {
  let dest = before ? targetIdx : targetIdx + 1;
  if (fromIdx < dest) dest--;
  return dest;
}
