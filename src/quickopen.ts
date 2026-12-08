// Quick Open (⌘P) command-palette modal: fast paper switching by title
// (TeX-folded), authors, arXiv ID, or tags, plus opening unknown arXiv IDs
// in the Discover page.

import { tagChip } from "./categories";
import { openLayer } from "./keys";
import { paperYear } from "./librarytable";
import { formatShortcut } from "./platform";
import { quickOpenItems, type QuickOpenItem } from "./quickopenlogic";
import { papers } from "./state";
import { texNode } from "./texmeta";
import { clear, h, icon, isIME, shortAuthors } from "./ui";

export interface QuickOpenHost {
  openTabIds(): string[];
  activeTabId(): string | null;
  openPaper(id: string, opts?: { background?: boolean }): void;
  discoverArxiv(arxivId: string): void;
  discoverQuery(query: string): void;
}

export class QuickOpen {
  private overlay: HTMLElement | null = null;
  private input: HTMLInputElement | null = null;
  private listEl: HTMLElement | null = null;
  private items: QuickOpenItem[] = [];
  private activeIdx = 0;
  private offLayer: (() => void) | null = null;
  private offPapers: (() => void) | null = null;
  private returnFocus: HTMLElement | null = null;

  constructor(private host: QuickOpenHost) {}

  get isOpen(): boolean {
    return this.overlay !== null;
  }

  /** open shows the Quick Open palette (or focuses it if already open). */
  open(initialQuery = "") {
    if (this.overlay) {
      this.input?.focus();
      return;
    }
    this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const input = h("input.qo-input", {
      type: "search",
      placeholder: "搜索论文标题、作者、arXiv 编号、标签，或粘贴 arXiv 链接…",
      "aria-label": "快速打开论文",
      autocomplete: "off",
      spellcheck: false,
      value: initialQuery,
      oninput: () => {
        this.activeIdx = 0;
        this.render();
      },
    });
    const listEl = h("div.qo-list", { role: "listbox", "aria-label": "匹配结果" });
    const foot = h(
      "div.qo-foot",
      h("span", "↑↓ 选择"),
      h("span", `${formatShortcut({ key: "Enter" })} 打开`),
      h("span", `${formatShortcut({ mod: true, key: "Enter" })} 后台打开`),
      h("span", "Esc 关闭"),
    );
    const dialog = h(
      "div.qo-dialog",
      {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "快速打开",
        onkeydown: (e: KeyboardEvent) => this.onKey(e),
        onclick: (e: MouseEvent) => e.stopPropagation(),
      },
      h("div.qo-head", icon("search", 16), input),
      listEl,
      foot,
    );
    const overlay = h(
      "div.overlay.qo-overlay",
      {
        onclick: () => this.close(),
      },
      dialog,
    );

    this.overlay = overlay;
    this.input = input;
    this.listEl = listEl;
    this.activeIdx = 0;

    document.body.appendChild(overlay);
    this.offLayer = openLayer(overlay, () => this.close(), this.returnFocus);
    this.offPapers = papers.on(() => this.render());
    this.render();
    input.focus();
  }

  /** close dismisses the palette and restores focus. */
  close() {
    if (!this.overlay) return;
    const ov = this.overlay;
    const ret = this.returnFocus;
    this.overlay = null;
    this.input = null;
    this.listEl = null;
    this.items = [];
    this.returnFocus = null;
    const offLayer = this.offLayer;
    this.offLayer = null;
    offLayer?.();
    const offPapers = this.offPapers;
    this.offPapers = null;
    offPapers?.();
    ov.remove();
    if (ret?.isConnected) ret.focus({ preventScroll: true });
  }

  /** setQuery updates the filter programmatically (useful for automation). */
  setQuery(q: string) {
    if (!this.input) return;
    this.input.value = q;
    this.activeIdx = 0;
    this.render();
  }

  /** confirm activates the currently highlighted item. */
  confirm(background = false) {
    const item = this.items[this.activeIdx];
    if (!item) return;
    this.close();
    if (item.kind === "discover-arxiv") {
      this.host.discoverArxiv(item.arxivId);
    } else if (item.kind === "discover-query") {
      this.host.discoverQuery(item.query);
    } else {
      this.host.openPaper(item.paper.id, { background });
    }
  }

