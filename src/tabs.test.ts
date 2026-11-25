import { describe, expect, it } from "vitest";
import {
  MAX_CLOSED_HISTORY,
  MAX_LOADED_TABS,
  TABS_STORAGE_KEY,
  TabModel,
  isTabStripOverflowing,
  parseTabs,
  tabDropTargetIndex,
} from "./tabs";
import type { KeyValue } from "./viewmemory";

function memStore(initial: Record<string, string> = {}): KeyValue & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k]! : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

describe("TabModel", () => {
  it("opens papers right of current tab, activates existing tabs without duplicating, and supports background open", () => {
    const m = new TabModel();
    expect(m.activeId).toBeNull();
    expect(m.tabs).toEqual([]);

    // From Home, inserting right of Home puts paper at index 0.
    expect(m.open("a")).toEqual({ created: true, activated: true, evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a"]);
    expect(m.activeId).toBe("a");
    expect(m.loadedIds).toEqual(["a"]);

    // Next paper inserts right of "a".
    m.open("b");
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "b"]);
    expect(m.activeId).toBe("b");

    // Switch back to "a", then open "c" -> inserts between "a" and "b".
    m.activate("a");
    m.open("c");
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "c", "b"]);
    expect(m.activeId).toBe("c");

    // Opening an already open paper switches to it without duplicating.
    expect(m.open("b")).toEqual({ created: false, activated: true, evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "c", "b"]);
    expect(m.activeId).toBe("b");

    // Background open inserts right of current tab without switching or loading.
    expect(m.open("d", { background: true })).toEqual({ created: true, activated: false, evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "c", "b", "d"]);
    expect(m.activeId).toBe("b");
    expect(m.isLoaded("d")).toBe(false);

    // Background open of an already-open tab is a no-op.
    expect(m.open("a", { background: true })).toEqual({ created: false, activated: false, evicted: [] });
    expect(m.activeId).toBe("b");

    // From Home, background open inserts at index 0 (right of Home).
    m.activate(null);
    m.open("e", { background: true });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["e", "a", "c", "b", "d"]);
    expect(m.activeId).toBeNull();

    // openMany inserts unopened papers in order right of current tab without switching.
    m.activate("a");
    expect(m.openMany(["x", "b", "y", "x", "z"])).toEqual(["x", "y", "z"]);
    expect(m.tabs.map((t) => t.paperId)).toEqual(["e", "a", "x", "y", "z", "c", "b", "d"]);
    expect(m.activeId).toBe("a");
    expect(m.isLoaded("x")).toBe(false);
    expect(m.isLoaded("y")).toBe(false);
    expect(m.isLoaded("z")).toBe(false);
  });

  it("closes tabs, picks right then left neighbour then Home, and supports closeOthers and closeRight", () => {
    const m = new TabModel();
    m.open("a");
    m.open("b");
    m.open("c");
    m.open("d");
    // Tabs: [a, b, c, d], active: d

    // Closing inactive tab keeps active unchanged.
    expect(m.close("b")).toEqual({ closed: ["b"], nextActive: "d", evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "c", "d"]);

    // Closing active rightmost tab moves to left neighbour.
    expect(m.close("d")).toEqual({ closed: ["d"], nextActive: "c", evicted: [] });
    expect(m.activeId).toBe("c");

    // Closing active non-rightmost tab moves to right neighbour.
    m.activate("a");
    expect(m.close("a")).toEqual({ closed: ["a"], nextActive: "c", evicted: [] });
    expect(m.activeId).toBe("c");

    // Closing last remaining paper tab returns to Home.
    expect(m.close("c")).toEqual({ closed: ["c"], nextActive: null, evicted: [] });
    expect(m.activeId).toBeNull();
    expect(m.count).toBe(0);

    // closeRight & closeOthers.
    m.open("p1");
    m.open("p2");
    m.open("p3");
    m.open("p4");
    // active is p4; closeRight(p2) closes p3 & p4 and activates p2.
    expect(m.closeRight("p2")).toEqual({ closed: ["p3", "p4"], nextActive: "p2", evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["p1", "p2"]);
    expect(m.activeId).toBe("p2");

    m.open("p5");
    expect(m.closeOthers("p1")).toEqual({ closed: ["p2", "p5"], nextActive: "p1", evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["p1"]);
    expect(m.activeId).toBe("p1");
  });

  it("reopens closed tabs in LIFO order at their previous index, skipping deleted or already open ones", () => {
    const m = new TabModel();
    m.open("a");
    m.open("b");
    m.open("c");
    m.setAssistant("b", true);
    m.setSnapshot("b", { splitRatio: 0.35, outlineOpen: true });

    m.close("b");
    m.close("c");
    expect(m.canReopen).toBe(true);

    // Reopen c (deleted -> skipped) then b.
    const exists = (id: string) => id !== "c";
    expect(m.reopen(exists)).toEqual({ paperId: "b", evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "b"]);
    expect(m.activeId).toBe("b");
    expect(m.get("b")?.assistantOpen).toBe(true);
    expect(m.get("b")?.snapshot).toEqual({ splitRatio: 0.35, outlineOpen: true });

    expect(m.reopen(exists)).toBeNull();
    expect(m.canReopen).toBe(false);

    // Respects MAX_CLOSED_HISTORY cap.
    for (let i = 0; i < MAX_CLOSED_HISTORY + 5; i++) {
      m.open(`x${i}`);
      m.close(`x${i}`);
    }
    let reopened = 0;
    while (m.reopen()) reopened++;
    expect(reopened).toBe(MAX_CLOSED_HISTORY);
  });

  it("reorders tabs with move and clamps out-of-bounds indices", () => {
    const m = new TabModel();
    m.open("a");
    m.open("b");
    m.open("c");
    m.open("d");

    expect(m.move("d", 1)).toBe(true);
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "d", "b", "c"]);
    expect(m.move("a", 99)).toBe(true);
    expect(m.tabs.map((t) => t.paperId)).toEqual(["d", "b", "c", "a"]);
    expect(m.move("b", -5)).toBe(true);
    expect(m.tabs.map((t) => t.paperId)).toEqual(["b", "d", "c", "a"]);
    expect(m.move("b", 0)).toBe(false);
    expect(m.move("missing", 1)).toBe(false);
  });

  it("cycles tabs with step and jumps with activateByNumber (⌘1..⌘9)", () => {
    const m = new TabModel();
    // With only Home tab, step is a no-op.
    expect(m.step(1)).toEqual({ changed: false, evicted: [] });

    m.open("a");
    m.open("b");
    m.open("c");
    // Visual order: [Home (1), a (2), b (3), c (4)], active: c

    expect(m.step(1).changed).toBe(true);
    expect(m.activeId).toBeNull(); // wraps to Home
    expect(m.step(1).changed).toBe(true);
    expect(m.activeId).toBe("a");
    expect(m.step(-1).changed).toBe(true);
    expect(m.activeId).toBeNull();
    expect(m.step(-1).changed).toBe(true);
    expect(m.activeId).toBe("c");

    expect(m.activateByNumber(1)).toEqual({ changed: true, evicted: [] });
    expect(m.activeId).toBeNull();
    expect(m.activateByNumber(2)).toEqual({ changed: true, evicted: [] });
    expect(m.activeId).toBe("a");
    expect(m.activateByNumber(4)).toEqual({ changed: true, evicted: [] });
    expect(m.activeId).toBe("c");
    // Out of range slot 5 returns null.
    expect(m.activateByNumber(5)).toBeNull();
    // ⌘9 always jumps to the last tab.
    m.activate(null);
    expect(m.activateByNumber(9)).toEqual({ changed: true, evicted: [] });
    expect(m.activeId).toBe("c");
  });

  it("enforces MAX_LOADED_TABS LRU eviction and never evicts the active tab", () => {
    expect(MAX_LOADED_TABS).toBe(4);
    const m = new TabModel(4);
    m.open("p1");
    m.open("p2");
    m.open("p3");
    m.open("p4");
    expect(m.loadedIds).toEqual(["p1", "p2", "p3", "p4"]);

    // Touch p1 so p2 becomes least recently used.
    expect(m.activate("p1")).toEqual({ changed: true, evicted: [] });
    expect(m.loadedIds).toEqual(["p2", "p3", "p4", "p1"]);

    // Opening p5 evicts p2 (the oldest background tab).
    expect(m.open("p5")).toEqual({ created: true, activated: true, evicted: ["p2"] });
    expect(m.loadedIds).toEqual(["p3", "p4", "p1", "p5"]);
    expect(m.isLoaded("p2")).toBe(false);
    expect(m.has("p2")).toBe(true); // still open as an unloaded tab!

    // Opening 3 more papers (8 total) keeps loaded count capped at 4.
    expect(m.open("p6").evicted).toEqual(["p3"]);
    expect(m.open("p7").evicted).toEqual(["p4"]);
    expect(m.open("p8").evicted).toEqual(["p1"]);
    expect(m.count).toBe(8);
    expect(m.loadedIds).toEqual(["p5", "p6", "p7", "p8"]);

    // Switching back to evicted p2 reloads it and evicts p5.
    expect(m.activate("p2")).toEqual({ changed: true, evicted: ["p5"] });
    expect(m.loadedIds).toEqual(["p6", "p7", "p8", "p2"]);
    expect(m.activeId).toBe("p2");
  });

  it("persists and restores tabs lazily (only active tab loaded), preserves homeView, and falls back to lastPaper", () => {
    // Migration fallback from legacy memory.lastPaper when openTabs is absent.
    expect(parseTabs(null, "legacy-1")).toEqual({ tabs: ["legacy-1"], active: "legacy-1", homeView: "library" });
    expect(parseTabs(null, null)).toEqual({ tabs: [], active: null, homeView: "library" });
    expect(parseTabs("not-json")).toEqual({ tabs: [], active: null, homeView: "library" });

    const store = memStore();
    const m1 = new TabModel();
    expect(m1.homeView).toBe("library");
    m1.setHomeView("discover");
    m1.open("a");
    m1.open("b");
    m1.open("c");
    m1.setAssistant("b", true);
    m1.activate("b");
    m1.save(store);

    const parsed = parseTabs(store.getItem(TABS_STORAGE_KEY));
    expect(parsed).toEqual({ tabs: ["a", "b", "c"], active: "b", homeView: "discover", assistant: { b: true } });

    // Restore into a fresh model; "c" was deleted from library before launch.
    const m2 = new TabModel();
    m2.restore(parsed, (id) => id === "a" || id === "b");
    expect(m2.tabs.map((t) => t.paperId)).toEqual(["a", "b"]);
    expect(m2.activeId).toBe("b");
    expect(m2.homeView).toBe("discover");
    expect(m2.get("b")?.assistantOpen).toBe(true);
    // Only the active tab is loaded at startup; background tab "a" stays lazy.
    expect(m2.loadedIds).toEqual(["b"]);
    expect(m2.isLoaded("a")).toBe(false);
  });

  it("cleans up deleted papers from open tabs, loaded pool, and closed history", () => {
    const m = new TabModel();
    m.open("a");
    m.open("b");
    m.open("c");
    m.open("d");
    m.close("d"); // d is in closed history
    m.activate("b");

    // Delete active tab b -> switches to right neighbour c, and never pushes b to closed stack.
    expect(m.removePaper("b")).toEqual({ removed: ["b"], activeChanged: true, evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a", "c"]);
    expect(m.activeId).toBe("c");
    expect(m.isLoaded("b")).toBe(false);

    // Delete d (which is in closed history) -> purged from closed history too.
    m.removePaper("d");
    expect(m.canReopen).toBe(false);

    // Bulk prune (e.g. after sync or library switch).
    expect(m.prune((id) => id === "a")).toEqual({ removed: ["c"], activeChanged: true, evicted: [] });
    expect(m.tabs.map((t) => t.paperId)).toEqual(["a"]);
    expect(m.activeId).toBe("a");
    expect(m.isLoaded("a")).toBe(true);

    // Bulk prune removing both an earlier tab and the active tab picks the right neighbour.
    const m2 = new TabModel();
    m2.open("p1");
    m2.open("p2");
    m2.open("p3");
    m2.open("p4");
    m2.activate("p3");
    expect(m2.prune((id) => id === "p2" || id === "p4")).toEqual({
      removed: ["p1", "p3"],
      activeChanged: true,
      evicted: [],
    });
    expect(m2.activeId).toBe("p4");

    // Pruning everything returns to Home.
    expect(m.prune(() => false)).toEqual({ removed: ["a"], activeChanged: true, evicted: [] });
    expect(m.tabs).toEqual([]);
    expect(m.activeId).toBeNull();
  });

  it("tracks and persists per-tab sideTab state independently", () => {
    const m = new TabModel();
    m.open("a");
    m.open("b");
    m.setSideTab("a", "notes");
    m.setSideTab("b", "assistant");

    expect(m.get("a")?.sideTab).toBe("notes");
    expect(m.get("b")?.sideTab).toBe("assistant");

    // Reopen preserves sideTab.
    m.close("a");
    m.reopen();
    expect(m.get("a")?.sideTab).toBe("notes");

    // Persistence round-trip.
    const raw = JSON.stringify(m.toPersisted());
    const parsed = parseTabs(raw);
    const m2 = new TabModel();
    m2.restore(parsed, () => true);
    expect(m2.get("a")?.sideTab).toBe("notes");
    expect(m2.get("b")?.sideTab).toBe("assistant");
  });
});

describe("titlebar tab layout helpers", () => {
  it("detects horizontal tab strip overflow with sub-pixel tolerance", () => {
    expect(isTabStripOverflowing(400, 400)).toBe(false);
    expect(isTabStripOverflowing(401, 400)).toBe(false);
    expect(isTabStripOverflowing(402, 400)).toBe(true);
    expect(isTabStripOverflowing(500, 0)).toBe(false);
  });

  it("computes reorder destination index when dropping before or after a tab", () => {
    // Moving tab 0 after tab 2 -> index 2
    expect(tabDropTargetIndex(0, 2, false)).toBe(2);
    // Moving tab 0 before tab 2 -> index 1
    expect(tabDropTargetIndex(0, 2, true)).toBe(1);
    // Moving tab 3 before tab 1 -> index 1
    expect(tabDropTargetIndex(3, 1, true)).toBe(1);
    // Moving tab 3 after tab 1 -> index 2
    expect(tabDropTargetIndex(3, 1, false)).toBe(2);
  });
});
