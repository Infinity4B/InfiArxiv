import { describe, expect, it } from "vitest";
import {
  ASSISTANT_WIDTH,
  SIDEBAR_WIDTH,
  SPLIT_KEY,
  SPLIT_RATIO,
  SplitMemory,
  ViewMemory,
  clampRatio,
  clampWidth,
  parseRatio,
  ratioAt,
  ratioKey,
  parseChrome,
  parseViews,
  paperView,
  rememberView,
  startMode,
  startPlace,
  type KeyValue,
  type PaperView,
  type PaperViews,
} from "./viewmemory";

const view = (o: Partial<PaperView> = {}): PaperView => ({ mode: "original", scale: 1.2, fit: false, page: 3, top: 0.25, x: 0.5, ...o });

class Store implements KeyValue {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
}

describe("paperView", () => {
  it("reads a view, bringing what is out of range into it", () => {
    expect(paperView({ mode: "split", scale: 99, fit: true, page: 4.7, top: 2, x: -1 })).toEqual({
      mode: "split",
      scale: 5,
      fit: true,
      page: 4,
      top: 1,
      x: 0,
    });
  });

  it("refuses what is not a view", () => {
    expect(paperView(null)).toBeUndefined();
    expect(paperView({ mode: "sideways", scale: 1, page: 1 })).toBeUndefined();
    expect(paperView({ mode: "original", scale: "1", page: 1 })).toBeUndefined();
    expect(paperView({ mode: "original", scale: 1, page: 0 })).toBeUndefined();
  });

  it("fills in a place missing from an older entry", () => {
    expect(paperView({ mode: "hover", scale: 1, page: 2 })).toEqual({ mode: "hover", scale: 1, fit: false, page: 2, top: 0, x: 0.5 });
  });
});

describe("parseViews", () => {
  it("reads back what was written", () => {
    const list: PaperViews = [["a", view()], ["b", view({ mode: "translated", fit: true })]];
    expect(parseViews(JSON.stringify(list))).toEqual(list);
  });

  it("is empty for nothing or garbage", () => {
    expect(parseViews(null)).toEqual([]);
    expect(parseViews("{not json")).toEqual([]);
    expect(parseViews('{"a":1}')).toEqual([]);
  });

  it("skips broken entries and keeps a paper's last", () => {
    const raw = JSON.stringify([["a", view({ page: 1 })], ["x", { mode: 3 }], 5, ["b", view()], ["a", view({ page: 9 })]]);
    expect(parseViews(raw)).toEqual([["b", view()], ["a", view({ page: 9 })]]);
  });
});

describe("rememberView", () => {
  it("puts the paper last, once", () => {
    const list = rememberView([["a", view()], ["b", view()]], "a", view({ page: 7 }));
    expect(list.map(([k]) => k)).toEqual(["b", "a"]);
    expect(list[1]![1].page).toBe(7);
  });

  it("drops the least recently left beyond the cap", () => {
    let list: PaperViews = [];
    for (const id of ["a", "b", "c", "d"]) list = rememberView(list, id, view(), 3);
    expect(list.map(([k]) => k)).toEqual(["b", "c", "d"]);
    // Leaving b again saves it from the next drop.
    list = rememberView(list, "b", view(), 3);
    list = rememberView(list, "e", view(), 3);
    expect(list.map(([k]) => k)).toEqual(["d", "b", "e"]);
  });
});

describe("startMode", () => {
  it("opens a paper as it was left", () => {
    expect(startMode("hover", "split", true)).toBe("hover");
  });

  it("opens a paper not read here in the mode last chosen", () => {
    expect(startMode(undefined, "translated", true)).toBe("translated");
    expect(startMode(undefined, undefined, true)).toBe("original");
  });

  it("falls back to the original without a translation", () => {
    for (const m of ["translated", "split", "hover"] as const) {
      expect(startMode(m, undefined, false)).toBe("original");
      expect(startMode(undefined, m, false)).toBe("original");
    }
  });
});

describe("startPlace", () => {
  it("returns to where the paper was left", () => {
    expect(startPlace(view({ mode: "split" }), 3)).toEqual({ scale: 1.2, fit: false, page: 3, top: 0.25, x: 0.5 });
  });

  it("goes to the top of the library's page when it moved on elsewhere", () => {
    expect(startPlace(view(), 8)).toEqual({ scale: 1.2, fit: false, page: 8, top: 0, x: 0.5 });
  });

  it("keeps the place without a library page", () => {
    expect(startPlace(view(), undefined)?.top).toBe(0.25);
    expect(startPlace(view(), 0)?.page).toBe(3);
  });

  it("leaves a paper never left here to the view", () => {
    expect(startPlace(undefined, 5)).toBeUndefined();
  });
});

describe("ViewMemory", () => {
  it("keeps views, the last mode and the last paper in its store", () => {
    const store = new Store();
    const m = new ViewMemory(() => store);
    m.remember("a", view({ mode: "split" }));
    m.lastMode = "split";
    m.lastPaper = "a";
    const again = new ViewMemory(() => store);
    expect(again.view("a")).toEqual(view({ mode: "split" }));
    expect(again.lastMode).toBe("split");
    expect(again.lastPaper).toBe("a");
    again.lastPaper = null;
    expect(again.lastPaper).toBeNull();
    again.forget("a");
    expect(new ViewMemory(() => store).view("a")).toBeUndefined();
  });

  it("goes on without storage", () => {
    const m = new ViewMemory(() => ({
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    }));
    m.remember("a", view());
    expect(m.lastMode).toBeUndefined();
    expect(m.lastPaper).toBeNull();
  });
});

