// Discover: search arXiv and add papers to the library.
import { CategoryPicker } from "./categories";
import {
  addLabel,
  addedText,
  afterAdd,
  authorQuery,
  categoryQuery,
  defaultSort,
  fetchStatus,
  latestSort,
  libraryId,
  loadSaved,
  readLabel,
  saveSearch,
  sortForSearch,
  syntaxHints,
  toggleLabel,
  type SortOrder,
} from "./discoverflow";
import { ArxivService, LibraryService, events, type Category, type LibraryPaper, type Paper } from "./mygo";
import { withShortcut } from "./shortcuts";
import { openPaperId, paperById, papers, upsertPaper } from "./state";
import { texNode, texPlain } from "./texmeta";
import { clear, errorMessage, h, icon, isIME, toast } from "./ui";

/** A card's buttons, kept to follow the library. */
interface ReadButton {
  button: HTMLButtonElement;
  /** The button that adds the paper without opening it. */
  add: HTMLButtonElement;
  /** Whether they say the paper is in the library, as last drawn. */
  inLib: boolean;
  /** Whether the paper is downloading. */
  busy: boolean;
}

export class Discover {
  readonly el: HTMLElement;
  private scroller: HTMLElement;
  private input: HTMLInputElement;
  private sort: HTMLSelectElement;
  private searchBtn: HTMLButtonElement;
  private hint: HTMLElement;
  private results: HTMLElement;
  private status: HTMLElement;
  private chips: HTMLElement;
  private query = "";
  private start = 0;
  private total = 0;
  private loading = false;
  private seq = 0;
  private progress = new Map<string, HTMLElement>();
  /** The read buttons of the cards shown, by library ID. */
  private buttons = new Map<string, ReadButton>();
  /** Where the results were scrolled to when the view was hidden. */
  private scrollTop = 0;
  private picker = new CategoryPicker();
  /** The search remembered from the last launch, still to be run when the
   * view is first shown. */
  private restore = "";
  /** Whether the user picked a sort order before submitting a search. */
  private pendingSort = false;
  /** Leads to the conversations of deleted papers, while there are any. */
  private orphans: HTMLButtonElement;
  /** Called to show the conversations of deleted papers. */
  onOrphans: (() => void) | null = null;

  constructor(homeSwitch?: HTMLElement) {
    const saved = loadSaved(globalThis.localStorage);
    this.input = h("input.search-input", {
      type: "search",
      placeholder: "搜索 arXiv：关键词、作者、arXiv ID 或链接（如 2401.01234）",
      title: withShortcut("搜索 arXiv", "search"),
      onkeydown: (e: KeyboardEvent) => e.key === "Enter" && !isIME(e) && this.submitSearch(),
    });
    this.sort = h(
      "select.sort",
      {
        onchange: () => {
          this.remember();
          if (this.query) {
            this.pendingSort = false;
            void this.search(this.query);
          } else {
            this.pendingSort = true;
          }
        },
      },
      h("option", { value: "relevance" }, "相关度"),
      h("option", { value: "submittedDate" }, "最新提交"),
      h("option", { value: "lastUpdatedDate" }, "最近更新"),
    );
    this.sort.value = saved.sort;
    this.input.value = saved.query;
    this.restore = saved.query;
    this.searchBtn = h("button.primary", { onclick: () => this.submitSearch() }, "搜索");
    this.hint = this.syntaxHint();
    const hintBtn = h(
      "button.hint-toggle",
      {
        type: "button",
        title: "检索语法",
        "aria-label": "检索语法",
        "aria-expanded": "false",
        onclick: () => {
          this.hint.hidden = !this.hint.hidden;
          hintBtn.setAttribute("aria-expanded", String(!this.hint.hidden));
          hintBtn.classList.toggle("active", !this.hint.hidden);
        },
      },
      "?",
    );
    this.chips = h("div.chips");
    this.results = h("div.results");
    this.status = h("div.results-status");
    this.orphans = h("button.link.orphans-link", { type: "button", hidden: true, onclick: () => this.onOrphans?.() });
    const topBar = h("div.discover-bar", homeSwitch ?? null, h("div.spacer"), this.orphans);
    this.scroller = h(
      "div.discover-scroll",
      h(
        "div.discover-inner",
        h("div.search-row", h("div.search-box", icon("search"), this.input, hintBtn), this.sort, this.picker.el, this.searchBtn),
        this.hint,
        this.chips,
        this.results,
        this.status,
      ),
    );
    this.el = h("section.discover", topBar, this.scroller);
    void ArxivService.categories().then((cats) => this.renderChips(cats));
    events.downloadProgress.on((d) => {
      const el = this.progress.get(d.arxivId);
      if (el) el.textContent = d.total > 0 ? `下载中 ${Math.round((100 * d.done) / d.total)}%` : `下载中 ${(d.done / 1048576).toFixed(1)} MB`;
    });
    // The cards say whether their paper is in the library as it changes:
    // added, deleted here or elsewhere, or by a sync.
    papers.on((list) => this.syncButtons(list));
    this.scroller.addEventListener("scroll", () => this.maybeMore());
    this.renderWelcome();
  }

