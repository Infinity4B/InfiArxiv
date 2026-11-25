// The reader's outline panel (#78): lists a PDF's bookmarks (outline.ts),
// highlights the section currently in view, and jumps to a chosen entry.
import { byKeyboard, menuKey, openLayer } from "./keys";
import { currentEntry, type OutlineEntry, type PagePlace } from "./outline";
import { clear, h, iconButton } from "./ui";

interface OutlineHost {
  /** Jumps to a bookmark's destination in the open paper. */
  goToDest(dest: string | unknown[]): void;
  /** Opens a bookmark's external URL in the browser. */
  openUrl(url: string): void;
  /** Told whenever the panel opens or closes. */
  onToggle?: (open: boolean) => void;
}

/** Max indentation depth shown, so deeply nested outlines keep room for text. */
const MAX_DEPTH = 5;

export class OutlinePanel {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private entries: OutlineEntry[] = [];
  /** One element per entry, indexed with entries, for highlighting the active section. */
  private entryEls: HTMLElement[] = [];
  /** The interactive entries, for keyboard navigation (menuKey). */
  private items: HTMLButtonElement[] = [];
  private active = -1;
  private offLayer: (() => void) | null = null;

  constructor(private host: OutlineHost) {
    this.list = h("div.outline-list", { role: "list", "aria-label": "目录" });
    this.el = h(
      "aside.outline-panel",
      { hidden: true, "aria-label": "目录" },
      h("div.outline-head", h("span.outline-head-title", "目录"), iconButton("x", "关闭目录 (Esc)", () => this.close())),
      this.list,
    );
    this.list.addEventListener("keydown", (e) => {
      if (menuKey(e, this.items)) e.preventDefault();
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  get hasEntries(): boolean {
    return this.entries.length > 0;
  }

  /** setEntries shows a paper's outline, or clears and closes the panel when
   * the paper has none. */
  setEntries(entries: OutlineEntry[]) {
    this.entries = entries;
    this.entryEls = [];
    this.items = [];
    this.active = -1;
    if (!entries.length) {
      clear(this.list);
      this.close();
      return;
    }
    const nodes = entries.map((e) => {
      const depth = String(Math.min(e.depth, MAX_DEPTH));
      const title = h("span.outline-title", { class: e.bold ? "bold" : "" }, e.title);
      const page = e.at?.page ? h("span.outline-page", String(e.at.page)) : null;
      if (!e.dest && !e.url) {
        const group = h("div.outline-group", { role: "listitem", title: e.title, style: `--depth: ${depth}` }, title);
        this.entryEls.push(group);
        return group;
      }
      const btn = h(
        "button.outline-item",
        {
          type: "button",
          role: "listitem",
          title: e.title,
          style: `--depth: ${depth}`,
          onclick: () => this.pick(e),
        },
        title,
        page,
      );
      this.entryEls.push(btn);
      this.items.push(btn);
      return btn;
    });
    clear(this.list, nodes);
  }

  /** open shows the panel, highlighting the section currently in view. */
  open(here?: PagePlace | null, returnFocus?: HTMLElement | null) {
    if (!this.entries.length || this.isOpen) return;
    this.el.hidden = false;
    this.offLayer = openLayer(this.el, () => this.close(), returnFocus);
    if (here) this.highlight(here, true);
    this.host.onToggle?.(true);
    if (byKeyboard()) {
      const cur = this.active >= 0 ? this.entryEls[this.active] : undefined;
      (cur instanceof HTMLButtonElement ? cur : this.items[0])?.focus();
    }
  }

  /** close hides the panel and takes it off the Esc layers. */
  close() {
    if (!this.isOpen) return;
    this.el.hidden = true;
    const off = this.offLayer;
    this.offLayer = null;
    off?.();
    this.host.onToggle?.(false);
  }

  /** suspend detaches the Esc layer when this tab goes to the background,
   * leaving the panel open for when the user switches back. */
  suspend() {
    const off = this.offLayer;
    this.offLayer = null;
    off?.();
  }

  /** resume re-registers the Esc layer when this tab becomes active again. */
  resume(returnFocus?: HTMLElement | null) {
    if (!this.isOpen || this.offLayer) return;
    this.offLayer = openLayer(this.el, () => this.close(), returnFocus);
  }

  dispose() {
    this.close();
  }

  toggle(here?: PagePlace | null, returnFocus?: HTMLElement | null) {
    if (this.isOpen) this.close();
    else this.open(here, returnFocus);
  }

  /** highlight marks the section the reader is currently in, and scrolls
   * it into view when the panel is open. */
  highlight(here: PagePlace, center = false) {
    if (!this.entries.length) return;
    const i = currentEntry(this.entries, here);
    const changed = i !== this.active;
    if (changed) {
      const prev = this.active >= 0 ? this.entryEls[this.active] : undefined;
      if (prev) {
        prev.classList.remove("active");
        prev.removeAttribute("aria-current");
      }
      this.active = i;
      const next = i >= 0 ? this.entryEls[i] : undefined;
      if (next) {
        next.classList.add("active");
        next.setAttribute("aria-current", "location");
      }
    }
    if (this.isOpen && i >= 0 && (changed || center)) {
      this.entryEls[i]?.scrollIntoView({ block: center ? "center" : "nearest" });
    }
  }

  private pick(e: OutlineEntry) {
    if (e.dest) this.host.goToDest(e.dest);
    else if (e.url) this.host.openUrl(e.url);
    // In a narrow reader the panel floats over the pages: close it so the
    // destination is not covered.
    if (this.isOpen && getComputedStyle(this.el).position === "absolute") this.close();
  }
}
