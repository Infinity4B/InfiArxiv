// Discover: search arXiv and add papers to the library.
import { CategoryPicker } from "./categories";
import { ArxivService, LibraryService, events, type Category, type Paper } from "./mygo";
import { openPaperId, paperById, upsertPaper } from "./state";
import { texNode } from "./texmeta";
import { clear, errorMessage, h, icon, isIME, toast } from "./ui";

export class Discover {
  readonly el: HTMLElement;
  private input: HTMLInputElement;
  private sort: HTMLSelectElement;
  private results: HTMLElement;
  private status: HTMLElement;
  private chips: HTMLElement;
  private query = "";
  private start = 0;
  private total = 0;
  private loading = false;
  private seq = 0;
  private progress = new Map<string, HTMLElement>();
  private picker = new CategoryPicker();
  /** Leads to the conversations of deleted papers, while there are any. */
  private orphans: HTMLButtonElement;
  /** Called to show the conversations of deleted papers. */
  onOrphans: (() => void) | null = null;

  constructor() {
    this.input = h("input.search-input", {
      type: "search",
      placeholder: "搜索 arXiv：关键词、作者、arXiv ID 或链接（如 2401.01234）",
      onkeydown: (e: KeyboardEvent) => e.key === "Enter" && !isIME(e) && this.search(this.input.value),
    });
    this.sort = h(
      "select.sort",
      { onchange: () => this.query && this.search(this.query) },
      h("option", { value: "relevance" }, "相关度"),
      h("option", { value: "submittedDate" }, "最新提交"),
      h("option", { value: "lastUpdatedDate" }, "最近更新"),
    );
    this.chips = h("div.chips");
    this.results = h("div.results");
    this.status = h("div.results-status");
    this.orphans = h("button.link.orphans-link", { type: "button", hidden: true, onclick: () => this.onOrphans?.() });
    this.el = h(
      "section.discover",
      h(
        "div.discover-inner",
        h("div.discover-head", h("h1", "发现论文"), this.orphans),
        h("div.search-row", h("div.search-box", icon("search"), this.input), this.sort, this.picker.el, h("button.primary", { onclick: () => this.search(this.input.value) }, "搜索")),
        this.chips,
        this.results,
        this.status,
      ),
    );
    void ArxivService.categories().then((cats) => this.renderChips(cats));
    events.downloadProgress.on((d) => {
      const el = this.progress.get(d.arxivId);
      if (el) el.textContent = d.total > 0 ? `下载中 ${Math.round((100 * d.done) / d.total)}%` : `下载中 ${(d.done / 1048576).toFixed(1)} MB`;
    });
    this.results.parentElement?.parentElement?.addEventListener("scroll", () => this.maybeMore());
    this.renderWelcome();
  }

  /** setOrphans says how many deleted papers have conversations. */
  setOrphans(n: number) {
    this.orphans.hidden = n === 0;
    clear(this.orphans, icon("message", 14), `已删除论文的对话（${n} 篇）`);
  }

  focus() {
    this.input.focus();
  }

  private renderChips(cats: Category[]) {
    clear(
      this.chips,
      h("span.muted.small", "最新："),
      cats.map((c) =>
        h("button.chip", { title: c.id, onclick: () => ((this.sort.value = "submittedDate"), (this.input.value = `cat:${c.id}`), this.search(`cat:${c.id}`)) }, c.name),
      ),
    );
  }

  private renderWelcome() {
    clear(
      this.results,
      h(
        "div.welcome",
        icon("compass", 36),
        h("h3", "从 arXiv 搜索论文，或拖入本地 PDF"),
        h("p.muted", "支持 arXiv 检索语法，例如 ti:transformer AND cat:cs.CL、au:Hinton。也可以直接粘贴 arXiv 链接。"),
      ),
    );
  }

  async search(q: string) {
    q = q.trim();
    if (!q) return;
    this.query = q;
    this.start = 0;
    this.total = 0;
    clear(this.results);
    await this.fetch();
  }

  private async fetch() {
    const seq = ++this.seq;
    this.loading = true;
    clear(this.status, h("span.spinner"), " 正在搜索…");
    try {
      const res = await ArxivService.search(this.query, this.start, this.sort.value);
      if (seq !== this.seq) return;
      this.total = res.total;
      this.start += res.papers.length;
      if (res.papers.length === 0 && this.start === 0) {
        clear(this.status, "没有找到结果。");
        return;
      }
      for (const p of res.papers) this.results.appendChild(this.card(p));
      clear(this.status, this.start < this.total ? h("button.link", { onclick: () => void this.fetch() }, `加载更多（${this.start} / ${this.total}）`) : `共 ${this.total} 篇`);
    } catch (err) {
      if (seq === this.seq) clear(this.status, h("span.error", errorMessage(err)));
    } finally {
      if (seq === this.seq) this.loading = false;
    }
  }

  private maybeMore() {
    const scroller = this.el;
    if (this.loading || !this.query || this.start >= this.total) return;
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 400) void this.fetch();
  }

  private card(p: Paper): HTMLElement {
    const abs = h("p.abstract.clamp", texNode(p.abstract));
    const inLib = !!paperById(p.id.replace(/[^A-Za-z0-9._-]/g, "_"));
    const action = h("button.primary", { onclick: () => void this.read(p, action) }, icon("book", 14), inLib ? "继续阅读" : "阅读");
    return h(
      "article.paper-card",
      h("h3", { onclick: () => void this.read(p, action) }, texNode(p.title)),
      h("div.authors", p.authors.slice(0, 8).join(", ") + (p.authors.length > 8 ? ` 等 ${p.authors.length} 人` : "")),
      h(
        "div.meta",
        h("span.badge", p.categories[0] ?? ""),
        h("span", `${p.id}${p.version}`),
        h("span", (p.published || "").slice(0, 10)),
        p.comment ? h("span.comment", { title: p.comment }, p.comment) : null,
      ),
      abs,
      h(
        "div.card-actions",
        action,
        h("button", { onclick: () => abs.classList.toggle("clamp") }, "展开摘要"),
        h("button", { onclick: () => void LibraryService.openExternal(p.absUrl) }, icon("external", 14), "arXiv"),
      ),
    );
  }

  private async read(p: Paper, button: HTMLButtonElement) {
    if (button.disabled) return;
    button.disabled = true;
    const label = h("span", "下载中…");
    this.progress.set(p.id, label);
    clear(button, h("span.spinner"), label);
    try {
      const isNew = !paperById(p.id.replace(/[^A-Za-z0-9._-]/g, "_"));
      let lp = await LibraryService.addArxiv(p);
      // Only a paper new to the library goes in the chosen category.
      if (isNew) lp = await this.picker.file(lp);
      upsertPaper(lp);
      openPaperId.set(lp.id);
    } catch (err) {
      toast(errorMessage(err), "error", 6000);
    } finally {
      this.progress.delete(p.id);
      button.disabled = false;
      clear(button, icon("book", 14), "继续阅读");
    }
  }
}
