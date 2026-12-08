// Tab bar UI merged into the title bar: a pinned Home tab on the left,
// horizontally scrollable & draggable paper tabs, "+" quick-open button,
// translation indicators, context menu, middle-click close, and an overflow
// menu when tabs don't fit.

import type { LibraryPaper, Task } from "./mygo";
import { formatShortcut, revealInFileManager } from "./platform";
import { popupMenu, type MenuItem } from "./reader";
import { withShortcut } from "./shortcuts";
import { isActive } from "./state";
import { isTabStripOverflowing, tabDropTargetIndex, type HomeView, type PaperTab } from "./tabs";
import { texPlain } from "./texmeta";
import { clear, h, icon, iconButton, setText } from "./ui";

const TAB_DRAG_MIME = "application/x-infiarxiv-tab";

export interface TabBarHost {
  activate(paperId: string | null): void;
  close(paperId: string): void;
  closeOthers(paperId: string): void;
  closeRight(paperId: string): void;
  closeAll(): void;
  move(paperId: string, toIndex: number): void;
  quickOpen(): void;
  reveal(paperId: string): void;
  copyArxivLink(paperId: string): void;
  paper(paperId: string): LibraryPaper | undefined;
  isLoaded(paperId: string): boolean;
}

interface TabRow {
  el: HTMLElement;
  paperId: string;
  titleEl: HTMLElement;
  spinner: HTMLElement;
  progress: HTMLElement;
  fill: HTMLElement;
}

export class TabBar {
  readonly el: HTMLElement;
  private homeBtn: HTMLButtonElement;
  private homeIcon: HTMLElement;
  private homeTitle: HTMLElement;
  private sep: HTMLElement;
  private strip: HTMLElement;
  private addBtn: HTMLButtonElement;
  private overflowBtn: HTMLButtonElement;
  private rows = new Map<string, TabRow>();
  private tabs: readonly PaperTab[] = [];
  private activeId: string | null = null;
  private homeView: HomeView = "library";
  private tasks: readonly Task[] = [];
  private draggedId: string | null = null;
  private lastScrolledActive: string | null | undefined = undefined;

  constructor(private host: TabBarHost) {
    this.homeIcon = h("span.tab-home-icon", icon("library", 14));
    this.homeTitle = h("span.tab-title", "文献库");
    this.homeBtn = h(
      "button.tab.tab-home",
      {
        type: "button",
        role: "tab",
        title: `文献库 (${formatShortcut({ mod: true, key: "1" })})`,
        onclick: () => this.host.activate(null),
        oncontextmenu: (e: MouseEvent) => {
          if (this.tabs.length === 0) return;
          e.preventDefault();
          popupMenu({ x: e.clientX, y: e.clientY }, [["x", "关闭所有论文标签", () => this.host.closeAll()]]);
        },
      },
      this.homeIcon,
      this.homeTitle,
    );

    this.sep = h("div.tabbar-sep", { "aria-hidden": "true" });
    this.strip = h("div.tabbar-strip", { role: "presentation" });
    // Translate vertical wheel scrolling into horizontal scrolling when tabs overflow.
    this.strip.addEventListener(
      "wheel",
      (e) => {
        if (this.strip.scrollWidth <= this.strip.clientWidth) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          this.strip.scrollLeft += e.deltaY;
        }
      },
      { passive: false },
    );

    this.addBtn = iconButton("plus", withShortcut("快速打开", "quickOpen"), () => this.host.quickOpen(), "tabbar-add");

    this.overflowBtn = iconButton("chevronDown", "所有标签页", (e) => this.showOverflowMenu(e.currentTarget as HTMLElement), "tabbar-overflow");
    this.overflowBtn.hidden = true;
    this.overflowBtn.setAttribute("aria-haspopup", "menu");