  /** setOrphans says how many deleted papers have conversations. */
  setOrphans(n: number) {
    this.orphans.hidden = n === 0;
    clear(this.orphans, icon("message", 14), `已删除论文的对话（${n} 篇）`);
  }

  /** focus focuses the search box, its text selected with select. */
  focus(select = false) {
    // Focusing the search box must not scroll the results back to the top.
    this.input.focus({ preventScroll: true });
    if (select) this.input.select();
  }

  /** hide notes where the results are scrolled to and hides the view without
   * removing sibling readers from the stage. */
  hide() {
    if (this.el.isConnected && !this.el.hidden) this.scrollTop = this.scroller.scrollTop;
    this.el.hidden = true;
  }

  /** attach puts the view in parent (without removing sibling readers), shown
   * and scrolled to where it was. */
  attach(parent: Element) {
    if (this.el.parentNode !== parent) parent.appendChild(this.el);
    this.el.hidden = false;
    if (this.scroller.scrollTop !== this.scrollTop) this.scroller.scrollTop = this.scrollTop;
    // The search of the last launch runs when the view is first shown.
    if (this.restore) {
      const q = this.restore;
      this.restore = "";
      void this.search(q);
    }
  }

  /** remember keeps the last search and its order for the next time the
   * view is shown, here or after a restart. */
  private remember() {
    saveSearch(globalThis.localStorage, { query: this.query || this.input.value.trim(), sort: this.sort.value as SortOrder });
  }

  /** submitSearch runs the query currently in the search box, defaulting new
   * queries back to relevance. */
  private submitSearch() {
    const q = this.input.value.trim();
    if (!q) return;
    this.sort.value = sortForSearch(q, this.query, this.sort.value as SortOrder, this.pendingSort);
    this.pendingSort = false;
    void this.search(q);
  }

  /** searchFor puts a query in the search box and runs it, defaulting to
   * relevance unless another order is asked for (e.g. latestSort for a
   * category). */
  private searchFor(q: string, sort: SortOrder = defaultSort) {
    if (!q) return;
    this.pendingSort = false;
    this.sort.value = sort;
    this.input.value = q;
    void this.search(q);
  }

  /** searchAuthor searches arXiv for an author's papers. */
  searchAuthor(name: string) {
    this.searchFor(authorQuery(name));
  }

  /** searchCategory browses the latest papers in an arXiv subject category. */
  searchCategory(id: string) {
    this.searchFor(categoryQuery(id), latestSort);
  }

  /** searchQuery fills the search box with q and runs the search immediately. */
  searchQuery(q: string) {
    this.searchFor(q.trim());
  }

  private renderChips(cats: Category[]) {
    clear(
      this.chips,
      h("span.muted.small", "最新："),
      cats.map((c) =>
        h("button.chip", { type: "button", title: c.id, onclick: () => this.searchFor(categoryQuery(c.id), latestSort) }, c.name),
      ),
    );
  }

