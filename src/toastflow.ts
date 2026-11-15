// What toasts do, apart from the page: how long each stays, how a timer
// pauses, and how the stack keeps few and folds repeats together.

export type ToastKind = "info" | "error" | "success";

/** MAX_TOASTS is how many toasts show at once. */
export const MAX_TOASTS = 4;

/** toastLife is how long a toast stays, in ms; Infinity is until closed.
 * Errors stay until closed, so a long one can be read and copied. */
export function toastLife(kind: ToastKind, ms: number): number {
  if (kind === "error") return Infinity;
  return ms > 0 ? ms : Infinity;
}

/** Countdown is a timer that pauses: the time left is kept while paused,
 * and counting goes on from it. Times are passed in, as from
 * performance.now(). */
export class Countdown {
  private left: number;
  private since: number | null = null;

  constructor(ms: number) {
    this.left = ms;
  }

  get running(): boolean {
    return this.since !== null;
  }

  /** start counts from now and returns how long until the end. */
  start(now: number): number {
    if (this.since === null) this.since = now;
    return this.remaining(now);
  }

  /** pause stops counting, keeping the time left. */
  pause(now: number) {
    if (this.since === null) return;
    this.left = Math.max(0, this.left - (now - this.since));
    this.since = null;
  }

  /** reset sets the time left anew, counting on if it was. */
  reset(ms: number, now: number): number {
    this.left = ms;
    if (this.since !== null) this.since = now;
    return this.remaining(now);
  }

  remaining(now: number): number {
    return this.since === null ? this.left : Math.max(0, this.left - (now - this.since));
  }
}

export interface Entry {
  id: number;
  kind: ToastKind;
  message: string;
  /** count is how many toasts this one stands for, shown as ×N; each
   * caller's dismiss takes one away, and it goes at none. */
  count: number;
  /** foldable is false for toasts with an action, which are not folded
   * into another. */
  foldable: boolean;
}

/** ToastStack keeps the toasts that show, oldest first. */
export class ToastStack {
  entries: Entry[] = [];
  private next = 1;

  constructor(private max = MAX_TOASTS) {}

  /** add puts a toast on the stack, or folds it into a showing one with
   * the same kind and message; what is evicted to keep to the most is
   * returned, for the page to take away. */
  add(kind: ToastKind, message: string, foldable = true): { entry: Entry; folded: boolean; evicted: Entry[] } {
    const same = foldable ? this.entries.find((e) => e.foldable && e.kind === kind && e.message === message) : undefined;
    if (same) {
      same.count++;
      // The newest shows last.
      this.entries = [...this.entries.filter((e) => e !== same), same];
      return { entry: same, folded: true, evicted: [] };
    }
    const entry: Entry = { id: this.next++, kind, message, count: 1, foldable };
    this.entries.push(entry);
    const evicted: Entry[] = [];
    while (this.entries.length > this.max) {
      // Errors are kept over the rest, and the new one always shows.
      const old = this.entries.find((e) => e !== entry && e.kind !== "error") ?? this.entries.find((e) => e !== entry)!;
      this.entries = this.entries.filter((e) => e !== old);
      evicted.push(old);
    }
    return { entry, folded: false, evicted };
  }

  /** release takes one of the toasts id stands for away, and says whether
   * it went. */
  release(id: number): boolean {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return false;
    e.count--;
    if (e.count > 0) return false;
    this.remove(id);
    return true;
  }

  /** remove takes the toast away, however many hold it. */
  remove(id: number) {
    this.entries = this.entries.filter((e) => e.id !== id);
  }

  has(id: number): boolean {
    return this.entries.some((e) => e.id === id);
  }
}

/** countText is the ×N after a folded toast's message, "" for one. */
export function countText(count: number): string {
  return count > 1 ? `×${count}` : "";
}

/** quitSyncText is the toast while the library syncs before quitting,
 * with how far it got once that is known. */
export function quitSyncText(s: { done: number; total: number }): string {
  return s.total > 0 ? `正在同步文库，完成后退出… ${s.done} / ${s.total}` : "正在同步文库，完成后退出…";
}
