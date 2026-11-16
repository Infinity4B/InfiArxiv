// ViewStatus is what a reader view shows in place of its pages while they
// are not there: that the paper is opening, how far, or why it could not
// be opened, with what to do about it.
import { DelayedShow, SHOW_DELAY_MS, fraction, openingText, type LoadProgress } from "./loading";
import { clear, h, icon, setText } from "./ui";

export interface StatusAction {
  label: string;
  icon: string;
  run: () => void;
  primary?: boolean;
  danger?: boolean;
}

export class ViewStatus {
  // Chinese text, in a view whose lang is "en" (see PdfView).
  readonly el = h("div.view-status", { hidden: true, lang: "zh-CN" });
  private delay = new DelayedShow(SHOW_DELAY_MS, (on) => {
    this.el.hidden = !on;
  });
  /** Counts what the status was asked to show: a load's progress and its
   * end only touch the status if it still shows that load. */
  private seq = 0;
  /** The label of the loading state shown, if one is. */
  private label: string | null = null;
  private text: HTMLElement | null = null;
  private fill: HTMLElement | null = null;
  private bar: HTMLElement | null = null;

  /** loading shows, unless it is over sooner (SHOW_DELAY_MS), that the
   * view is opening; the number it returns is for progress and done. */
  loading(label = "正在打开论文…"): number {
    const seq = ++this.seq;
    // Asked again for what it shows, it goes on showing it, for the
    // latest asking.
    if (this.label === label && this.text && this.bar && this.fill) {
      setText(this.text, "textContent", label);
      this.bar.classList.add("indeterminate");
      this.fill.style.width = "";
      return seq;
    }
    this.label = label;
    this.text = h("span.view-status-text", label);
    this.fill = h("div.fill");
    this.bar = h("div.bar.indeterminate", this.fill);
    clear(this.el, h("div.view-status-box.loading", { role: "status" }, h("span.spinner"), this.text, this.bar));
    this.delay.start();
    return seq;
  }

  /** progress tells how far the load is: a share of the bytes read, or,
   * not knowing it, a bar that only moves. */
  progress(seq: number, p: LoadProgress) {
    if (seq !== this.seq || !this.text || !this.fill || !this.bar) return;
    setText(this.text, "textContent", openingText(p));
    const f = p.parsing ? null : fraction(p.loaded, p.total);
    this.bar.classList.toggle("indeterminate", f === null);
    const width = f === null ? "" : `${Math.round(f * 100)}%`;
    if (this.fill.style.width !== width) this.fill.style.width = width;
  }

  /** failed shows at once why the view could not open, and what can be
   * done; with a number, only if the status still shows that load. */
  failed(seq: number | null, title: string, reason: string, actions: StatusAction[]) {
    if (seq !== null && seq !== this.seq) return;
    ++this.seq;
    this.label = null;
    this.text = this.fill = this.bar = null;
    clear(
      this.el,
      h(
        "div.view-status-box.failed",
        { role: "alert" },
        icon("alert", 22),
        h("div.view-status-title", title),
        reason ? h("div.view-status-reason", reason) : null,
        h(
          "div.view-status-actions",
          actions.map((a) =>
            h("button", { class: [a.primary && "primary", a.danger && "danger"].filter(Boolean).join(" "), onclick: a.run }, icon(a.icon, 14), a.label),
          ),
        ),
      ),
    );
    this.delay.now();
    // Retry is where the keyboard goes, if focus was nowhere in particular.
    if (document.activeElement === document.body || !document.activeElement) {
      this.el.querySelector<HTMLButtonElement>("button.primary")?.focus({ preventScroll: true });
    }
  }

  /** done takes the status away once the load it shows is over. */
  done(seq: number) {
    if (seq === this.seq) this.clear();
  }

  /** clear takes away whatever the status shows. */
  clear() {
    ++this.seq;
    this.delay.stop();
    this.label = null;
    this.text = this.fill = this.bar = null;
    clear(this.el);
  }

  /** failing tells whether the status shows a failure. */
  get failing(): boolean {
    return !!this.el.querySelector(".failed");
  }
}
