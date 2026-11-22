// Going back to where a jump left from (#78): the places a paper's links,
// its outline and page numbers took the reader away from, and reading a
// page number typed in.

/** A place in a paper, as PdfView.viewState gives it: the page at the
 * view's top edge, the fraction of it above the edge, and the fraction of
 * its width left of the view's centre. */
export interface Place {
  page: number;
  top: number;
  x: number;
}

/** How many places back the history keeps. */
const HISTORY_MAX = 100;

/** Two places closer than this, down or across the page (as fractions of
 * it), are the same: a few lines apart. */
const NEAR_TOP = 0.01;
const NEAR_X = 0.05;

/** samePlace tells whether two places show the same part of a page. */
export function samePlace(a: Place, b: Place): boolean {
  return a.page === b.page && Math.abs(a.top - b.top) < NEAR_TOP && Math.abs(a.x - b.x) < NEAR_X;
}

/**
 * NavHistory is the history of one paper's jumps, as a browser keeps one:
 * push notes the place a jump leaves, back returns there, and forward
 * goes on again to where back came from, until a new jump forgets it.
 */
export class NavHistory<T extends Place = Place> {
  private behind: T[] = [];
  private ahead: T[] = [];
  private listeners = new Set<() => void>();

  constructor(private max = HISTORY_MAX) {}

  get canBack(): boolean {
    return this.behind.length > 0;
  }

  get canForward(): boolean {
    return this.ahead.length > 0;
  }

  /** push notes the place a jump leaves from. The places gone back from
   * are forgotten; a place the same as the last one noted replaces it. */
  push(from: T) {
    const last = this.behind[this.behind.length - 1];
    if (last && samePlace(last, from)) this.behind[this.behind.length - 1] = from;
    else this.behind.push(from);
    if (this.behind.length > this.max) this.behind.splice(0, this.behind.length - this.max);
    this.ahead = [];
    this.changed();
  }

  /** back returns the place to go back to, noting here to come forward to
   * again; places the same as here are passed over, as going there would
   * not move. Undefined when there is none. */
  back(here: T): T | undefined {
    return this.step(this.behind, this.ahead, here);
  }

  /** forward returns the place back came from, noting here to go back to. */
  forward(here: T): T | undefined {
    return this.step(this.ahead, this.behind, here);
  }

  private step(from: T[], to: T[], here: T): T | undefined {
    let i = from.length - 1;
    while (i >= 0 && samePlace(from[i]!, here)) i--;
    if (i < 0) return undefined;
    const place = from[i]!;
    from.length = i;
    const last = to[to.length - 1];
    if (!last || !samePlace(last, here)) to.push(here);
    this.changed();
    return place;
  }

  /** clear forgets every place, as another paper opens. */
  clear() {
    if (!this.behind.length && !this.ahead.length) return;
    this.behind = [];
    this.ahead = [];
    this.changed();
  }

  /** on calls fn whenever going back or forward becomes possible or not,
   * or the places change; it returns a function that stops it. */
  on(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }
}

/** parsePage reads a page number typed in, with full-width digits as an
 * input method types them, and returns it if the paper has that page;
 * null if it is not a number of one. */
export function parsePage(text: string, total: number): number | null {
  const s = text.normalize("NFKC").trim();
  if (!/^\d{1,6}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= total ? n : null;
}
