// The assistant panel's bookkeeping that needs no page: the quick actions,
// retrying a failed answer, and the answer being generated.
import type { Thread, Turn } from "./mygo";
import { shiftLabel } from "./platform";
import { languageNames } from "./state";

/** Question is what is asked: question goes to the model, and label, if
 * any, is what the conversation shows for it. */
export interface Question {
  question: string;
  label?: string;
}

export interface QuickAction {
  /** label names the action on its button. */
  label: string;
  icon: string;
  /** ask is what the action asks, translating into the language tagged
   * target, the translation's target language. */
  ask(target: string): Question;
}

/** afterChinese names the language tagged tag after Chinese text and
 * before full-width punctuation or the end: a space between, unless the
 * name is written in CJK characters. */
function afterChinese(tag: string): string {
  const name = languageNames[tag] ?? tag;
  return /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(name) ? name : ` ${name}`;
}

export const quickActions: QuickAction[] = [
  {
    label: "解释",
    icon: "sparkles",
    ask: () => ({ question: "请解释这段内容的含义，以及它在论文论证中的作用。", label: "解释这段" }),
  },
  {
    label: "翻译",
    icon: "languages",
    ask: (target) => {
      const lang = afterChinese(target);
      return { question: `请把这段内容准确地翻译成${lang}，并对关键术语给出简要说明。`, label: `翻译成${lang}` };
    },
  },
  {
    label: "公式",
    icon: "book",
    ask: () => ({ question: "请逐一解释这段中出现的公式、变量和符号在本文中的具体含义。", label: "解释这段的公式和符号" }),
  },
  { label: "总结", icon: "list", ask: () => ({ question: "用几句话概括这段内容的要点。", label: "总结这段" }) },
];

/** shownText is what the conversation shows for turn: a quick action's
 * label in place of its question. */
export function shownText(turn: Turn): string {
  return turn.label || turn.content;
}

/**
 * failedQuestion returns the question turn whose answer, the last turn,
 * failed or was stopped: what a retry asks again. It is null when there is
 * none.
 */
export function failedQuestion(turns: Turn[]): Turn | null {
  const a = turns.at(-1);
  const q = turns.at(-2);
  if (!a || !q || a.role !== "assistant" || !a.error || q.role !== "user") return null;
  return q;
}

/** lineWidth is about how many Latin letters a line of the narrowest
 * panel holds; CJK characters take two. */
const lineWidth = 40;
const wide = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/** width is about how much of a line of the panel c takes, in Latin
 * letters. */
function width(c: string): number {
  return wide.test(c) ? 2 : 1;
}

/** textWidth is about how much of a line of the panel s takes, in Latin
 * letters. */
export function textWidth(s: string): number {
  return Array.from(s).reduce((n, c) => n + width(c), 0);
}

/**
 * excerpt is the start of a long selection, which its card shows folded:
 * about lines lines of the narrowest panel, a line break taking a line. It
 * is null when text is no longer.
 */
export function excerpt(text: string, lines = 6): string | null {
  const chars = Array.from(text);
  let used = 0;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    used += c === "\n" ? lineWidth : width(c);
    if (used > lines * lineWidth) return chars.slice(0, i).join("").trimEnd() + "…";
  }
  return null;
}

/** What the panel shows, for the input's placeholder. */
export interface InputState {
  /** A paper's conversations are open, of the library or a deleted one. */
  paper: boolean;
  /** The paper was deleted: its conversations go on, but none start. */
  deleted: boolean;
  /** A conversation is open. */
  thread: boolean;
  /** A question about a selection is being written. */
  selection: boolean;
}

/**
 * placeholder is what the empty input says: what a question there asks
 * about, then on a line of its own the keys that send it. Each line fits
 * the narrowest panel.
 */
export function placeholder(s: InputState): string {
  const what = !s.paper
    ? "打开一篇论文后提问"
    : s.thread
      ? "继续追问…"
      : s.deleted
        ? "只能继续已有的对话"
        : s.selection
          ? "就划选的内容提问…"
          : "问关于这篇论文的问题…";
  return `${what}\nEnter 发送，${shiftLabel()}Enter 换行`;
}

/** upsertThread puts t first in threads, in place of its older copy. */
export function upsertThread(threads: Thread[], t: Thread): Thread[] {
  return [t, ...threads.filter((x) => x.id !== t.id)];
}

/** The seconds after which the wait shows that the answer can be stopped. */
const longWait = 60;

/** waitingText is what the answer shows before its first token, after
 * seconds seconds of waiting; past a minute it adds that the answer can be
 * stopped. */
export function waitingText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return s >= longWait ? `等待回复… 已等待 ${s} 秒，可以点击停止` : `等待回复… 已等待 ${s} 秒`;
}

/**
 * WaitTicker counts the seconds of a wait for an answer's first token and
 * shows waitingText through show, checking twice a second so that no second
 * is skipped, until stopped. Once stopped it never shows again, so a
 * timer left over from a finished answer cannot write into a newer one.
 */
export class WaitTicker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private from = 0;

  constructor(
    private show: (text: string) => void,
    private now: () => number = () => performance.now(),
  ) {}

  get running(): boolean {
    return this.timer !== null;
  }

  /** text is what the wait shows now. */
  get text(): string {
    return waitingText((this.now() - this.from) / 1000);
  }

  start() {
    this.stop();
    this.from = this.now();
    this.timer = setInterval(() => this.show(this.text), 500);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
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