  private onKey(e: KeyboardEvent) {
    if (isIME(e)) return;
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "p") {
      if (!this.items.length) return;
      e.preventDefault();
      this.moveActive(-1);
      return;
    }
    if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      this.close();
      return;
    }
    if (e.key === "ArrowDown" || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "n")) {
      if (!this.items.length) return;
      e.preventDefault();
      this.moveActive(1);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "p")) {
      if (!this.items.length) return;
      e.preventDefault();
      this.moveActive(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.confirm(e.metaKey || e.ctrlKey);
    }
  }

  private moveActive(dir: 1 | -1) {
    if (!this.items.length) return;
    this.activeIdx = (this.activeIdx + dir + this.items.length) % this.items.length;
    this.syncActiveRow();
  }

  private syncActiveRow() {
    if (!this.listEl) return;
    const rows = this.listEl.querySelectorAll<HTMLElement>(".qo-item");
    rows.forEach((el, i) => {
      const on = i === this.activeIdx;
      el.classList.toggle("active", on);
      el.setAttribute("aria-selected", String(on));
      if (on) el.scrollIntoView({ block: "nearest" });
    });
  }

  private render() {
    if (!this.listEl || !this.input) return;
    const q = this.input.value;
    this.items = quickOpenItems(papers.value, this.host.openTabIds(), this.host.activeTabId(), q);
    if (this.activeIdx >= this.items.length) this.activeIdx = Math.max(0, this.items.length - 1);

    if (this.items.length === 0) {
      clear(
        this.listEl,
        h("div.qo-empty", q.trim() ? "没有匹配的论文。可粘贴 arXiv 编号或链接到发现页检索。" : "文献库还是空的。"),
      );
      return;
    }

    const nodes: HTMLElement[] = [];
    let lastGroup = "";
    const showGroups = q.trim() === "";
    this.items.forEach((item, idx) => {
      if (showGroups && item.kind === "paper" && item.group !== lastGroup) {
        lastGroup = item.group;
        nodes.push(h("div.qo-group", item.group === "open" ? "已打开的标签页" : "最近打开"));
      }
      if (item.kind === "discover-query" && idx > 0) {
        nodes.push(h("div.qo-divider"));
      }
      nodes.push(this.buildRow(item, idx));
    });
    clear(this.listEl, nodes);
  }

  private buildRow(item: QuickOpenItem, idx: number): HTMLElement {
    const active = idx === this.activeIdx;
    if (item.kind === "discover-arxiv") {
      return h(
        "button.qo-item.qo-arxiv",
        {
          type: "button",
          role: "option",
          class: active ? "active" : "",
          "aria-selected": String(active),
          dataset: { kind: "discover-arxiv", arxivId: item.arxivId },
          onmouseenter: () => {
            this.activeIdx = idx;
            this.syncActiveRow();
          },
          onclick: () => {
            this.activeIdx = idx;
            this.confirm(false);
          },
        },
        icon("compass", 15),
        h(
          "div.qo-item-body",
          h("div.qo-item-title", `在发现页检索并下载 arXiv:${item.arxivId}`),
          h("div.qo-item-sub", "文献库中尚未收录这篇论文"),
        ),
        h("span.qo-enter", "↩"),
      );
    }

    if (item.kind === "discover-query") {
      const only = this.items.length === 1;
      return h(
        "button.qo-item.qo-discover",
        {
          type: "button",
          role: "option",
          class: active ? "active" : "",
          "aria-selected": String(active),
          dataset: { kind: "discover-query", query: item.query },
          onmouseenter: () => {
            this.activeIdx = idx;
            this.syncActiveRow();
          },
          onclick: () => {
            this.activeIdx = idx;
            this.confirm(false);
          },
        },
        icon("compass", 15),
        h(
          "div.qo-item-body",
          h("div.qo-item-title", h("span.qo-title-text", `在发现中搜索 “${item.query}”`)),
          h("div.qo-item-sub", only ? "文献库中没有匹配，前往 arXiv 检索" : "在 arXiv 发现页检索更多论文"),
        ),
        h("span.qo-enter", "↩"),
      );
    }

    const p = item.paper;
    const meta: string[] = [];
    const authors = shortAuthors(p.authors, 2);
    if (authors) meta.push(authors);
    const yr = paperYear(p);
    if (yr) meta.push(yr);
    if (p.arxivId) meta.push(p.arxivId);
    if (!authors && !p.arxivId) meta.push("本地 PDF");

    return h(
      "button.qo-item",
      {
        type: "button",
        role: "option",
        class: active ? "active" : "",
        "aria-selected": String(active),
        dataset: { id: p.id },
        onmouseenter: () => {
          this.activeIdx = idx;
          this.syncActiveRow();
        },
        onmousedown: (e: MouseEvent) => {
          if (e.button === 1) e.preventDefault();
        },
        onauxclick: (e: MouseEvent) => {
          if (e.button !== 1) return;
          e.preventDefault();
          this.activeIdx = idx;
          this.confirm(true);
        },
        onclick: (e: MouseEvent) => {
          this.activeIdx = idx;
          this.confirm(e.metaKey || e.ctrlKey);
        },
      },
      h(
        "div.qo-item-body",
        h(
          "div.qo-item-title",
          p.starred ? h("span.qo-star", "★ ") : null,
          h("span.qo-title-text", texNode(p.title)),
          item.isActive
            ? h("span.qo-badge.current", "当前标签")
            : item.isOpen
              ? h("span.qo-badge.open", "已打开")
              : null,
        ),
        h(
          "div.qo-item-sub",
          h("span.qo-sub-meta", meta.join(" · ")),
          p.tags?.length
            ? h(
                "span.qo-sub-tags",
                p.tags.slice(0, 2).map((t) => tagChip(t, { compact: true })),
                p.tags.length > 2 ? h("span.lp-more-pill", `+${p.tags.length - 2}`) : null,
              )
            : null,
        ),
      ),
    );
  }
}
