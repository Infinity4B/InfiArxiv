// Library page: full-metadata table view with virtual scrolling, multi-faceted
// filtering, sorting, column visibility persistence, multi-selection batch
// actions, right-side detail panel, BibTeX copy, metadata editing, and arXiv
// ID detection/refresh.

import * as pdfjs from "pdfjs-dist";
import { fileManagerName, formatShortcut, revealInFileManager } from "./platform";
import {
  CategoryList,
  addTagToPaper,
  batchCategoryMenuItems,
  categories,
  createQuickTagInput,
  dragPapers,
  editTagsMany,
  emptyText,
  libraryView,
  paperMenuItems,
  removeTagFromPaper,
  setLibraryView,
  starMany,
  tagChip,
  tagColors,
  tagDot,
  toggleFilterTag,
} from "./categories";
import { openLayer } from "./keys";
import {
  ALL_COLUMNS,
  COLUMN_MAX_WIDTH,
  DEFAULT_COLUMNS,
  autoFitColumnWidth,
  clampColumnWidth,
  clampTagsPaneWidth,
  columnCellStyle,
  columnWidthVar,
  columnWidthVars,
  commitColumnWidth,
  effectiveTitleWidth,
  titleFills,
  TITLE_GROW_VAR,
  extractArxivId,
  filterLibraryPapers,
  formatBibTeX,
  isLocalPaper,
  loadColumnWidths,
  loadTagsPane,
  loadVisibleColumns,
  paperYear,
  readingStatus,
  readingStatusLabel,
  resolvedColumnWidth,
  saveColumnWidths,
  saveTagsPane,
  saveVisibleColumns,
  sortLibraryPapers,
  tableMinWidthExpr,
  virtualRange,
  type ColumnDef,
  type ColumnKey,
  type ColumnWidths,
  type DetectedArxiv,
  type ReadingFilter,
  type SortDir,
  type TagsPaneState,
  type TranslationFilter,
} from "./librarytable";
import { listAction } from "./listnav";
import { LibraryService, type LibraryPaper, type Paper } from "./mygo";
import { renamePaper } from "./prompt";
import { popupMenu, type MenuItem } from "./reader";
import { evaluateLibrarySearch, type LibrarySearchFallback } from "./searchfallback";
import {
  anchorAt,
  clearSelection,
  dragTargets,
  emptySelection,
  orderedSelection,
  pruneSelection,
  rangeSelect,
  selectAll,
  shiftMoveTarget,
  toggleSelect,
  type SelectionState,
} from "./selection";
import { busyPapers, isActive, languageNames, languageTag, noteTexts, paperById, paperURL, papers, readingProgress, settings, tasks, upsertPaper } from "./state";
import { texNode, texPlain } from "./texmeta";
import { clear, errorMessage, h, icon, iconButton, isIME, modal, relTime, run, setStyle, setText, shortAuthors, toast } from "./ui";

const ROW_HEIGHT = 44;
const OVERSCAN = 10;

export interface LibraryPageHost {
  openPaper: (id: string) => void;
  openPaperNotes?: (id: string) => void;
  openPaperAnnotations?: (id: string) => void;
  openPaperInBackground?: (id: string) => void;
  openManyInBackground?: (ids: string[]) => void;
  isPaperInTab?: (id: string) => boolean;
  openDiscover?: () => void;
  searchDiscover?: (query: string) => void;
  searchAuthor: (author: string) => void;
  searchCategory: (cat: string) => void;
  translateMany: (ps: readonly LibraryPaper[]) => void;
  deleteMany: (ps: readonly LibraryPaper[]) => Promise<void>;
  importPDFs: () => Promise<boolean>;
  homeSwitch?: HTMLElement;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return "—";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  if (m) return m[1]!;
  return iso;
}

function formatDateTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export class LibraryPage {
  readonly el: HTMLElement;

  // Filter & table state
  private query = "";
  private reading: ReadingFilter = "all";
  private translation: TranslationFilter = "all";
  private sortCol: ColumnKey = "addedAt";
  private sortDir: SortDir = "desc";
  private visibleCols: ColumnKey[] = loadVisibleColumns(globalThis.localStorage);
  private colWidths: ColumnWidths = loadColumnWidths(globalThis.localStorage);
  private tagsPaneState: TagsPaneState = loadTagsPane(globalThis.localStorage);
  private categoryList = new CategoryList();

  // Derived list & selection state
  private filtered: LibraryPaper[] = [];
  private searchFallback: LibrarySearchFallback | null = null;
  private selection: SelectionState = emptySelection;
  private selectionLayer: (() => void) | null = null;
  private closePopover: (() => void) | null = null;
  private popoverAnchor: HTMLElement | null = null;
  private detailId: string | null = null;
  private lastBusy = "";
  private scrollTop = 0;

  // Virtual list bookkeeping
  private lastStart = -1;
  private lastEnd = -1;
  private renderedRows = new Map<string, HTMLElement>();
  private renderedKey = "";
  private attached = false;

  // DOM references
  private tagsPaneToggle: HTMLButtonElement;
  private tagsPane: HTMLElement;
  private tagsResizer: HTMLElement;
  private bodyEl: HTMLElement;
  private searchInput: HTMLInputElement;
  private starBtn: HTMLButtonElement;
  private readingSel: HTMLSelectElement;
  private trSel: HTMLSelectElement;
  private tagFilterBtn: HTMLButtonElement;
  private colPickerBtn: HTMLButtonElement;
  private countEl: HTMLElement;
  private activeFiltersEl: HTMLElement;
  private batchBarEl: HTMLElement;
  private tablePane: HTMLElement;
  private tableScroll: HTMLElement;
  private tableInner: HTMLElement;
  private thead: HTMLElement;
  private vbody: HTMLElement;
  private vslice: HTMLElement;
  private discoverFootEl: HTMLElement;
  private emptyEl: HTMLElement;
  private detailPane: HTMLElement;
  private ro: ResizeObserver | null = null;
  private resizingCol = false;

  constructor(private host: LibraryPageHost) {
    this.tagsPaneToggle = h(
      "button.icon-btn.lp-tags-toggle",
      {
        type: "button",
        title: "隐藏标签栏",
        "aria-label": "切换标签栏",
        onclick: () => this.toggleTagsPane(),
      },
      icon("sidebar", 15),
    );
    this.searchInput = h("input.lp-search-input", {
      type: "search",
      placeholder: "搜索标题、作者、摘要、arXiv 编号…",
      "aria-label": "筛选文献库",
      oninput: () => {
        this.query = this.searchInput.value;
        this.rebuild();
      },
      onkeydown: (e: KeyboardEvent) => {
        if (isIME(e)) return;
        if (e.key === "Enter") {
          if (this.submitSearch()) e.preventDefault();
          return;
        }
        if (e.key !== "ArrowDown") return;
        const first = this.filtered[0];
        if (!first) return;
        e.preventDefault();
        this.detailId = first.id;
        this.setSelection(anchorAt(first.id));
        this.scrollRowIntoView(0);
        this.syncRowHighlights();
        this.renderDetail();
        this.tableScroll.focus({ preventScroll: true });
      },
    });
    this.starBtn = h(
      "button.lp-filter-btn",
      {
        type: "button",
        title: "只看星标论文",
        onclick: () => setLibraryView({ starred: !libraryView.value.starred }),
      },
      icon("star", 14),
      "星标",
    );
    this.readingSel = h(
      "select.lp-select",
      {
        "aria-label": "阅读状态",
        onchange: () => {
          this.reading = this.readingSel.value as ReadingFilter;
          this.rebuild();
        },
      },
      h("option", { value: "all" }, "全部状态"),
      h("option", { value: "unread" }, "未读"),
      h("option", { value: "reading" }, "在读"),
      h("option", { value: "finished" }, "读完"),
    );
    this.trSel = h(
      "select.lp-select",
      {
        "aria-label": "译文状态",
        onchange: () => {
          this.translation = this.trSel.value as TranslationFilter;
          this.rebuild();
        },
      },
      h("option", { value: "all" }, "全部译文"),
      h("option", { value: "yes" }, "有译文"),
      h("option", { value: "no" }, "无译文"),
    );
    this.tagFilterBtn = h(
      "button.lp-filter-btn",
      {
        type: "button",
        title: "按标签筛选",
        onclick: (e: MouseEvent) => this.openTagFilterPopover(e.currentTarget as HTMLElement),
      },
      icon("tag", 14),
      h("span", "标签"),
    );
    this.colPickerBtn = h(
      "button.lp-filter-btn",
      {
        type: "button",
        title: "选择显示的列",
        onclick: (e: MouseEvent) => this.openColumnPopover(e.currentTarget as HTMLElement),
      },
      icon("columns", 14),
      "列",
    );
    this.countEl = h("span.lp-count.muted.small");
    this.activeFiltersEl = h("div.lp-active-filters", { hidden: true });
    this.batchBarEl = h("div.lp-batch-bar", { hidden: true });

    this.thead = h("div.lp-thead", { role: "row" });
    this.vslice = h("div.lp-vslice");
    this.vbody = h("div.lp-vbody", this.vslice);
    this.discoverFootEl = h("div.lp-discover-foot", { hidden: true });
    this.emptyEl = h("div.lp-empty", { hidden: true });
    this.tableInner = h("div.lp-table-inner", this.thead, this.vbody, this.discoverFootEl, this.emptyEl);
    this.applyColumnWidths();
    this.tableScroll = h("div.lp-table-scroll", { tabindex: 0, role: "grid", "aria-label": "文献库列表" }, this.tableInner);
    this.detailPane = h("aside.lp-detail", { hidden: true });

    this.tagsPane = h("aside.lp-tags-pane", { "aria-label": "标签栏" }, this.categoryList.el);
    this.tagsResizer = this.buildTagsResizer();

    const toolbar = h(
      "div.lp-toolbar",
      h(
        "div.lp-bar-main",
        this.host.homeSwitch ?? null,
        this.tagsPaneToggle,
        h("div.lp-search-box", icon("search", 14), this.searchInput),
        this.tagFilterBtn,
        this.starBtn,
        this.readingSel,
        this.trSel,
        this.colPickerBtn,
        h("div.spacer"),
        this.countEl,
        h("button", { type: "button", onclick: () => void this.host.importPDFs() }, icon("upload", 14), "导入 PDF"),
      ),
      this.activeFiltersEl,
      this.batchBarEl,
    );

    this.tablePane = h("div.lp-table-pane", this.tableScroll);
    this.bodyEl = h("div.lp-body", this.tagsPane, this.tagsResizer, this.tablePane, this.detailPane);
    this.el = h("section.library-page", toolbar, this.bodyEl);
    this.applyTagsPane();

    this.tableScroll.addEventListener("scroll", () => this.onScroll(), { passive: true });
    this.tableScroll.addEventListener("keydown", (e) => this.onTableKey(e));
    this.tableScroll.addEventListener("click", (e) => {
      if (this.selection.ids.size === 0) return;
      if ((e.target as HTMLElement).closest(".lp-row, .lp-th, button, input")) return;
      this.setSelection(clearSelection());
    });

    // Subscriptions
    papers.on(() => {
      if (this.attached) this.rebuild();
    });
    noteTexts.on(() => {
      if (this.attached && this.query.trim()) this.rebuild();
    });
    libraryView.on(() => {
      this.setSelection(clearSelection());
      if (this.attached) this.rebuild();
    });
    categories.on(() => {
      if (this.attached) {
        this.renderActiveFilters();
        this.renderDetail();
      }
    });
    tagColors.on(() => {
      this.renderedRows.clear();
      if (this.attached) {
        this.renderActiveFilters();
        this.renderViewport(true);
        this.renderDetail();
      }
    });
    tasks.on((list) => {
      const b = busyPapers(list);
      if (b !== this.lastBusy) {
        this.lastBusy = b;
        this.renderedRows.clear();
        if (this.attached) this.renderViewport(true);
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => {
        if (!this.attached) return;
        if (!this.resizingCol) this.applyColumnWidths();
        this.updateScrollShadows();
        this.renderViewport(false);
      });
    }
  }

  /** attach mounts the library page into parent (without removing sibling readers)
   * and renders its current state. */
  attach(parent: Element) {
    if (this.el.parentNode !== parent) parent.appendChild(this.el);
    this.el.hidden = false;
    if (!this.attached) {
      this.attached = true;
      this.ro?.observe(this.tableScroll);
    }
    this.rebuild();
    if (this.tableScroll.scrollTop !== this.scrollTop) {
      this.tableScroll.scrollTop = this.scrollTop;
      this.renderViewport(true);
    }
  }

  /** hide saves scroll position, hides the view without detaching sibling
   * readers, and disconnects observers when leaving the view. */
  hide() {
    if (this.el.isConnected && !this.el.hidden) this.scrollTop = this.tableScroll.scrollTop;
    this.el.hidden = true;
    this.closePopover?.();
    this.closePopover = null;
    this.popoverAnchor = null;
    if (this.selectionLayer) {
      const off = this.selectionLayer;
      this.selectionLayer = null;
      off();
    }
    if (this.attached) {
      this.attached = false;
      this.ro?.disconnect();
    }
  }

  /** focusSearch focuses the keyword filter box. */
  focusSearch(select = false) {
    this.searchInput.focus({ preventScroll: true });
    if (select) this.searchInput.select();
  }

  /** selectPaper highlights a paper and shows its metadata in the detail panel. */
  selectPaper(id: string | null) {
    this.detailId = id;
    if (id) this.setSelection(anchorAt(id));
    this.syncRowHighlights();
    this.renderDetail();
  }

  /** refreshOpenTabs updates the "open in tab" markers on visible rows. */
  refreshOpenTabs() {
    if (this.attached) this.syncRowHighlights();
  }

  /** toggleTagsPane collapses or expands the left tag pane and persists it. */
  toggleTagsPane(open?: boolean) {
    this.tagsPaneState = {
      ...this.tagsPaneState,
      open: open ?? !this.tagsPaneState.open,
    };
    this.applyTagsPane();
    saveTagsPane(globalThis.localStorage, this.tagsPaneState);
  }

  private applyTagsPane() {
    const { open, width } = this.tagsPaneState;
    this.tagsPane.hidden = !open;
    this.tagsResizer.hidden = !open;
    this.tagsPane.style.width = `${width}px`;
    this.tagsPaneToggle.classList.toggle("active", open);
    this.tagsPaneToggle.setAttribute("aria-expanded", String(open));
    this.tagsPaneToggle.title = open ? "隐藏标签栏" : "显示标签栏";
  }

  private buildTagsResizer(): HTMLElement {
    const handle = h("div.resizer.lp-tags-resizer", {
      title: "拖动调整标签栏宽度",
      role: "separator",
      "aria-orientation": "vertical",
      "aria-label": "调整标签栏宽度",
    });
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startW = this.tagsPane.getBoundingClientRect().width;
      document.body.classList.add("resizing");
      handle.classList.add("dragging");
      const move = (ev: PointerEvent) => {
        const detailW = this.detailPane.hidden ? 0 : this.detailPane.offsetWidth;
        const next = clampTagsPaneWidth(startW + (ev.clientX - startX), this.bodyEl.clientWidth, detailW);
        this.tagsPaneState = { ...this.tagsPaneState, width: next };
        this.tagsPane.style.width = `${next}px`;
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointercancel", up);
        handle.removeEventListener("pointerup", up);
        document.body.classList.remove("resizing");
        handle.classList.remove("dragging");
        saveTagsPane(globalThis.localStorage, this.tagsPaneState);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up, { once: true });
      handle.addEventListener("pointercancel", up, { once: true });
    });
    return handle;
  }

  // --------------------------------------------------------------- filtering & sorting

  private activeColDefs(): ColumnDef[] {
    const set = new Set(this.visibleCols);
    return ALL_COLUMNS.filter((c) => set.has(c.key));
  }

  private rebuild() {
    const v = libraryView.value;
    this.starBtn.classList.toggle("active", v.starred);
    this.tagFilterBtn.classList.toggle("active", v.tags.length > 0);
    const tagBtnLabel = this.tagFilterBtn.querySelector("span");
    if (tagBtnLabel) tagBtnLabel.textContent = v.tags.length > 0 ? `标签 (${v.tags.length})` : "标签";

    const filter = {
      query: this.query,
      tags: v.tags,
      tagMode: v.tagMode,
      starred: v.starred,
      reading: this.reading,
      translation: this.translation,
    };
    const filtered = filterLibraryPapers(papers.value, filter, noteTexts.value);
    this.filtered = sortLibraryPapers(filtered, this.sortCol, this.sortDir);
    const fb = evaluateLibrarySearch(papers.value, this.filtered.length, filter, noteTexts.value);
    this.searchFallback = fb;
    const ids = this.filtered.map((p) => p.id);
    this.setSelection(pruneSelection(this.selection, ids));
    if (this.detailId && !paperById(this.detailId)) {
      this.detailId = null;
    }

    const total = papers.value.length;
    const shown = this.filtered.length;
    setText(this.countEl, "textContent", shown === total ? `共 ${total} 篇` : `筛选出 ${shown} / ${total} 篇`);

    this.renderActiveFilters();
    this.renderBatchBar();
    this.renderHeader();
    this.renderedRows.clear();
    this.lastStart = -1;
    this.lastEnd = -1;
    this.vbody.style.height = `${this.filtered.length * ROW_HEIGHT}px`;
    this.renderDiscoverFooter(fb);
    this.emptyEl.hidden = this.filtered.length > 0;
    if (this.filtered.length === 0) {
      this.renderEmptyState(fb);
    }
    this.renderViewport(true);
    this.renderDetail();
  }

  private renderDiscoverFooter(fb: LibrarySearchFallback) {
    const show = fb.kind === "has-results" && fb.showDiscover && !!this.host.searchDiscover;
    this.discoverFootEl.hidden = !show;
    if (!show) {
      clear(this.discoverFootEl);
      return;
    }
    const label =
      fb.discoverKind === "arxiv" ? `在 arXiv 上检索 arXiv:${fb.discoverQuery}` : `在 arXiv 上搜索 “${fb.discoverQuery}”`;
    clear(
      this.discoverFootEl,
      h(
        "button.link.lp-discover-link",
        {
          type: "button",
          title: label,
          onclick: () => this.host.searchDiscover?.(fb.discoverQuery),
        },
        icon("compass", 13),
        h("span.lp-discover-label", label),
      ),
    );
  }

  private renderEmptyState(fb: LibrarySearchFallback) {
    if (fb.kind === "no-results") {
      const btnLabel =
        fb.discoverKind === "arxiv" ? `在发现中检索 arXiv:${fb.discoverQuery}` : `在发现中搜索 “${fb.discoverQuery}”`;
      clear(
        this.emptyEl,
        h(
          "div.lp-empty-box",
          h("p.lp-empty-msg", `文献库里没有与 “${fb.query}” 匹配的论文`),
          h(
            "div.lp-empty-actions",
            fb.showDiscover && this.host.searchDiscover
              ? h(
                  "button.primary.lp-discover-btn",
                  { type: "button", title: btnLabel, onclick: () => this.host.searchDiscover?.(fb.discoverQuery) },
                  icon("compass", 14),
                  h("span.lp-discover-label", btnLabel),
                )
              : null,
            fb.hasFacetFilters
              ? h("button", { type: "button", onclick: () => this.clearAllFilters() }, "清除全部筛选")
              : null,
          ),
          fb.showDiscover && this.host.searchDiscover ? h("p.small.muted", `按 ${formatShortcut({ key: "Enter" })} 直接前往发现页搜索`) : null,
        ),
      );
      return;
    }

    if (fb.kind === "blocked-by-filters") {
      const btnLabel =
        fb.discoverKind === "arxiv" ? `在发现中检索 arXiv:${fb.discoverQuery}` : `在发现中搜索 “${fb.discoverQuery}”`;
      clear(
        this.emptyEl,
        h(
          "div.lp-empty-box",
          h("p.lp-empty-msg", `当前筛选下没有与 “${fb.query}” 匹配的论文，在全部论文中有 ${fb.unfilteredMatches} 篇匹配`),
          h(
            "div.lp-empty-actions",
            h("button.primary", { type: "button", onclick: () => this.clearFacetFilters() }, "清除筛选"),
            fb.showDiscover && this.host.searchDiscover
              ? h(
                  "button.lp-discover-btn",
                  { type: "button", title: btnLabel, onclick: () => this.host.searchDiscover?.(fb.discoverQuery) },
                  icon("compass", 14),
                  h("span.lp-discover-label", btnLabel),
                )
              : null,
          ),
          h("p.small.muted", `按 ${formatShortcut({ key: "Enter" })} 清除筛选查看匹配论文`),
        ),
      );
      return;
    }

    const tagHint = emptyText();
    clear(
      this.emptyEl,
      fb.kind === "empty-library"
        ? h(
            "div.lp-empty-box",
            h("p", "文献库还是空的。"),
            h(
              "div.lp-empty-actions",
              h("button.primary", { type: "button", onclick: () => void this.host.importPDFs() }, icon("upload", 14), "导入 PDF…"),
              this.host.openDiscover
                ? h("button", { type: "button", onclick: () => this.host.openDiscover?.() }, icon("compass", 14), "搜索 arXiv")
                : null,
            ),
            h("p.small.muted", "也可以把 PDF 拖进窗口。"),
          )
        : h(
            "div.lp-empty-box",
            h("p", tagHint ?? "没有符合筛选条件的论文。"),
            h("button", { type: "button", onclick: () => this.clearAllFilters() }, "清除筛选"),
          ),
    );
  }

  private submitSearch(): boolean {
    const act = this.searchFallback?.enterAction;
    if (!act || act.kind === "none") return false;
    if (act.kind === "clear-filters") {
      this.clearFacetFilters();
      return true;
    }
    if (this.host.searchDiscover) {
      this.host.searchDiscover(act.query);
      return true;
    }
    return false;
  }

  private clearFacetFilters() {
    this.reading = "all";
    this.readingSel.value = "all";
    this.translation = "all";
    this.trSel.value = "all";
    setLibraryView({ tags: [], starred: false });
    this.rebuild();
  }

  private hasAnyFilter(): boolean {
    const v = libraryView.value;
    return !!(this.query.trim() || v.tags.length > 0 || v.starred || this.reading !== "all" || this.translation !== "all");
  }

  private clearAllFilters() {
    this.query = "";
    this.searchInput.value = "";
    this.reading = "all";
    this.readingSel.value = "all";
    this.translation = "all";
    this.trSel.value = "all";
    setLibraryView({ tags: [], starred: false });
    this.rebuild();
  }

  private renderActiveFilters() {
    const v = libraryView.value;
    const any = this.hasAnyFilter();
    this.activeFiltersEl.hidden = !any;
    if (!any) {
      clear(this.activeFiltersEl);
      return;
    }
    const modeSwitch =
      v.tags.length >= 2
        ? h(
            "div.segmented.lp-mode-seg",
            h(
              "button.seg",
              {
                type: "button",
                class: v.tagMode === "all" ? "active" : "",
                onclick: () => setLibraryView({ tagMode: "all" }),
              },
              "满足全部",
            ),
            h(
              "button.seg",
              {
                type: "button",
                class: v.tagMode === "any" ? "active" : "",
                onclick: () => setLibraryView({ tagMode: "any" }),
              },
              "满足任一",
            ),
          )
        : null;
    clear(
      this.activeFiltersEl,
      v.tags.map((t) =>
        tagChip(t, {
          active: true,
          onRemove: () => setLibraryView({ tags: v.tags.filter((x) => x !== t) }),
        }),
      ),
      modeSwitch,
      h("button.link.small", { type: "button", onclick: () => this.clearAllFilters() }, "清除全部筛选"),
    );
  }

  // ------------------------------------------------------------- batch bar

  private selectedPapers(): LibraryPaper[] {
    if (this.selection.ids.size === 0) return [];
    const ids = this.filtered.map((p) => p.id);
    return orderedSelection(this.selection, ids)
      .map((id) => paperById(id))
      .filter((p): p is LibraryPaper => !!p);
  }

  private setSelection(next: SelectionState) {
    if (next === this.selection) return;
    this.selection = next;
    const n = this.selection.ids.size;
    if (n > 0 && !this.selectionLayer) {
      this.selectionLayer = openLayer(this.tableScroll, () => this.setSelection(clearSelection()));
    } else if (n === 0 && this.selectionLayer) {
      const off = this.selectionLayer;
      this.selectionLayer = null;
      off();
    }
    this.renderBatchBar();
    this.syncRowHighlights();
  }

  private renderBatchBar() {
    const sel = this.selectedPapers();
    const show = sel.length > 1;
    this.batchBarEl.hidden = !show;
    if (!show) {
      clear(this.batchBarEl);
      return;
    }
    const allStarred = sel.every((p) => p.starred);
    const targetName = languageNames[settings.value?.translation.targetLanguage ?? ""] ?? "译文";
    clear(
      this.batchBarEl,
      h("strong.lp-batch-count", `已选 ${sel.length} 篇论文`),
      h("button", { type: "button", onclick: () => this.host.translateMany(sel) }, icon("languages", 14), `翻译为${targetName}`),
      h("button", { type: "button", onclick: () => editTagsMany(sel) }, icon("tag", 14), "标签"),
      h("button", { type: "button", onclick: () => void starMany(sel, !allStarred) }, icon("star", 14), allStarred ? "取消星标" : "加星标"),
      h("button.danger", { type: "button", onclick: () => void this.host.deleteMany(sel) }, icon("trash", 14), "删除"),
      h("div.spacer"),
      h("button.link.small", { type: "button", onclick: () => this.setSelection(clearSelection()) }, "取消选择"),
    );
  }

  // ------------------------------------------------------------- table header & virtual body

  private renderHeader() {
    const cols = this.activeColDefs();
    this.tableInner.style.minWidth = tableMinWidthExpr(cols);
    this.applyColumnWidths();
    const key = `${this.visibleCols.join(",")}|${this.sortCol}|${this.sortDir}`;
    if (key === this.renderedKey && this.thead.childElementCount === cols.length) return;
    this.renderedKey = key;

    clear(
      this.thead,
      cols.map((c) => {
        const active = this.sortCol === c.key;
        const arrow = active ? (this.sortDir === "asc" ? " ▲" : " ▼") : "";
        const th = h(
          "div.lp-th",
          {
            role: "columnheader",
            class: `lp-col-${c.key}${active ? " sorted" : ""}`,
            style: this.colStyle(c),
            "aria-sort": active ? (this.sortDir === "asc" ? "ascending" : "descending") : "none",
          },
          h(
            "button.lp-th-btn",
            {
              type: "button",
              onclick: () => this.toggleSort(c),
            },
            h("span.lp-th-label", c.label),
            arrow ? h("span.lp-sort-arrow", arrow) : null,
          ),
        );
        th.appendChild(this.buildColResizer(c, th));
        return th;
      }),
    );
  }

  private colStyle(c: ColumnDef): Record<string, string> {
    return columnCellStyle(c);
  }

  private applyColumnWidths() {
    const cols = this.activeColDefs();
    const avail = this.tableScroll?.clientWidth ?? 0;
    setStyle(this.tableInner, columnWidthVars(this.colWidths, cols, avail));
    for (const handle of this.thead.querySelectorAll<HTMLElement>(".lp-col-resizer")) {
      const key = handle.dataset.col as ColumnKey | undefined;
      if (!key) continue;
      const w = key === "title" && avail > 0 ? effectiveTitleWidth(cols, this.colWidths, avail) : resolvedColumnWidth(key, this.colWidths);
      handle.setAttribute("aria-valuenow", String(w));
    }
    this.updateScrollShadows();
  }

  private updateScrollShadows() {
    if (!this.tableScroll || !this.tablePane) return;
    const maxScroll = this.tableScroll.scrollWidth - this.tableScroll.clientWidth;
    const canLeft = maxScroll > 1 && this.tableScroll.scrollLeft > 1;
    const canRight = maxScroll > 1 && this.tableScroll.scrollLeft < maxScroll - 1;
    this.tablePane.classList.toggle("scroll-left", canLeft);
    this.tablePane.classList.toggle("scroll-right", canRight);
  }

  private setColumnWidth(key: ColumnKey, width: number, handle: HTMLElement | null, persist: boolean) {
    const next = clampColumnWidth(key, width);
    this.colWidths = { ...this.colWidths, [key]: next };
    this.tableInner.style.setProperty(columnWidthVar(key), `${next}px`);
    if (key === "title") this.tableInner.style.setProperty(TITLE_GROW_VAR, "0");
    const target = handle ?? this.thead.querySelector<HTMLElement>(`.lp-col-resizer[data-col="${key}"]`);
    if (target) target.setAttribute("aria-valuenow", String(next));
    if (persist) saveColumnWidths(globalThis.localStorage, this.colWidths);
    this.updateScrollShadows();
  }

  private commitResizedColumn(
    key: ColumnKey,
    width: number,
    savedTitleBefore: number | undefined,
    handle: HTMLElement | null,
  ) {
    this.colWidths = commitColumnWidth(this.colWidths, key, width, savedTitleBefore);
    saveColumnWidths(globalThis.localStorage, this.colWidths);
    if (key === "title") {
      const next = this.colWidths.title!;
      this.tableInner.style.setProperty(columnWidthVar("title"), `${next}px`);
      this.tableInner.style.setProperty(TITLE_GROW_VAR, "0");
      const target = handle ?? this.thead.querySelector<HTMLElement>('.lp-col-resizer[data-col="title"]');
      if (target) target.setAttribute("aria-valuenow", String(next));
      this.updateScrollShadows();
    } else {
      this.applyColumnWidths();
    }
  }

  /** freezeTitle gives the title column, while it takes the spare width, a
   * width of its own: the one it is shown at, so nothing moves. Done as a
   * resize starts, so the edge being dragged follows the pointer. */
  private freezeTitle() {
    const th = this.thead.querySelector<HTMLElement>(".lp-th.lp-col-title");
    const w = th ? Math.round(th.getBoundingClientRect().width) : 0;
    if (w > 0 && (titleFills(this.colWidths) || w !== resolvedColumnWidth("title", this.colWidths))) {
      this.setColumnWidth("title", w, null, false);
    }
  }

  private resetColumnWidths() {
    this.colWidths = {};
    saveColumnWidths(globalThis.localStorage, this.colWidths);
    this.applyColumnWidths();
  }

  private autoFitColumn(c: ColumnDef, th: HTMLElement, handle: HTMLElement) {
    const savedTitleBefore = this.colWidths.title;
    const measured: number[] = [];
    const thBtn = th.querySelector<HTMLElement>(".lp-th-btn");
    if (thBtn) measured.push(measureIntrinsicWidth(thBtn));
    const cells = this.vslice.querySelectorAll<HTMLElement>(`.lp-td.lp-col-${c.key}`);
    for (const cell of cells) {
      measured.push(measureIntrinsicWidth(cell));
    }
    const next = autoFitColumnWidth(c, measured);
    this.commitResizedColumn(c.key, next, savedTitleBefore, handle);
  }

  private buildColResizer(c: ColumnDef, th: HTMLElement): HTMLElement {
    const handle = h("div.lp-col-resizer", {
      role: "separator",
      tabindex: 0,
      draggable: "false",
      title: "拖动调整列宽，双击自适应",
      dataset: { col: c.key },
      "aria-orientation": "vertical",
      "aria-label": `调整「${c.label}」列宽`,
      "aria-valuemin": String(c.minWidth),
      "aria-valuemax": String(COLUMN_MAX_WIDTH),
      "aria-valuenow": String(resolvedColumnWidth(c, this.colWidths)),
    });
    handle.addEventListener("dragstart", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    handle.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    handle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    handle.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.autoFitColumn(c, th, handle);
    });
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic PointerEvents may not have an active pointer to capture.
      }
      const startX = e.clientX;
      const rectW = th.getBoundingClientRect().width;
      const startW = rectW > 0 ? Math.round(rectW) : resolvedColumnWidth(c, this.colWidths);
      const savedTitleBefore = this.colWidths.title;
      let moved = false;
      let currentW = startW;
      this.resizingCol = true;
      document.body.classList.add("resizing");
      handle.classList.add("dragging");
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        const dx = ev.clientX - startX;
        if (!moved && dx === 0) return;
        if (!moved) this.freezeTitle();
        moved = true;
        const next = clampColumnWidth(c, startW + dx);
        if (next === currentW) return;
        currentW = next;
        this.setColumnWidth(c.key, next, handle, false);
      };
      const up = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        try {
          if (handle.hasPointerCapture(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
        } catch {
          // Ignore when pointer capture was not acquired.
        }
        this.resizingCol = false;
        document.body.classList.remove("resizing");
        handle.classList.remove("dragging");
        if (moved) {
          this.commitResizedColumn(c.key, currentW, savedTitleBefore, handle);
        }
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    });
    handle.addEventListener("keydown", (e) => {
      if (isIME(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 32 : 8;
      const delta = e.key === "ArrowLeft" ? -step : step;
      const savedTitleBefore = this.colWidths.title;
      const rectW = Math.round(th.getBoundingClientRect().width);
      const base = c.key === "title" && rectW > 0 ? rectW : resolvedColumnWidth(c, this.colWidths);
      const next = clampColumnWidth(c, base + delta);
      this.commitResizedColumn(c.key, next, savedTitleBefore, handle);
    });
    return handle;
  }

  private toggleSort(c: ColumnDef) {
    if (this.sortCol === c.key) {
      this.sortDir = this.sortDir === "asc" ? "desc" : "asc";
    } else {
      this.sortCol = c.key;
      this.sortDir = c.defaultDir;
    }
    this.rebuild();
  }

  private onScroll() {
    this.scrollTop = this.tableScroll.scrollTop;
    this.updateScrollShadows();
    this.renderViewport(false);
  }

  private renderViewport(force: boolean) {
    const headerH = this.thead.offsetHeight || 36;
    const viewportH = Math.max(200, this.tableScroll.clientHeight - headerH);
    const range = virtualRange(this.tableScroll.scrollTop, viewportH, this.filtered.length, ROW_HEIGHT, OVERSCAN);
    if (!force && range.start === this.lastStart && range.end === this.lastEnd) return;
    this.lastStart = range.start;
    this.lastEnd = range.end;
    this.vslice.style.transform = `translate3d(0, ${range.offsetY}px, 0)`;

    const cols = this.activeColDefs();
    const activeSet = new Set(tasks.value.filter(isActive).map((t) => t.paperId));
    const needed = new Set<string>();
    const frag = document.createDocumentFragment();
    for (let i = range.start; i < range.end; i++) {
      const p = this.filtered[i]!;
      needed.add(p.id);
      let row = this.renderedRows.get(p.id);
      if (!row) {
        row = this.buildRow(p, cols, activeSet);
        this.renderedRows.set(p.id, row);
      }
      this.applyRowState(row, p.id);
      frag.appendChild(row);
    }
    // Evict rows that scrolled far outside the active window to bound memory.
    if (this.renderedRows.size > (range.end - range.start) * 3 + 40) {
      for (const id of this.renderedRows.keys()) {
        if (!needed.has(id)) this.renderedRows.delete(id);
      }
    }
    this.vslice.replaceChildren(frag);
  }

  private applyRowState(row: HTMLElement, id: string) {
    const sel = this.selection.ids.has(id);
    const cur = this.detailId === id;
    const inTab = !!this.host.isPaperInTab?.(id);
    row.classList.toggle("selected", sel);
    row.classList.toggle("active", cur);
    row.classList.toggle("in-tab", inTab);
    const pill = row.querySelector<HTMLElement>(".lp-tab-pill");
    if (pill) pill.hidden = !inTab;
    row.setAttribute("aria-selected", String(sel || cur));
  }

  private syncRowHighlights() {
    for (const row of this.vslice.children) {
      const el = row as HTMLElement;
      const id = el.dataset.id;
      if (id) this.applyRowState(el, id);
    }
  }

  private buildRow(p: LibraryPaper, cols: readonly ColumnDef[], activeTasks: ReadonlySet<string>): HTMLElement {
    const row = h(
      "div.lp-row",
      {
        role: "row",
        dataset: { id: p.id },
        draggable: "true",
        ondragstart: (e: DragEvent) => {
          const ids = this.filtered.map((x) => x.id);
          dragPapers(e, dragTargets(this.selection, ids, p.id));
        },
        onmousedown: (e: MouseEvent) => {
          if (e.button === 1) e.preventDefault();
        },
        onauxclick: (e: MouseEvent) => {
          if (e.button !== 1) return;
          e.preventDefault();
          this.host.openPaperInBackground?.(p.id);
        },
        onclick: (e: MouseEvent) => {
          if (e.button !== 0) return;
          this.tableScroll.focus({ preventScroll: true });
          const mod = e.metaKey || e.ctrlKey;
          const ids = this.filtered.map((x) => x.id);
          if (e.shiftKey && !e.altKey) {
            this.setSelection(rangeSelect(this.selection, ids, p.id, this.detailId, mod));
            this.detailId = p.id;
            this.syncRowHighlights();
            this.renderDetail();
            return;
          }
          if (mod && !e.altKey) {
            this.setSelection(toggleSelect(this.selection, p.id));
            this.detailId = p.id;
            this.syncRowHighlights();
            this.renderDetail();
            return;
          }
          this.detailId = p.id;
          this.setSelection(anchorAt(p.id));
          this.syncRowHighlights();
          this.renderDetail();
        },
        ondblclick: () => this.host.openPaper(p.id),
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          const sel = this.selectedPapers();
          if (sel.length > 1 && this.selection.ids.has(p.id)) {
            this.openBatchMenu({ x: e.clientX, y: e.clientY }, sel);
          } else {
            if (this.selection.ids.size > 0 && !this.selection.ids.has(p.id)) this.setSelection(clearSelection());
            this.detailId = p.id;
            this.syncRowHighlights();
            this.renderDetail();
            this.openPaperMenu({ x: e.clientX, y: e.clientY }, p);
          }
        },
      },
      cols.map((c) => this.buildCell(p, c, activeTasks)),
    );
    return row;
  }

  private buildCell(p: LibraryPaper, c: ColumnDef, activeTasks: ReadonlySet<string>): HTMLElement {
    const attrs = { role: "gridcell", class: `lp-td lp-col-${c.key}`, style: this.colStyle(c) };
    switch (c.key) {
      case "title": {
        const star = h(
          "button.lp-star-btn",
          {
            type: "button",
            class: p.starred ? "starred" : "",
            title: p.starred ? "取消星标" : "加星标",
            "aria-label": p.starred ? "取消星标" : "加星标",
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              void run(async () => upsertPaper(await LibraryService.setStarred(p.id, !p.starred)));
            },
          },
          p.starred ? "★" : "☆",
        );
        const openBadge = h("span.lp-tab-pill", { title: "已在标签页中打开", hidden: !this.host.isPaperInTab?.(p.id) }, "已打开");
        return h("div", attrs, star, h("span.lp-cell-title", { title: texPlain(p.title) }, texNode(p.title)), openBadge);
      }
      case "authors": {
        const txt = shortAuthors(p.authors, 2) || (isLocalPaper(p) ? "本地 PDF" : "");
        return h("div", { ...attrs, title: p.authors.join(", ") }, txt ? h("span.lp-ellipsis", txt) : h("span.lp-dash", "—"));
      }
      case "year": {
        const y = paperYear(p);
        return h("div", attrs, y ? h("span.lp-num", y) : h("span.lp-dash", "—"));
      }
      case "arxivId": {
        const id = p.arxivId ? `${p.arxivId}${p.version ?? ""}` : "";
        return h("div", { ...attrs, title: id || undefined }, id ? h("span.lp-mono.lp-ellipsis", id) : h("span.lp-dash", "—"));
      }
      case "categories": {
        const cats = p.categories ?? [];
        if (!cats.length) return h("div", attrs);
        return h(
          "div",
          { ...attrs, title: cats.join(", ") },
          h("div.lp-chip-line", cats.slice(0, 2).map((cat) => h("span.lp-cat-pill", cat)), cats.length > 2 ? h("span.lp-more-pill", `+${cats.length - 2}`) : null),
        );
      }
      case "tags": {
        const ts = p.tags ?? [];
        if (!ts.length) return h("div", attrs);
        return h(
          "div",
          { ...attrs, title: ts.join("、") },
          h(
            "div.lp-chip-line",
            ts.slice(0, 2).map((t) =>
              tagChip(t, {
                compact: true,
                onClick: (e) => {
                  e.stopPropagation();
                  toggleFilterTag(t, e.metaKey || e.ctrlKey);
                },
              }),
            ),
            ts.length > 2 ? h("span.lp-more-pill", `+${ts.length - 2}`) : null,
          ),
        );
      }
      case "addedAt": {
        const t = relTime(p.addedAt);
        return h("div", { ...attrs, title: p.addedAt ? formatDateTime(p.addedAt) : undefined }, t ? h("span.lp-num", t) : h("span.lp-dash", "—"));
      }
      case "openedAt": {
        const t = relTime(p.openedAt);
        if (!t) return h("div", attrs);
        return h("div", { ...attrs, title: formatDateTime(p.openedAt) }, h("span.lp-num", t));
      }
      case "progress": {
        const prog = readingProgress(p);
        const st = readingStatus(p);
        if (prog !== null) {
          const pct = Math.round(prog * 100);
          return h(
            "div",
            { ...attrs, title: `第 ${p.lastPage} / ${p.pages} 页（${readingStatusLabel(st)}）` },
            h(
              "div.lp-prog-cell",
              h("span.lp-num", `${p.lastPage}/${p.pages}`),
              h("div.lp-prog-track", h("div.lp-prog-fill", { class: st, style: { width: `${pct}%` } })),
            ),
          );
        }
        if (p.pages && p.pages > 0) {
          return h("div", { ...attrs, title: `${p.pages} 页（未读）` }, h("span.lp-num.muted", `${p.pages} 页`));
        }
        return h("div", attrs, h("span.lp-dash", "—"));
      }
      case "translations": {
        if (activeTasks.has(p.id)) {
          return h("div", attrs, h("span.tag.busy", "翻译中"));
        }
        if (p.translations.length === 0) return h("div", attrs);
        return h(
          "div",
          attrs,
          h(
            "span.tag.done",
            { title: `已有译文：${p.translations.map((t) => languageNames[t.language] ?? t.language).join("、")}` },
            p.translations.map((t) => languageTag(t.language)).join(" "),
          ),
        );
      }
      case "notes": {
        if (!p.hasNotes) return h("div", attrs);
        return h(
          "div",
          attrs,
          h(
            "button.tag.note-badge",
            {
              type: "button",
              title: "有笔记（点击打开笔记）",
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                if (this.host.openPaperNotes) this.host.openPaperNotes(p.id);
                else this.host.openPaper(p.id);
              },
            },
            icon("note", 11),
          ),
        );
      }
      case "annotations": {
        const count = p.annotationCount ?? 0;
        if (!count) return h("div", attrs);
        return h(
          "div",
          attrs,
          h(
            "button.tag.ann-badge-pill",
            {
              type: "button",
              title: `${count} 条批注（点击查看）`,
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                if (this.host.openPaperAnnotations) this.host.openPaperAnnotations(p.id);
                else if (this.host.openPaperNotes) this.host.openPaperNotes(p.id);
                else this.host.openPaper(p.id);
              },
            },
            icon("highlighter", 11),
            String(count),
          ),
        );
      }
    }
  }

  private onTableKey(e: KeyboardEvent) {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      (e.target instanceof HTMLElement && e.target.closest(".lp-col-resizer")) ||
      document.querySelector(".menu")
    ) return;
    const n = this.filtered.length;
    if (n === 0) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a" && !isIME(e)) {
      e.preventDefault();
      this.setSelection(selectAll(this.selection, this.filtered.map((p) => p.id)));
      return;
    }
    const curIdx = this.detailId ? this.filtered.findIndex((p) => p.id === this.detailId) : -1;
    const shiftTo = shiftMoveTarget(e, curIdx, n);
    if (shiftTo !== undefined) {
      e.preventDefault();
      const target = this.filtered[shiftTo];
      if (target) {
        const fromId = this.selection.ids.size === 0 ? this.detailId : null;
        this.setSelection(rangeSelect(this.selection, this.filtered.map((p) => p.id), target.id, fromId));
        this.detailId = target.id;
        this.scrollRowIntoView(shiftTo);
        this.syncRowHighlights();
        this.renderDetail();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "Enter" && !isIME(e)) {
      const curPaper = this.detailId ? paperById(this.detailId) : undefined;
      if (curPaper && this.host.openPaperInBackground) {
        e.preventDefault();
        this.host.openPaperInBackground(curPaper.id);
      }
      return;
    }
    const act = listAction(e, curIdx, n);
    if (act === undefined) return;
    e.preventDefault();
    if (typeof act === "object") {
      const target = this.filtered[act.move];
      if (!target) return;
      this.detailId = target.id;
      this.setSelection(anchorAt(target.id));
      this.scrollRowIntoView(act.move);
      this.syncRowHighlights();
      this.renderDetail();
      return;
    }
    const curPaper = this.detailId ? paperById(this.detailId) : undefined;
    if (!curPaper) return;
    if (act === "open") {
      this.host.openPaper(curPaper.id);
    } else if (act === "menu") {
      const anchor = this.renderedRows.get(curPaper.id) ?? this.tableScroll;
      const sel = this.selectedPapers();
      if (sel.length > 1 && this.selection.ids.has(curPaper.id)) {
        this.openBatchMenu(anchor, sel);
      } else {
        if (this.selection.ids.size > 0 && !this.selection.ids.has(curPaper.id)) this.setSelection(clearSelection());
        this.openPaperMenu(anchor, curPaper);
      }
    } else if (act === "delete") {
      const sel = this.selectedPapers();
      if (sel.length > 1 && this.selection.ids.has(curPaper.id)) void this.host.deleteMany(sel);
      else void run(() => LibraryService.delete(curPaper.id));
    }
  }

  private scrollRowIntoView(idx: number) {
    const headerH = this.thead.offsetHeight || 36;
    const rowTop = idx * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    const viewTop = this.tableScroll.scrollTop;
    const viewBottom = viewTop + Math.max(ROW_HEIGHT, this.tableScroll.clientHeight - headerH);
    if (rowTop < viewTop) this.tableScroll.scrollTop = rowTop;
    else if (rowBottom > viewBottom) this.tableScroll.scrollTop = rowBottom - (viewBottom - viewTop);
  }

  // ------------------------------------------------------------- context menus

  private openPaperMenu(at: HTMLElement | { x: number; y: number }, p: LibraryPaper) {
    const targetName = languageNames[settings.value?.translation.targetLanguage ?? ""] ?? "译文";
    const items: MenuItem[] = [
      ["book", "打开", () => this.host.openPaper(p.id)],
      this.host.openPaperInBackground
        ? [
            "plus",
            "在新标签页中打开",
            () => this.host.openPaperInBackground?.(p.id),
            this.host.isPaperInTab?.(p.id) ? "已在标签页中打开" : undefined,
          ]
        : null,
      ["languages", `翻译为${targetName}`, () => this.host.translateMany([p])],
      null,
      ["edit", "重命名…", () => void renamePaper(p)],
      ["star", p.starred ? "取消星标" : "加星标", () => void run(async () => upsertPaper(await LibraryService.setStarred(p.id, !p.starred)))],
      ...paperMenuItems(p),
      null,
      ["copy", "复制 BibTeX", () => this.copyBibTeX(p)],
      ["folder", revealInFileManager(), () => void run(() => LibraryService.reveal(p.id, ""))],
      p.absUrl ? ["external", "在 arXiv 打开", () => void LibraryService.openExternal(p.absUrl!)] : null,
      null,
      ["trash", "删除", () => void run(() => LibraryService.delete(p.id)), undefined, true],
    ];
    popupMenu(at, items.filter((it, i) => it !== null || items[i + 1] !== null));
  }

  private openBatchMenu(at: HTMLElement | { x: number; y: number }, ps: LibraryPaper[]) {
    const allStarred = ps.every((p) => p.starred);
    const unopened = this.host.isPaperInTab ? ps.filter((p) => !this.host.isPaperInTab!(p.id)) : ps;
    const targetName = languageNames[settings.value?.translation.targetLanguage ?? ""] ?? "译文";
    const items: MenuItem[] = [
      ...(this.host.openManyInBackground
        ? ([
            [
              "plus",
              `在新标签页中打开所选（${ps.length} 篇）`,
              () => this.host.openManyInBackground?.(ps.map((p) => p.id)),
              unopened.length === 0 ? "均已在标签页中打开" : undefined,
            ],
            null,
          ] as MenuItem[])
        : []),
      ["star", allStarred ? `取消星标（${ps.length} 篇）` : `加星标（${ps.length} 篇）`, () => void starMany(ps, !allStarred)],
      ...batchCategoryMenuItems(ps),
      ["languages", `翻译为${targetName}（${ps.length} 篇）`, () => this.host.translateMany(ps)],
      null,
      ["trash", `删除 ${ps.length} 篇论文`, () => void this.host.deleteMany(ps), undefined, true],
    ];
    popupMenu(at, items);
  }

  // ------------------------------------------------------------- popovers

  private openTagFilterPopover(anchor: HTMLElement) {
    const pop = h("div.lp-popover");
    const render = () => {
      const v = libraryView.value;
      const counts = new Map<string, number>();
      for (const p of papers.value) for (const t of p.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
      clear(
        pop,
        h(
          "div.lp-pop-head",
          h("strong", "按标签筛选"),
          v.tags.length > 0 ? h("button.link.small", { type: "button", onclick: () => setLibraryView({ tags: [] }) }, "清空") : null,
        ),
        v.tags.length >= 2
          ? h(
              "div.lp-pop-mode",
              h("span.muted.small", "匹配方式："),
              h(
                "div.segmented.lp-mode-seg",
                h("button.seg", { type: "button", class: v.tagMode === "all" ? "active" : "", onclick: () => setLibraryView({ tagMode: "all" }) }, "满足全部"),
                h("button.seg", { type: "button", class: v.tagMode === "any" ? "active" : "", onclick: () => setLibraryView({ tagMode: "any" }) }, "满足任一"),
              ),
            )
          : null,
        categories.value.length === 0
          ? h("p.muted.small.lp-pop-empty", "还没有标签。")
          : h(
              "div.lp-pop-list",
              categories.value.map((c) =>
                h(
                  "label.lp-pop-item",
                  h("input", {
                    type: "checkbox",
                    checked: v.tags.includes(c),
                    onchange: () => toggleFilterTag(c, true),
                  }),
                  tagDot(c),
                  h("span.lp-pop-name", c),
                  h("span.lp-pop-count", String(counts.get(c) ?? 0)),
                ),
              ),
            ),
      );
    };
    const offView = libraryView.on(render);
    const offCats = categories.on(render);
    render();
    this.mountPopover(anchor, pop, () => {
      offView();
      offCats();
    });
  }

  private openColumnPopover(anchor: HTMLElement) {
    const pop = h("div.lp-popover");
    const render = () => {
      const set = new Set(this.visibleCols);
      clear(
        pop,
        h(
          "div.lp-pop-head",
          h("strong", "显示列"),
          h(
            "button.link.small",
            {
              type: "button",
              onclick: () => {
                this.visibleCols = DEFAULT_COLUMNS.slice();
                saveVisibleColumns(globalThis.localStorage, this.visibleCols);
                this.rebuild();
                render();
              },
            },
            "恢复默认",
          ),
        ),
        h(
          "div.lp-pop-list",
          ALL_COLUMNS.map((c) =>
            h(
              "label.lp-pop-item",
              h("input", {
                type: "checkbox",
                checked: set.has(c.key),
                disabled: !!c.pinned,
                onchange: (e: Event) => {
                  const on = (e.target as HTMLInputElement).checked;
                  const next = new Set(this.visibleCols);
                  if (on) next.add(c.key);
                  else if (!c.pinned) next.delete(c.key);
                  this.visibleCols = ALL_COLUMNS.map((x) => x.key).filter((k) => next.has(k));
                  saveVisibleColumns(globalThis.localStorage, this.visibleCols);
                  this.rebuild();
                  render();
                },
              }),
              h("span.lp-pop-name", c.label),
            ),
          ),
        ),
        h(
          "div.lp-pop-foot",
          h(
            "button.link.small",
            {
              type: "button",
              onclick: () => {
                this.resetColumnWidths();
                render();
              },
            },
            "重置列宽",
          ),
        ),
      );
    };
    render();
    this.mountPopover(anchor, pop);
  }

  private mountPopover(anchor: HTMLElement, pop: HTMLElement, onClose?: () => void) {
    if (this.closePopover) {
      if (this.popoverAnchor === anchor) {
        this.closePopover();
        return;
      }
      this.closePopover();
    }
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    const top = Math.min(r.bottom + 6, window.innerHeight - pop.offsetHeight - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${Math.max(8, top)}px`;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      pop.remove();
      document.removeEventListener("mousedown", onDown, true);
      offLayer();
      if (this.closePopover === close) {
        this.closePopover = null;
        this.popoverAnchor = null;
      }
      onClose?.();
    };
    const onDown = (e: MouseEvent) => {
      if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
    };
    const offLayer = openLayer(pop, close, anchor);
    this.closePopover = close;
    this.popoverAnchor = anchor;
    setTimeout(() => {
      if (!closed) document.addEventListener("mousedown", onDown, true);
    });
  }

  // ------------------------------------------------------------- detail panel

  private renderDetail() {
    const p = this.detailId ? paperById(this.detailId) : undefined;
    if (!p) {
      this.detailPane.hidden = true;
      clear(this.detailPane);
      return;
    }
    this.detailPane.hidden = false;
    const local = isLocalPaper(p);
    const prog = readingProgress(p);
    const st = readingStatus(p);
    const progText =
      prog !== null
        ? `第 ${p.lastPage} / ${p.pages} 页（${Math.round(prog * 100)}%，${readingStatusLabel(st)}）`
        : p.pages && p.pages > 0
          ? `共 ${p.pages} 页（${readingStatusLabel(st)}）`
          : readingStatusLabel(st);

    const starBtn = h(
      "button.icon-btn",
      {
        type: "button",
        class: p.starred ? "active" : "",
        title: p.starred ? "取消星标" : "加星标",
        onclick: () => void run(async () => upsertPaper(await LibraryService.setStarred(p.id, !p.starred))),
      },
      icon("star", 15),
    );
    const closeBtn = iconButton("x", "关闭详情面板", () => {
      this.detailId = null;
      this.syncRowHighlights();
      this.renderDetail();
    });

    const authorsNode =
      p.authors.length > 0
        ? h(
            "div.lp-detail-authors",
            p.authors.map((a, i) => [
              i > 0 ? " " : null,
              h(
                "span.lp-author-item",
                h(
                  "button.link.author",
                  {
                    type: "button",
                    title: `在发现页搜索作者 ${a}`,
                    onclick: () => this.host.searchAuthor(a),
                  },
                  a,
                ),
                i < p.authors.length - 1 ? "," : null,
              ),
            ]),
          )
        : h("div.lp-detail-authors.muted", "暂无作者信息");

    const tagSection = h(
      "div.lp-detail-section",
      h("div.lp-section-title", "标签"),
      h(
        "div.lp-detail-tags",
        (p.tags ?? []).map((t) =>
          tagChip(t, {
            onClick: (e) => toggleFilterTag(t, e.metaKey || e.ctrlKey),
            onRemove: () => void removeTagFromPaper(p, t),
          }),
        ),
      ),
      createQuickTagInput({
        placeholder: "输入标签名，回车添加…",
        existingTags: () => (paperById(p.id) ?? p).tags ?? [],
        onAdd: (tag) => addTagToPaper(p.id, tag),
      }),
    );

    const metaActions: HTMLElement[] = [
      h(
        "button.lp-sm-btn",
        {
          type: "button",
          onclick: () => (this.host.openPaperNotes ? this.host.openPaperNotes(p.id) : this.host.openPaper(p.id)),
        },
        icon("note", 13),
        p.hasNotes ? "查看笔记" : "写笔记",
      ),
    ];
    if (local) {
      metaActions.push(
        h("button.lp-sm-btn", { type: "button", onclick: () => this.openEditMetadataModal(p) }, icon("edit", 13), "编辑元数据"),
      );
      metaActions.push(
        h("button.lp-sm-btn", { type: "button", onclick: (e: MouseEvent) => void this.detectAndFillArxiv(p, e.currentTarget as HTMLButtonElement) }, icon("sparkles", 13), "识别 arXiv 编号"),
      );
    }
    if (p.arxivId) {
      metaActions.push(
        h("button.lp-sm-btn", { type: "button", onclick: (e: MouseEvent) => void this.refreshFromArxiv(p, e.currentTarget as HTMLButtonElement) }, icon("refresh", 13), "从 arXiv 刷新"),
      );
    }

    const trSection = h(
      "div.lp-detail-section",
      h("div.lp-section-title", "译文与 PDF"),
      p.translations.length === 0
        ? h("p.muted.small", "尚未翻译")
        : h(
            "div.lp-tr-list",
            p.translations.map((t) => {
              const langLabel = languageNames[t.language] ?? t.language;
              const badge = t.partial ? "部分译文" : t.review ? "需检查" : "已完成";
              const baseTitle = texPlain(p.title);
              return h(
                "div.lp-tr-card",
                h(
                  "div.lp-tr-head",
                  h("strong", langLabel),
                  h("span.tag", { class: t.partial ? "busy" : "done" }, badge),
                  h("span.muted.small.spacer", { style: { textAlign: "right" } }, relTime(t.createdAt)),
                ),
                t.model ? h("div.muted.small", `模型：${t.model}`) : null,
                t.file || t.bilingual
                  ? h(
                      "div.lp-tr-pdfs",
                      t.file
                        ? [
                            h("button.lp-sm-btn", { type: "button", onclick: () => void run(() => LibraryService.reveal(p.id, t.file!)) }, icon("file", 12), "译文 PDF"),
                            h("button.lp-sm-btn", { type: "button", onclick: () => void run(() => LibraryService.saveAs(p.id, t.file!, `${baseTitle}-${t.language}.pdf`)) }, "另存为…"),
                          ]
                        : null,
                      t.bilingual
                        ? [
                            h("button.lp-sm-btn", { type: "button", onclick: () => void run(() => LibraryService.reveal(p.id, t.bilingual!)) }, icon("columns", 12), "对照版 PDF"),
                            h("button.lp-sm-btn", { type: "button", onclick: () => void run(() => LibraryService.saveAs(p.id, t.bilingual!, `${baseTitle}-${t.language}-对照版.pdf`)) }, "另存为…"),
                          ]
                        : null,
                    )
                  : null,
              );
            }),
          ),
    );

    const absUrl = p.absUrl || (p.arxivId ? `https://arxiv.org/abs/${p.arxivId}${p.version ?? ""}` : "");
    const metaRows: [string, Node | string][] = [];
    if (p.arxivId) {
      metaRows.push([
        "arXiv",
        h(
          "span.lp-meta-val",
          h(
            "button.link",
            { type: "button", onclick: () => void run(() => LibraryService.openExternal(absUrl)) },
            `${p.arxivId}${p.version ?? ""}`,
          ),
          p.version ? h("span.lp-ver-pill", p.version) : null,
        ),
      ]);
    }
    if (p.categories?.length) {
      metaRows.push([
        "arXiv 分类",
        h(
          "div.lp-chip-line.wrap",
          p.categories.map((cat) =>
            h(
              "button.badge",
              { type: "button", title: `在发现页浏览 ${cat}`, onclick: () => this.host.searchCategory(cat) },
              cat,
            ),
          ),
        ),
      ]);
    }
    metaRows.push(["发表日期", formatDate(p.published)]);
    metaRows.push(["页数与进度", progText]);
    if ((p.annotationCount ?? 0) > 0) {
      metaRows.push(["批注", `${p.annotationCount} 条`]);
    }
    metaRows.push(["加入时间", h("span", { title: formatDateTime(p.addedAt) }, formatDateTime(p.addedAt))]);
    metaRows.push(["最近打开", p.openedAt ? h("span", { title: formatDateTime(p.openedAt) }, formatDateTime(p.openedAt)) : "尚未打开"]);

    clear(
      this.detailPane,
      h(
        "div.lp-detail-head",
        h("span.lp-kind-pill", local ? "本地 PDF" : "arXiv 论文"),
        h("div.spacer"),
        starBtn,
        closeBtn,
      ),
      h("h2.lp-detail-title", texNode(p.title)),
      authorsNode,
      h(
        "div.lp-detail-actions",
        h("button.primary", { type: "button", onclick: () => this.host.openPaper(p.id) }, icon("book", 14), "打开"),
        h("button", { type: "button", onclick: () => this.host.translateMany([p]) }, icon("languages", 14), "翻译"),
        h("button", { type: "button", onclick: () => this.copyBibTeX(p) }, icon("copy", 14), "复制 BibTeX"),
        h("button", { type: "button", onclick: () => void run(() => LibraryService.reveal(p.id, "")) }, icon("folder", 14), fileManagerName()),
      ),
      metaActions.length ? h("div.lp-detail-meta-actions", metaActions) : null,
      tagSection,
      h(
        "div.lp-detail-section",
        h("div.lp-section-title", "摘要"),
        p.abstract ? h("p.lp-detail-abstract", texNode(p.abstract)) : h("p.muted.small", "暂无摘要"),
      ),
      h(
        "div.lp-detail-section",
        h("div.lp-section-title", "元数据"),
        h(
          "dl.lp-meta-grid",
          metaRows.map(([k, v]) => [h("dt", k), h("dd", v)]),
        ),
      ),
      trSection,
    );
  }

  private copyBibTeX(p: LibraryPaper) {
    const bib = formatBibTeX(p);
    void navigator.clipboard.writeText(bib).then(
      () => toast("已复制 BibTeX", "success", 1800),
      (err) => toast(`复制失败：${errorMessage(err)}`, "error", 5000),
    );
  }

  // ------------------------------------------------------------- metadata editing & arXiv

  private openEditMetadataModal(p: LibraryPaper) {
    const titleInput = h("input", { type: "text", value: p.title, placeholder: "论文标题", maxlength: 500 });
    const authorsInput = h("textarea", {
      rows: 3,
      value: (p.authors ?? []).join("\n"),
      placeholder: "每行一位作者，或用逗号分隔",
    });
    const pubInput = h("input", {
      type: "text",
      value: p.published ?? "",
      placeholder: "例如：2024 或 2024-05-12",
      maxlength: 40,
    });
    const absInput = h("textarea", {
      rows: 6,
      value: p.abstract ?? "",
      placeholder: "论文摘要（支持 $…$ 行内公式）",
    });

    const save = async () => {
      const title = titleInput.value.trim();
      if (!title) {
        toast("标题不能为空", "error", 3000);
        titleInput.focus();
        return;
      }
      const authors = authorsInput.value
        .split(/[\n,;，；]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await run(() =>
        LibraryService.updateMetadata(p.id, {
          title,
          authors,
          published: pubInput.value.trim(),
          abstract: absInput.value.trim(),
        }),
      );
      if (!updated) return;
      upsertPaper(updated);
      toast("已更新元数据", "success", 2000);
      close();
    };

    const form = h(
      "div.lp-meta-form",
      h("label.lp-field", h("span.field-label", "标题"), titleInput),
      h("label.lp-field", h("span.field-label", "作者"), authorsInput),
      h("label.lp-field", h("span.field-label", "年份 / 发表日期"), pubInput),
      h("label.lp-field", h("span.field-label", "摘要"), absInput),
      h("div.actions", h("button", { type: "button", onclick: () => close() }, "取消"), h("button.primary", { type: "button", onclick: () => void save() }, "保存")),
    );
    const close = modal("编辑元数据", form, { width: 540 });
    titleInput.focus();
  }

  private async refreshFromArxiv(p: LibraryPaper, btn: HTMLButtonElement) {
    if (btn.disabled) return;
    btn.disabled = true;
    clear(btn, h("span.spinner"), "正在刷新…");
    try {
      const updated = await LibraryService.refreshArxiv(p.id);
      upsertPaper(updated);
      toast("已从 arXiv 刷新元数据", "success", 2200);
    } catch (err) {
      toast(`刷新失败：${errorMessage(err)}`, "error", 5000);
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        clear(btn, icon("refresh", 13), "从 arXiv 刷新");
      }
    }
  }

  private async detectAndFillArxiv(p: LibraryPaper, btn: HTMLButtonElement) {
    if (btn.disabled) return;
    btn.disabled = true;
    clear(btn, h("span.spinner"), "正在识别…");
    try {
      const detected = await detectArxivFromPDF(p);
      if (!detected) {
        toast("未在 PDF 元数据或首页文字中找到 arXiv 编号", "info", 4000);
        return;
      }
      clear(btn, h("span.spinner"), `查询 ${detected.full}…`);
      const meta = await LibraryService.lookupArxiv(detected.full);
      this.confirmApplyArxiv(p, detected, meta);
    } catch (err) {
      toast(`识别失败：${errorMessage(err)}`, "error", 5000);
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        clear(btn, icon("sparkles", 13), "识别 arXiv 编号");
      }
    }
  }

  private confirmApplyArxiv(p: LibraryPaper, detected: DetectedArxiv, meta: Paper) {
    const apply = async () => {
      const updated = await run(() => LibraryService.applyArxiv(p.id, meta));
      if (!updated) return;
      upsertPaper(updated);
      toast(`已补全 arXiv:${meta.id} 元数据`, "success", 2400);
      close();
    };
    const body = h(
      "div.lp-arxiv-confirm",
      h("p.muted.small", `已从 PDF 中识别到 arXiv 编号 ${detected.full}，是否用以下元数据覆盖当前论文信息？（PDF 文件、译文与标签会保留）`),
      h(
        "div.lp-arxiv-preview",
        h("div.lp-arxiv-prev-title", texNode(meta.title)),
        h("div.muted.small", meta.authors.join(", ")),
        h(
          "div.lp-chip-line.wrap",
          h("span.lp-mono.small", `${meta.id}${meta.version}`),
          meta.published ? h("span.muted.small", formatDate(meta.published)) : null,
          meta.categories.map((c) => h("span.lp-cat-pill", c)),
        ),
        meta.abstract ? h("p.lp-arxiv-prev-abs", texNode(meta.abstract)) : null,
      ),
      h(
        "div.actions",
        h("button", { type: "button", onclick: () => close() }, "取消"),
        h("button.primary", { type: "button", onclick: () => void apply() }, "覆盖元数据"),
      ),
    );
    const close = modal("补全 arXiv 元数据", body, { width: 540 });
  }
}

