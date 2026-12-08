import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Generation, excerpt, failedQuestion, placeholder, quickActions, shownText, textWidth, upsertThread, WaitTicker, waitingText, type InputState, type Outcome } from "./askflow";
import type { Thread, Turn } from "./mygo";

const at = "2026-11-15T00:00:00Z";
const user = (content: string, label?: string): Turn => ({ role: "user", content, label, at });
const answer = (content: string, error?: string): Turn => ({ role: "assistant", content, error, at });
const thread = (id: string, turns: Turn[] = []): Thread => ({
  id,
  paperId: "p",
  selection: { text: "", page: 1, view: "original", before: "", after: "" },
  model: "m",
  turns,
  createdAt: at,
  updatedAt: at,
});

describe("failedQuestion", () => {
  it("finds the question of a failed last answer", () => {
    expect(failedQuestion([user("a"), answer("A"), user("b"), answer("", "timeout")])?.content).toBe("b");
  });
  it("counts a stopped answer as failed", () => {
    expect(failedQuestion([user("a"), answer("half", "已停止")])?.content).toBe("a");
  });
  it("gives a quick action's whole question with its label", () => {
    const q = failedQuestion([user("请解释这段内容……", "解释这段"), answer("", "timeout")]);
    expect(q).toMatchObject({ content: "请解释这段内容……", label: "解释这段" });
  });
  it("is null when the last answer is fine or missing", () => {
    expect(failedQuestion([user("a"), answer("A")])).toBeNull();
    expect(failedQuestion([user("a"), answer("", "x"), user("b")])).toBeNull();
    expect(failedQuestion([answer("", "x")])).toBeNull();
    expect(failedQuestion([])).toBeNull();
  });
});

describe("quick actions", () => {
  const action = (label: string) => quickActions.find((a) => a.label === label)!;

  it("show a short label and send the whole question", () => {
    for (const a of quickActions) {
      const q = a.ask("zh-Hans");
      expect(q.label).toBeTruthy();
      expect(q.question.length).toBeGreaterThan(q.label!.length);
    }
    expect(action("解释").ask("zh-Hans")).toEqual({ question: "请解释这段内容的含义，以及它在论文论证中的作用。", label: "解释这段" });
  });

  it("translate into the translation's target language", () => {
    expect(action("翻译").ask("zh-Hans")).toEqual({ question: "请把这段内容准确地翻译成简体中文，并对关键术语给出简要说明。", label: "翻译成简体中文" });
    expect(action("翻译").ask("ja")).toEqual({ question: "请把这段内容准确地翻译成日本語，并对关键术语给出简要说明。", label: "翻译成日本語" });
    expect(action("翻译").ask("en")).toEqual({ question: "请把这段内容准确地翻译成 English，并对关键术语给出简要说明。", label: "翻译成 English" });
    // A language without a name is named by its tag.
    expect(action("翻译").ask("nl").label).toBe("翻译成 nl");
  });
});

describe("shownText", () => {
  it("shows a quick action's label in place of its question", () => {
    expect(shownText(user("请解释这段内容……", "解释这段"))).toBe("解释这段");
  });
  it("shows typed questions, and those of old threads, as they are", () => {
    expect(shownText(user("这段在讲什么？"))).toBe("这段在讲什么？");
    expect(shownText(user("这段在讲什么？", ""))).toBe("这段在讲什么？");
  });
});

describe("excerpt", () => {
  it("leaves a short selection whole", () => {
    expect(excerpt("Algorithm 1 sorts the keys.")).toBeNull();
    expect(excerpt("a".repeat(240))).toBeNull();
  });
  it("cuts a long one, counting CJK characters as two letters", () => {
    expect(excerpt("a".repeat(241))).toBe("a".repeat(240) + "…");
    expect(excerpt("字".repeat(121))).toBe("字".repeat(120) + "…");
    expect(excerpt("word ".repeat(60))).toBe(("word ".repeat(48)).trimEnd() + "…");
  });
  it("counts a line break as a line", () => {
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    expect(excerpt(lines)).toBe("line 0\nline 1\nline 2\nline 3\nline 4\nline 5…");
  });
  it("does not split a character made of two code units", () => {
    expect(excerpt("𝑥".repeat(241))).toBe("𝑥".repeat(240) + "…");
  });
});

describe("upsertThread", () => {
  it("puts the thread first in place of its old copy", () => {
    const a = thread("a");
    const b = thread("b");
    const b2 = thread("b", [user("q")]);
    expect(upsertThread([a, b], b2)).toEqual([b2, a]);
    expect(upsertThread([a], b)).toEqual([b, a]);
  });
});