    this.el = h(
      "div.tabbar",
      { role: "tablist", "aria-label": "已打开的标签页" },
      this.homeBtn,
      this.sep,
      this.strip,
      this.addBtn,
      this.overflowBtn,
      h("div.tabbar-spacer", { "aria-hidden": "true" }),
    );

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this.syncOverflow());
      ro.observe(this.el);
      ro.observe(this.strip);
    }
  }

  /** render redraws the tab strip to match tabs, activeId, and homeView. */
  render(tabs: readonly PaperTab[], activeId: string | null, tasks: readonly Task[], homeView: HomeView = "library") {
    this.tabs = tabs;
    this.activeId = activeId;
    this.tasks = tasks;

    if (homeView !== this.homeView) {
      this.homeView = homeView;
      clear(this.homeIcon, icon(homeView === "library" ? "library" : "compass", 14));
    }
    const homeLabel = homeView === "library" ? "文献库" : "发现";
    setText(this.homeTitle, "textContent", homeLabel);
    setText(this.homeBtn, "title", `${homeLabel} (${formatShortcut({ mod: true, key: "1" })})`);

    const homeActive = activeId === null;
    this.homeBtn.classList.toggle("active", homeActive);
    this.homeBtn.setAttribute("aria-selected", String(homeActive));
    this.sep.hidden = tabs.length === 0;

    const activeTasks = this.activeTaskMap(tasks);
    this.rows.clear();
    const nodes = tabs.map((t, i) => {
      const row = this.buildTab(t, i, t.paperId === activeId, activeTasks.get(t.paperId));
      this.rows.set(t.paperId, row);
      return row.el;
    });
    clear(this.strip, nodes);
    this.syncOverflow();

    if (activeId !== this.lastScrolledActive) {
      this.lastScrolledActive = activeId;
      if (activeId !== null) {
        this.rows.get(activeId)?.el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }

  /** updateTasks refreshes translation progress indicators in place without rebuilding tab DOM. */
  updateTasks(tasks: readonly Task[]) {
    this.tasks = tasks;
    const activeTasks = this.activeTaskMap(tasks);
    for (const [paperId, row] of this.rows) {
      this.applyTask(row, this.host.paper(paperId), activeTasks.get(paperId));
    }
  }

  private activeTaskMap(tasks: readonly Task[]): Map<string, Task> {
    const map = new Map<string, Task>();
    for (const t of tasks) {
      if (isActive(t) && !map.has(t.paperId)) map.set(t.paperId, t);
    }
    return map;
  }

  private buildTab(tab: PaperTab, index: number, active: boolean, task: Task | undefined): TabRow {
    const p = this.host.paper(tab.paperId);
    const plainTitle = p ? texPlain(p.title) : tab.paperId;
    const titleEl = h("span.tab-title", plainTitle);
    const spinner = h("span.spinner.tab-spinner", { hidden: true, "aria-hidden": "true" });
    const fill = h("div.tab-progress-fill");
    const progress = h("div.tab-progress", { hidden: true, "aria-hidden": "true" }, fill);
    const closeBtn = h(
      "button.tab-close",
      {
        type: "button",
        title: withShortcut("关闭标签页", "closeTab"),
        "aria-label": `关闭 ${plainTitle}`,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          this.host.close(tab.paperId);
        },
        onmousedown: (e: MouseEvent) => e.stopPropagation(),
      },
      icon("x", 12),
    );

    const el = h(
      "div.tab",
      {
        class: active ? "active" : "",
        role: "tab",
        tabindex: active ? "0" : "-1",
        "aria-selected": String(active),
        draggable: "true",
        dataset: {
          id: tab.paperId,
          loaded: String(this.host.isLoaded(tab.paperId)),
        },
        onclick: (e: MouseEvent) => {
          if (e.button !== 0) return;
          this.host.activate(tab.paperId);
        },
        onmousedown: (e: MouseEvent) => {
          // Prevent WebKit middle-click autoscroll; auxclick performs the close.
          if (e.button === 1) e.preventDefault();
        },
        onauxclick: (e: MouseEvent) => {
          if (e.button !== 1) return;
          e.preventDefault();
          this.host.close(tab.paperId);
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            this.host.activate(tab.paperId);
          }
        },
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          this.showTabMenu({ x: e.clientX, y: e.clientY }, tab.paperId, index);
        },
        ondragstart: (e: DragEvent) => {
          this.draggedId = tab.paperId;
          el.classList.add("dragging");
          if (e.dataTransfer) {
            e.dataTransfer.setData(TAB_DRAG_MIME, tab.paperId);
            e.dataTransfer.effectAllowed = "move";
          }
        },
        ondragend: () => {
          this.draggedId = null;
          el.classList.remove("dragging");
          this.clearDropMarks();
        },
        ondragover: (e: DragEvent) => {
          if (!this.draggedId || this.draggedId === tab.paperId) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          const rect = el.getBoundingClientRect();
          const before = e.clientX < rect.left + rect.width / 2;
          el.classList.toggle("drop-before", before);
          el.classList.toggle("drop-after", !before);
        },
        ondragleave: () => {
          el.classList.remove("drop-before", "drop-after");
        },
        ondrop: (e: DragEvent) => {
          if (!this.draggedId || this.draggedId === tab.paperId) return;
          e.preventDefault();
          const fromId = this.draggedId;
          const fromIdx = this.tabs.findIndex((x) => x.paperId === fromId);
          const rect = el.getBoundingClientRect();
          const before = e.clientX < rect.left + rect.width / 2;
          this.clearDropMarks();
          this.draggedId = null;
          if (fromIdx < 0) return;
          this.host.move(fromId, tabDropTargetIndex(fromIdx, index, before));
        },
      },
      spinner,
      titleEl,
      closeBtn,
      progress,
    );

    const row: TabRow = { el, paperId: tab.paperId, titleEl, spinner, progress, fill };
    this.applyTask(row, p, task);
    return row;
  }

  private applyTask(row: TabRow, p: LibraryPaper | undefined, task: Task | undefined) {
    const plainTitle = p ? texPlain(p.title) : row.paperId;
    setText(row.titleEl, "textContent", plainTitle);
    const busy = !!task;
    row.el.classList.toggle("busy", busy);
    row.spinner.hidden = !busy;
    row.progress.hidden = !busy;
    if (task) {
      const pct = task.percent < 0 ? 100 : Math.max(0, Math.min(100, task.percent));
      row.progress.classList.toggle("indeterminate", task.percent < 0);
      const w = `${pct}%`;
      if (row.fill.style.width !== w) row.fill.style.width = w;
      const status = task.percent >= 0 ? `翻译中 ${Math.round(task.percent)}%` : task.message || "翻译中";
      setText(row.el, "title", `${plainTitle}\n${status}`);
    } else {
      setText(row.el, "title", plainTitle);
    }
  }

  private clearDropMarks() {
    for (const row of this.rows.values()) {
      row.el.classList.remove("drop-before", "drop-after");
    }
  }

  private syncOverflow() {
    const overflows = isTabStripOverflowing(this.strip.scrollWidth, this.strip.clientWidth);
    this.overflowBtn.hidden = !overflows;
    this.strip.classList.toggle("overflowing", overflows);
  }

  private showTabMenu(at: { x: number; y: number }, paperId: string, index: number) {
    const p = this.host.paper(paperId);
    const hasOthers = this.tabs.length > 1;
    const hasRight = index < this.tabs.length - 1;
    const items: MenuItem[] = [
      ["x", "关闭", () => this.host.close(paperId)],
      ["x", "关闭其他", () => this.host.closeOthers(paperId), hasOthers ? undefined : "没有其他标签页"],
      ["chevronRight", "关闭右侧", () => this.host.closeRight(paperId), hasRight ? undefined : "右侧没有标签页"],
      null,
      ["folder", revealInFileManager(), () => this.host.reveal(paperId)],
      ["copy", "复制 arXiv 链接", () => this.host.copyArxivLink(paperId), p?.absUrl ? undefined : "本地 PDF 没有 arXiv 链接"],
    ];
    popupMenu(at, items);
  }

  private showOverflowMenu(anchor: HTMLElement) {
    const homeLabel = this.homeView === "library" ? "文献库" : "发现";
    const homeIcon = this.homeView === "library" ? "library" : "compass";
    const items: MenuItem[] = [
      [this.activeId === null ? "check" : homeIcon, homeLabel, () => this.host.activate(null)],
      null,
      ...this.tabs.map((t): MenuItem => {
        const p = this.host.paper(t.paperId);
        const raw = p ? texPlain(p.title) : t.paperId;
        const label = raw.length > 42 ? `${raw.slice(0, 42)}…` : raw;
        return [t.paperId === this.activeId ? "check" : "file", label, () => this.host.activate(t.paperId)];
      }),
    ];
    popupMenu(anchor, items);
  }
}