function measureIntrinsicWidth(container: HTMLElement): number {
  const cs = getComputedStyle(container);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const gap = parseFloat(cs.columnGap) || parseFloat(cs.gap) || 0;
  let total = 0;
  let count = 0;
  for (const node of Array.from(container.children)) {
    const el = node as HTMLElement;
    if (el.hidden) continue;
    const ecs = getComputedStyle(el);
    if (ecs.display === "none") continue;
    let w: number;
    if (el.classList.contains("lp-prog-cell")) {
      const num = el.querySelector<HTMLElement>(".lp-num");
      w = num ? Math.max(num.scrollWidth, num.getBoundingClientRect().width) : 0;
    } else if (el.classList.contains("lp-chip-line")) {
      w = measureIntrinsicWidth(el);
    } else {
      w = Math.max(el.scrollWidth, el.getBoundingClientRect().width);
      const maxW = parseFloat(ecs.maxWidth);
      if (Number.isFinite(maxW) && maxW > 0 && w > maxW) w = maxW;
    }
    total += w;
    count++;
  }
  if (count > 1) total += gap * (count - 1);
  return padL + padR + total;
}

async function detectArxivFromPDF(p: LibraryPaper): Promise<DetectedArxiv | null> {
  const resp = await fetch(paperURL(p.id, p.file));
  if (!resp.ok) throw new Error(`PDF 无法读取（HTTP ${resp.status}）`);
  const data = new Uint8Array(await resp.arrayBuffer());
  const assets = new URL("pdfjs/", document.baseURI).href;
  const task = pdfjs.getDocument({
    data,
    cMapUrl: assets + "cmaps/",
    standardFontDataUrl: assets + "standard_fonts/",
    wasmUrl: assets + "wasm/",
    iccUrl: assets + "iccs/",
    enableXfa: false,
  });
  try {
    const doc = await task.promise;
    const metaStrings: string[] = [];
    try {
      const meta = await doc.getMetadata();
      if (meta.info && typeof meta.info === "object") {
        for (const v of Object.values(meta.info as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) metaStrings.push(v);
        }
      }
      const md = meta.metadata as { getRaw?: () => string; getAll?: () => Record<string, unknown> } | null;
      const rawXmp = md?.getRaw?.();
      if (typeof rawXmp === "string" && rawXmp.trim()) metaStrings.push(rawXmp);
      const xmp = md?.getAll?.();
      if (xmp) {
        for (const v of Object.values(xmp)) {
          if (typeof v === "string" && v.trim()) metaStrings.push(v);
          else if (Array.isArray(v)) {
            for (const x of v) if (typeof x === "string" && x.trim()) metaStrings.push(x);
          }
        }
      }
    } catch {
      // Fall back to page 1 text.
    }
    let pageText = "";
    const links: string[] = [];
    if (doc.numPages >= 1) {
      const page = await doc.getPage(1);
      const tc = await page.getTextContent();
      pageText = tc.items.map((it) => ("str" in it ? it.str : "")).join(" ");
      try {
        const annots = await page.getAnnotations();
        for (const a of annots) {
          if (typeof a?.url === "string" && a.url) links.push(a.url);
        }
      } catch {
        // Ignore annotation read errors.
      }
    }
    return extractArxivId({ metadata: metaStrings, pageText, links, title: p.title });
  } finally {
    await task.destroy().catch(() => {});
  }
}
