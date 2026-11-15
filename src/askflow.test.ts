import { describe, expect, it } from "vitest";
import { Generation, failedQuestion, upsertThread, type Outcome } from "./askflow";
import type { Thread, Turn } from "./mygo";

const at = "2026-11-15T00:00:00Z";
const user = (content: string): Turn => ({ role: "user", content, at });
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
    expect(failedQuestion([user("a"), answer("A"), user("b"), answer("", "timeout")])).toBe("b");
  });
  it("counts a stopped answer as failed", () => {
    expect(failedQuestion([user("a"), answer("half", "已停止")])).toBe("a");
  });
  it("is null when the last answer is fine or missing", () => {
    expect(failedQuestion([user("a"), answer("A")])).toBeNull();
    expect(failedQuestion([user("a"), answer("", "x"), user("b")])).toBeNull();
    expect(failedQuestion([answer("", "x")])).toBeNull();
    expect(failedQuestion([])).toBeNull();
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