  /** syntaxHint lists the search syntax; clicking an example puts it in
   * the search box. */
  private syntaxHint(): HTMLElement {
    return h(
      "div.search-hint",
      { hidden: true },
      h("div.muted.small", "支持 arXiv 检索语法，不带字段的关键词会在全部字段中查找："),
      h(
        "dl",
        syntaxHints.map(([q, what]) => [
          h("dt", h("button.link", { title: "填入搜索框", onclick: () => ((this.input.value = q), this.focus()) }, q)),
          h("dd", what),
        ]),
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
        h("p.muted", "支持 arXiv 检索语法，例如 ti:transformer AND cat:cs.CL、au:Hinton。也可以直接粘贴 arXiv 链接。点搜索框右侧的 ? 查看全部语法。"),
      ),
    );
  }

  async search(q: string) {
    q = q.trim();
    if (!q) return;
    this.query = q;
    this.restore = "";
    this.remember();
    this.start = 0;
    this.total = 0;
    // The results shown stay, dimmed, until the new ones come, so the list
    // does not flash empty.
    this.results.classList.add("stale");
    await this.fetch();
  }

  private async fetch() {
    const seq = ++this.seq;
    const fresh = this.start === 0;
    this.loading = true;
    if (fresh) this.setSearching(true);
    clear(this.status, h("span.spinner"), fresh ? " 正在搜索…" : " 正在加载…");
    let error: string | undefined;
    let found: Paper[] = [];
    try {
      const res = await ArxivService.search(this.query, this.start, this.sort.value);
      if (seq !== this.seq) return;
      this.total = res.total;
      found = res.papers;
    } catch (err) {
      if (seq !== this.seq) return;
      error = errorMessage(err);
    } finally {
      if (seq === this.seq) {
        this.loading = false;
        this.setSearching(false);
      }
    }
    // A failed search drops the previous one's results too: they are not
    // its own.
    if (fresh) this.replaceResults();
    this.start += found.length;
    for (const p of found) this.results.appendChild(this.card(p));
    const st = fetchStatus(this.start, this.total, found.length, error);
    switch (st.kind) {
      case "empty":
        clear(this.status, "没有找到结果。");
        break;
      case "more":
        clear(this.status, h("button.link", { onclick: () => void this.fetch() }, `加载更多（${st.shown} / ${st.total}）`));
        break;
      case "all":
        clear(this.status, `共 ${st.total} 篇`);
        break;
      case "error":
        clear(this.status, h("span.error", st.message), h("button.link", { onclick: () => void this.fetch() }, "重试"));
        break;
    }
  }

  /** replaceResults empties the results for a new search's, at the top. */
  private replaceResults() {
    clear(this.results);
    this.results.classList.remove("stale");
    this.buttons.clear();
    this.progress.clear();
    this.scroller.scrollTop = 0;
  }

  /** setSearching shows on the search button that a search runs: with
   * the previous results still shown, the status line may be out of view. */
  private setSearching(on: boolean) {
    clear(this.searchBtn, on ? h("span.spinner") : null, "搜索");
  }

