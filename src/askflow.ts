// The assistant panel's bookkeeping that needs no page: retrying a failed
// answer, and the answer being generated.
import type { Thread, Turn } from "./mygo";

/**
 * failedQuestion returns the question whose answer, the last turn, failed
 * or was stopped: what a retry asks again. It is null when there is none.
 */
export function failedQuestion(turns: Turn[]): string | null {
  const a = turns.at(-1);
  const q = turns.at(-2);
  if (!a || !q || a.role !== "assistant" || !a.error || q.role !== "user") return null;
  return q.content;
}

/** upsertThread puts t first in threads, in place of its older copy. */
export function upsertThread(threads: Thread[], t: Thread): Thread[] {
  return [t, ...threads.filter((x) => x.id !== t.id)];
}

interface Closable {
  close(): void;
}

/** Outcome is how an answer's call ended: with its thread or an error. */
export type Outcome = { thread: Thread; error?: undefined } | { thread?: undefined; error: unknown };

/**
 * Generation is the answer being generated, one at a time.
 *
 * The panel's rule for it: whatever leaves the thread being answered (opening
 * another thread, starting a new one, asking about a new selection, deleting
 * the thread) first stops the answer and waits until the backend has saved
 * it, partial and marked stopped, in its own thread; then does what was asked.
 * Switching papers stops it too, without waiting. Hiding the panel or
 * looking at the history leaves the thread open, and the answer goes on.
 */
export class Generation {
  private ch: Closable | null = null;
  private done: Promise<void> = Promise.resolve();
  /** thread is the thread being answered. */
  thread: Thread | null = null;

  get active(): boolean {
    return this.ch !== null;
  }

  /**
   * run makes call, which answers into thread through ch, the answer being
   * generated. then gets its outcome once it is no longer active; the
   * promise run returns settles after then has run.
   */
  run(thread: Thread, ch: Closable, call: Promise<Thread>, then: (o: Outcome) => void): Promise<void> {
    this.thread = thread;
    this.ch = ch;
    const handled = call
      .then(
        (t): Outcome => ({ thread: t }),
        (error: unknown): Outcome => ({ error }),
      )
      .then((o) => {
        if (this.ch === ch) {
          this.ch = null;
          this.thread = null;
        }
        then(o);
      });
    // A failing then is the caller's to see; stop only waits for it.
    this.done = handled.catch(() => {});
    return handled;
  }

  /**
   * stop stops the answer being generated, if any, and settles once its
   * call has ended and been handled. It reports whether there was one.
   */
  async stop(): Promise<boolean> {
    if (!this.ch) return false;
    this.ch.close();
    await this.done;
    return true;
  }
}
