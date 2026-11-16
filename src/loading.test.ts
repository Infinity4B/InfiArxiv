import { describe, expect, it } from "vitest";
import { DelayedShow, analyzingText, byteSize, fraction, joinChunks, openingText, preparingShare, preparingText, type Timers } from "./loading";

/** Timers run by hand: advance moves the clock and fires what is due. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set: (fn, ms) => {
      const id = next++;
      due.set(id, { at: now + ms, fn });
      return id;
    },
    clear: (id) => void due.delete(id as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...due]) {
      if (t.at <= now) {
        due.delete(id);
        t.fn();
      }
    }
  };
  return { timers, advance, pending: () => due.size };
}

describe("DelayedShow", () => {
  it("shows only once wanted for the delay", () => {
    const t = fakeTimers();
    const changes: boolean[] = [];
    const d = new DelayedShow(150, (on) => changes.push(on), t.timers);
    d.start();
    expect(d.pending).toBe(true);
    t.advance(149);
    expect(d.shown).toBe(false);
    t.advance(1);
    expect(d.shown).toBe(true);
    expect(changes).toEqual([true]);
  });

  it("never shows for a load over before the delay", () => {
    const t = fakeTimers();
    const changes: boolean[] = [];
    const d = new DelayedShow(150, (on) => changes.push(on), t.timers);
    d.start();
    t.advance(100);
    d.stop();
    t.advance(500);
    expect(d.shown).toBe(false);
    expect(changes).toEqual([]);
    expect(t.pending()).toBe(0);
  });

  it("hides once stopped after showing", () => {
    const t = fakeTimers();
    const changes: boolean[] = [];
    const d = new DelayedShow(150, (on) => changes.push(on), t.timers);
    d.start();
    t.advance(200);
    d.stop();
    expect(changes).toEqual([true, false]);
  });

  it("keeps one timer however often it is started", () => {
    const t = fakeTimers();
    const d = new DelayedShow(150, () => {}, t.timers);
    d.start();
    t.advance(100);
    d.start();
    expect(t.pending()).toBe(1);
    // The delay counts from the first start, not the last.
    t.advance(50);
    expect(d.shown).toBe(true);
    d.start();
    expect(t.pending()).toBe(0);
  });

  it("shows at once when asked, dropping the wait", () => {
    const t = fakeTimers();
    const changes: boolean[] = [];
    const d = new DelayedShow(150, (on) => changes.push(on), t.timers);
    d.start();
    d.now();
    expect(d.shown).toBe(true);
    expect(t.pending()).toBe(0);
    t.advance(500);
    expect(changes).toEqual([true]);
  });

  it("can start again after a stop", () => {
    const t = fakeTimers();
    const changes: boolean[] = [];
    const d = new DelayedShow(150, (on) => changes.push(on), t.timers);
    d.start();
    t.advance(150);
    d.stop();
    d.start();
    t.advance(150);
    expect(changes).toEqual([true, false, true]);
  });
});

describe("fraction", () => {
  it("is the share done, kept within 0 and 1", () => {
    expect(fraction(50, 200)).toBe(0.25);
    expect(fraction(300, 200)).toBe(1);
    expect(fraction(-1, 200)).toBe(0);
  });

  it("is null when the whole is not known", () => {
    expect(fraction(10, null)).toBeNull();
    expect(fraction(10, 0)).toBeNull();
    expect(fraction(10, NaN)).toBeNull();
  });
});

describe("texts", () => {
  it("writes sizes", () => {
    expect(byteSize(512)).toBe("512 B");
    expect(byteSize(2048)).toBe("2 KB");
    expect(byteSize(5 * 1024 * 1024 + 100 * 1024)).toBe("5.1 MB");
  });

  it("tells how far a PDF is read", () => {
    expect(openingText({ loaded: 0, total: null })).toBe("正在打开论文…");
    expect(openingText({ loaded: 1024 * 1024, total: 4 * 1024 * 1024 })).toBe("正在读取论文… 25%");
    expect(openingText({ loaded: 3 * 1024 * 1024, total: null })).toBe("正在读取论文… 3.0 MB");
    expect(openingText({ loaded: 10, total: 10, parsing: true })).toBe("正在打开论文…");
  });

  it("counts the pages analysed", () => {
    expect(analyzingText(3, 12)).toBe("正在分析段落 3/12");
    expect(analyzingText(13, 12)).toBe("正在分析段落 12/12");
    expect(analyzingText(0, 0)).toBe("正在分析段落…");
  });
});

describe("preparing a translation", () => {
  it("tells each stage", () => {
    expect(preparingText({ stage: "start", done: 0, total: 0 })).toBe("正在准备翻译…");
    expect(preparingText({ stage: "analyze", done: 2, total: 8 })).toBe("正在分析段落 2/8");
    expect(preparingText({ stage: "analyze", done: 0, total: 0 })).toBe("正在分析段落…");
    expect(preparingText({ stage: "queue", done: 8, total: 8 })).toBe("正在加入翻译队列…");
  });

  it("fills the bar with the pages analysed, then wholly", () => {
    expect(preparingShare({ stage: "start", done: 0, total: 8 })).toBe(0);
    expect(preparingShare({ stage: "analyze", done: 2, total: 8 })).toBe(0.25);
    expect(preparingShare({ stage: "analyze", done: 0, total: 0 })).toBe(0);
    expect(preparingShare({ stage: "queue", done: 0, total: 0 })).toBe(1);
  });
});

describe("joinChunks", () => {
  it("joins chunks in order", () => {
    const out = joinChunks([new Uint8Array([1, 2]), new Uint8Array([3])], 3);
    expect([...out]).toEqual([1, 2, 3]);
  });

  it("keeps a single whole chunk as it is", () => {
    const c = new Uint8Array([1, 2, 3]);
    expect(joinChunks([c], 3)).toBe(c);
  });
});