  private maybeMore() {
    const scroller = this.scroller;
    if (this.loading || !this.query || this.start >= this.total) return;
    // A failed page waits for 重试 rather than being asked for again on
    // every scroll.
    if (this.status.querySelector(".error")) return;
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 400) void this.fetch();
  }

  private card(p: Paper): HTMLElement {
    const abs = h("p.abstract.clamp", texNode(p.abstract));
    const id = libraryId(p.id);
    const inLib = !!paperById(id);
    const entry: ReadButton = { button: h("button"), add: h("button"), inLib, busy: false };
    entry.button.addEventListener("click", () => void this.fetchPaper(p, entry, true));
    entry.add.addEventListener("click", () => void this.fetchPaper(p, entry, false));
    this.drawButton(entry, inLib);
    this.buttons.set(id, entry);
    const toggle = h(
      "button",
      {
        "aria-expanded": "false",
        onclick: () => {
          const expanded = !abs.classList.toggle("clamp");
          toggle.textContent = toggleLabel(expanded);
          toggle.setAttribute("aria-expanded", String(expanded));
        },
      },
      toggleLabel(false),
    );
    const shown = p.authors.slice(0, 8);
    return h(
      "article.paper-card",
      h("h3", { onclick: () => void this.fetchPaper(p, entry, true) }, texNode(p.title)),
      h(
        "div.authors",
        shown.map((a, i) => [
          i > 0 ? ", " : null,
          h("button.link.author", { type: "button", title: `搜索作者 ${a}`, onclick: () => this.searchFor(authorQuery(a)) }, a),
        ]),
        p.authors.length > 8 ? ` 等 ${p.authors.length} 人` : null,
      ),
      h(
        "div.meta",
        p.categories.slice(0, 3).map((c) =>
          h("button.badge", { type: "button", title: `浏览 ${c} 的最新论文`, onclick: () => this.searchFor(categoryQuery(c), latestSort) }, c),
        ),
        h("span", `${p.id}${p.version}`),
        h("span", (p.published || "").slice(0, 10)),
        p.comment ? h("span.comment", { title: texPlain(p.comment) }, texNode(p.comment)) : null,
      ),
      abs,
      h(
        "div.card-actions",
        entry.button,
        entry.add,
        toggle,
        h("button", { onclick: () => void LibraryService.openExternal(p.absUrl) }, icon("external", 14), "arXiv"),
      ),
    );
  }

  /** drawButton shows whether a card's paper is in the library, unless it
   * is downloading. */
  private drawButton(b: ReadButton, inLib: boolean) {
    b.inLib = inLib;
    if (b.busy) return;
    b.button.disabled = false;
    clear(b.button, icon("book", 14), readLabel(inLib));
    // A paper in the library has nothing left to add.
    b.add.disabled = inLib;
    clear(b.add, icon(inLib ? "check" : "plus", 14), addLabel(inLib));
  }

  private syncButtons(list: readonly LibraryPaper[]) {
    if (!this.buttons.size) return;
    const ids = new Set(list.map((p) => p.id));
    for (const [id, b] of this.buttons) if (b.inLib !== ids.has(id)) this.drawButton(b, ids.has(id));
  }

  /** add downloads a paper into the library, if not there yet, and files a
   * new one in the chosen category. */
  private async add(p: Paper): Promise<{ paper: LibraryPaper; isNew: boolean }> {
    const isNew = !paperById(libraryId(p.id));
    let lp = await LibraryService.addArxiv(p);
    // Only a paper new to the library goes in the chosen category.
    if (isNew) lp = await this.picker.file(lp);
    upsertPaper(lp);
    return { paper: lp, isNew };
  }

  /** fetchPaper adds a paper to the library; with open, the paper is read
   * after, otherwise it only joins the library. */
  private async fetchPaper(p: Paper, entry: ReadButton, open: boolean) {
    if (entry.busy) return;
    entry.busy = true;
    entry.button.disabled = true;
    entry.add.disabled = true;
    const label = h("span", "下载中…");
    this.progress.set(p.id, label);
    clear(open ? entry.button : entry.add, h("span.spinner"), label);
    let added: { paper: LibraryPaper; isNew: boolean } | undefined;
    try {
      added = await this.add(p);
    } catch (err) {
      toast(errorMessage(err), "error", 6000);
    } finally {
      if (this.progress.get(p.id) === label) this.progress.delete(p.id);
      entry.busy = false;
      // Whatever came of it, the buttons say where the paper is now.
      this.drawButton(entry, !!paperById(libraryId(p.id)));
    }
    if (!added) return;
    const lp = added.paper;
    // A paper the user went on to read elsewhere stays open.
    if (open && afterAdd(openPaperId.value) === "open") openPaperId.set(lp.id);
    else
      toast(addedText(lp.title, added.isNew), "success", 8000, {
        label: "打开",
        run: () => paperById(lp.id) && openPaperId.set(lp.id),
      });
  }
}
