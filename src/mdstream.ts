// An answer's Markdown shown as it streams in: the blocks that are done are
// rendered and put in the page once, and stay there, so what is read or
// selected in them is left alone; only the block being written is rendered
// again.
import { kept, splitBlocks } from "./mdblocks";
import { normalizeMath, renderMarkdown, renderNormalized } from "./markdown";

interface Shown {
  src: string;
  html: string;
  /** nodes is how many of the element's child nodes show it. */
  nodes: number;
}

export class StreamingMarkdown {
  /** The done blocks, in order, as shown. */
  private blocks: Shown[] = [];
  private tail: Shown = { src: "", html: "", nodes: 0 };
  private el: HTMLElement | null = null;
  private text = "";

  /** mount shows the answer in el, a .md element, in place of what it
   * shows: the blocks rendered so far are not rendered again. */
  mount(el: HTMLElement) {
    this.el = el;
    el.replaceChildren();
    for (const b of this.blocks) b.nodes = insert(el, b.html);
    this.tail.nodes = insert(el, this.tail.html);
    el.append(cursor());
  }

  /** update shows text, the answer so far, rendering only what changed. */
  update(text: string) {
    this.text = text;
    const el = this.el;
    if (!el) return;
    const { done, tail } = splitBlocks(normalizeMath(text));
    const k = kept(
      this.blocks.map((b) => b.src),
      done,
    );
    // What stays is the blocks kept; the rest goes, and is rendered anew.
    const stay = this.blocks.slice(0, k).reduce((n, b) => n + b.nodes, 0);
    while (el.childNodes.length > stay) el.lastChild!.remove();
    this.blocks.length = k;
    for (const src of done.slice(k)) {
      const html = renderNormalized(src);
      this.blocks.push({ src, html, nodes: insert(el, html) });
    }
    if (tail !== this.tail.src) this.tail = { src: tail, html: tail ? renderNormalized(tail) : "", nodes: 0 };
    this.tail.nodes = insert(el, this.tail.html);
    el.append(cursor());
  }

  /**
   * finish shows text, the whole answer, without the cursor, as rendering
   * it whole does: in place when the blocks shown render to the same, so
   * what is selected in them stays selected.
   */
  finish(text: string) {
    const el = this.el;
    if (!el) return;
    if (text !== this.text) this.update(text);
    const whole = renderMarkdown(text);
    el.querySelector(":scope > .cursor")?.remove();
    if (this.blocks.map((b) => b.html).join("") + this.tail.html !== whole) el.innerHTML = whole;
  }
}

/** insert adds html at the end of el, and returns how many nodes it
 * added. */
function insert(el: HTMLElement, html: string): number {
  const n = el.childNodes.length;
  if (html) el.insertAdjacentHTML("beforeend", html);
  return el.childNodes.length - n;
}

function cursor(): HTMLElement {
  const c = document.createElement("span");
  c.className = "cursor";
  return c;
}