/** call is an answer's call the test ends by hand. */
function call() {
  let resolve!: (t: Thread) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<Thread>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

describe("Generation", () => {
  it("stops nothing when idle", async () => {
    expect(await new Generation().stop()).toBe(false);
  });

  it("is active while the call runs and hands over its thread", async () => {
    const g = new Generation();
    const c = call();
    const t = thread("");
    const outcomes: Outcome[] = [];
    const done = g.run(t, { close() {} }, c.promise, (o) => outcomes.push(o));
    expect(g.active).toBe(true);
    expect(g.thread).toBe(t);
    const saved = thread("t1");
    c.resolve(saved);
    await done;
    expect(g.active).toBe(false);
    expect(g.thread).toBeNull();
    expect(outcomes).toEqual([{ thread: saved }]);
  });

  it("stop closes the channel and waits until the outcome is handled", async () => {
    const g = new Generation();
    const c = call();
    const log: string[] = [];
    void g.run(thread("t1"), { close: () => (log.push("close"), c.resolve(thread("t1"))) }, c.promise, (o) => {
      log.push(`then active=${g.active} id=${o.thread?.id}`);
    });
    const stopped = await g.stop();
    log.push("stopped");
    expect(stopped).toBe(true);
    expect(log).toEqual(["close", "then active=false id=t1", "stopped"]);
    expect(await g.stop()).toBe(false);
  });

  it("hands over a failure", async () => {
    const g = new Generation();
    const c = call();
    let got: unknown;
    const done = g.run(thread("t1"), { close() {} }, c.promise, (o) => (got = o.error));
    c.reject(new Error("没有设置模型"));
    await done;
    expect((got as Error).message).toBe("没有设置模型");
  });

  it("stop still settles when handling the outcome throws", async () => {
    const g = new Generation();
    const c = call();
    const done = g.run(thread("t1"), { close: () => c.resolve(thread("t1")) }, c.promise, () => {
      throw new Error("boom");
    });
    await expect(g.stop()).resolves.toBe(true);
    await expect(done).rejects.toThrow("boom");
  });
});

describe("placeholder", () => {
  const base: InputState = { paper: true, deleted: false, thread: false, selection: false };
  const what = (s: Partial<InputState>) => placeholder({ ...base, ...s }).split("\n")[0];
  const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

  afterEach(() => {
    if (origWindowDescriptor) Object.defineProperty(globalThis, "window", origWindowDescriptor);
    else delete (globalThis as { window?: unknown }).window;
  });

  it("says what a question asks about", () => {
    expect(what({ paper: false })).toBe("打开一篇论文后提问");
    expect(what({})).toBe("问关于这篇论文的问题…");
    expect(what({ selection: true })).toBe("就划选的内容提问…");
    expect(what({ thread: true, selection: true })).toBe("继续追问…");
    expect(what({ deleted: true })).toBe("只能继续已有的对话");
    expect(what({ deleted: true, thread: true })).toBe("继续追问…");
  });

  it("names the keys on a line of their own", () => {
    expect(placeholder(base).split("\n")).toEqual(["问关于这篇论文的问题…", "Enter 发送，⇧Enter 换行"]);

    Object.defineProperty(globalThis, "window", { value: { mygo: { platform: "win32" } }, configurable: true, writable: true });
    expect(placeholder(base).split("\n")).toEqual(["问关于这篇论文的问题…", "Enter 发送，Shift+Enter 换行"]);
  });

  it("fits each line in the input of the narrowest panel", () => {
    // The input of a 300px panel holds about 30 Latin letters a line.
    const states: Partial<InputState>[] = [{ paper: false }, {}, { selection: true }, { thread: true }, { deleted: true }];
    for (const s of states) for (const line of placeholder({ ...base, ...s }).split("\n")) expect(textWidth(line)).toBeLessThanOrEqual(26);

    Object.defineProperty(globalThis, "window", { value: { mygo: { platform: "win32" } }, configurable: true, writable: true });
    for (const s of states) for (const line of placeholder({ ...base, ...s }).split("\n")) expect(textWidth(line)).toBeLessThanOrEqual(30);
  });
});

describe("textWidth", () => {
  it("counts CJK characters and full-width punctuation as two", () => {
    expect(textWidth("ab")).toBe(2);
    expect(textWidth("论文")).toBe(4);
    expect(textWidth("a，b")).toBe(4);
  });
});

describe("waitingText", () => {
  it("counts the seconds waited", () => {
    expect(waitingText(0)).toBe("等待回复… 已等待 0 秒");
    expect(waitingText(7.9)).toBe("等待回复… 已等待 7 秒");
    expect(waitingText(59)).toBe("等待回复… 已等待 59 秒");
  });
  it("says the answer can be stopped after a minute", () => {
    expect(waitingText(60)).toBe("等待回复… 已等待 60 秒，可以点击停止");
    expect(waitingText(125)).toBe("等待回复… 已等待 125 秒，可以点击停止");
  });
  it("never shows a negative wait", () => {
    expect(waitingText(-3)).toBe("等待回复… 已等待 0 秒");
  });
});

describe("WaitTicker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shows each second waited, and the hint after a minute", () => {
    const shown: string[] = [];
    const w = new WaitTicker((t) => shown.push(t));
    w.start();
    expect(w.text).toBe("等待回复… 已等待 0 秒");
    vi.advanceTimersByTime(2000);
    expect(shown.at(-1)).toBe("等待回复… 已等待 2 秒");
    vi.advanceTimersByTime(58_000);
    expect(shown.at(-1)).toBe("等待回复… 已等待 60 秒，可以点击停止");
    expect(w.running).toBe(true);
  });
  it("shows nothing once stopped", () => {
    const shown: string[] = [];
    const w = new WaitTicker((t) => shown.push(t));
    w.start();
    vi.advanceTimersByTime(1000);
    const n = shown.length;
    w.stop();
    vi.advanceTimersByTime(10_000);
    expect(shown).toHaveLength(n);
    expect(w.running).toBe(false);
  });
  it("counts from its latest start", () => {
    const w = new WaitTicker(() => {});
    w.start();
    vi.advanceTimersByTime(5000);
    w.start();
    expect(w.text).toBe("等待回复… 已等待 0 秒");
  });
});