describe("parseChrome", () => {
  it("is as first shown without anything saved", () => {
    expect(parseChrome(null)).toEqual({
      sidebar: true,
      sidebarWidth: SIDEBAR_WIDTH.initial,
      assistant: false,
      assistantWidth: ASSISTANT_WIDTH.initial,
    });
    expect(parseChrome("garbage")).toEqual(parseChrome(null));
    expect(parseChrome("[1]")).toEqual(parseChrome(null));
  });

  it("reads back the panels", () => {
    const c = { sidebar: false, sidebarWidth: 300, assistant: true, assistantWidth: 520 };
    expect(parseChrome(JSON.stringify(c))).toEqual(c);
  });

  it("drops widths out of bounds", () => {
    const c = parseChrome(JSON.stringify({ sidebarWidth: 40, assistantWidth: 5000 }));
    expect(c.sidebarWidth).toBe(SIDEBAR_WIDTH.initial);
    expect(c.assistantWidth).toBe(ASSISTANT_WIDTH.initial);
  });

  it("takes the assistant's width kept alone before", () => {
    expect(parseChrome(null, "480").assistantWidth).toBe(480);
    expect(parseChrome(JSON.stringify({ assistantWidth: 350 }), "480").assistantWidth).toBe(350);
    expect(parseChrome(null, "abc").assistantWidth).toBe(ASSISTANT_WIDTH.initial);
  });
});

describe("clampWidth", () => {
  it("keeps the width within bounds and leaves the reader room", () => {
    expect(clampWidth(100, SIDEBAR_WIDTH, 1600, 0)).toBe(200);
    expect(clampWidth(500, SIDEBAR_WIDTH, 1600, 0)).toBe(420);
    expect(clampWidth(400, SIDEBAR_WIDTH, 1200, 400)).toBe(240);
    // A window too narrow for the room still gets the narrowest panel.
    expect(clampWidth(400, SIDEBAR_WIDTH, 700, 400)).toBe(200);
  });
});

describe("split ratio", () => {
  it("keeps the ratio within bounds, to a thousandth", () => {
    expect(clampRatio(0.5)).toBe(0.5);
    expect(clampRatio(0.05)).toBe(SPLIT_RATIO.min);
    expect(clampRatio(0.95)).toBe(SPLIT_RATIO.max);
    expect(clampRatio(0.33333)).toBe(0.333);
    expect(clampRatio(NaN)).toBe(SPLIT_RATIO.initial);
    expect(clampRatio(Infinity)).toBe(SPLIT_RATIO.initial);
  });

  it("reads the ratio saved, or halves for what it cannot read", () => {
    expect(parseRatio("0.62")).toBe(0.62);
    expect(parseRatio("0.9")).toBe(SPLIT_RATIO.max);
    expect(parseRatio(null)).toBe(0.5);
    expect(parseRatio("")).toBe(0.5);
    expect(parseRatio("wide")).toBe(0.5);
  });

  it("takes the ratio from where the divider is dragged in the stage", () => {
    expect(ratioAt(500, 200, 1000)).toBe(0.3);
    expect(ratioAt(200, 200, 1000)).toBe(SPLIT_RATIO.min);
    expect(ratioAt(1400, 200, 1000)).toBe(SPLIT_RATIO.max);
    expect(ratioAt(300, 200, 0)).toBe(SPLIT_RATIO.initial);
  });

  it("steps the ratio with the arrow keys, further with shift, to the bounds with Home and End", () => {
    expect(ratioKey(0.5, "ArrowLeft")).toBe(0.48);
    expect(ratioKey(0.5, "ArrowRight")).toBe(0.52);
    expect(ratioKey(0.5, "ArrowDown")).toBe(0.48);
    expect(ratioKey(0.5, "ArrowUp")).toBe(0.52);
    expect(ratioKey(0.5, "ArrowLeft", true)).toBe(0.4);
    expect(ratioKey(0.75, "ArrowRight", true)).toBe(SPLIT_RATIO.max);
    expect(ratioKey(0.21, "ArrowLeft")).toBe(SPLIT_RATIO.min);
    expect(ratioKey(0.5, "Home")).toBe(SPLIT_RATIO.min);
    expect(ratioKey(0.5, "End")).toBe(SPLIT_RATIO.max);
    expect(ratioKey(0.5, "Enter")).toBeUndefined();
  });

  it("remembers the ratio in storage, within bounds", () => {
    const store = new Store();
    const m = new SplitMemory(() => store);
    expect(m.ratio).toBe(0.5);
    m.ratio = 0.35;
    expect(store.data.get(SPLIT_KEY)).toBe("0.35");
    expect(new SplitMemory(() => store).ratio).toBe(0.35);
    m.ratio = 3;
    expect(m.ratio).toBe(SPLIT_RATIO.max);
  });

  it("halves without storage, or with storage that fails", () => {
    const failing: KeyValue = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(new SplitMemory(() => null).ratio).toBe(0.5);
    const m = new SplitMemory(() => failing);
    expect(() => (m.ratio = 0.3)).not.toThrow();
    expect(m.ratio).toBe(0.5);
  });
});
