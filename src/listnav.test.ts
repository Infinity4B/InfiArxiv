import { describe, expect, it } from "vitest";
import { listAction, placeCategory, rovingRow } from "./listnav";
import { languageNames, languageTag } from "./state";

const key = (k: string, mods: Partial<Record<"shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "isComposing", boolean>> & { keyCode?: number } = {}) => ({
  key: k,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 0,
  ...mods,
});

describe("listAction", () => {
  it("moves with the arrows, stopping at the ends", () => {
    expect(listAction(key("ArrowDown"), 1, 4)).toEqual({ move: 2 });
    expect(listAction(key("ArrowDown"), 3, 4)).toEqual({ move: 3 });
    expect(listAction(key("ArrowUp"), 1, 4)).toEqual({ move: 0 });
    expect(listAction(key("ArrowUp"), 0, 4)).toEqual({ move: 0 });
  });

  it("goes to the first and last rows with Home and End", () => {
    expect(listAction(key("Home"), 2, 4)).toEqual({ move: 0 });
    expect(listAction(key("End"), 0, 4)).toEqual({ move: 3 });
  });

  it("starts at an end when no row is focused", () => {
    expect(listAction(key("ArrowDown"), -1, 4)).toEqual({ move: 0 });
    expect(listAction(key("ArrowUp"), -1, 4)).toEqual({ move: 3 });
  });

  it("opens with Enter and Space", () => {
    expect(listAction(key("Enter"), 0, 2)).toBe("open");
    expect(listAction(key(" "), 0, 2)).toBe("open");
  });

  it("opens the menu with the context-menu key and Shift+F10", () => {
    expect(listAction(key("ContextMenu"), 0, 2)).toBe("menu");
    expect(listAction(key("F10", { shiftKey: true }), 0, 2)).toBe("menu");
    expect(listAction(key("F10"), 0, 2)).toBeUndefined();
  });

  it("asks to delete with Delete and ⌘⌫, not with a bare ⌫", () => {
    expect(listAction(key("Delete"), 0, 2)).toBe("delete");
    expect(listAction(key("Backspace", { metaKey: true }), 0, 2)).toBe("delete");
    expect(listAction(key("Backspace"), 0, 2)).toBeUndefined();
    expect(listAction(key("Backspace", { metaKey: true, shiftKey: true }), 0, 2)).toBeUndefined();
  });

  it("leaves shortcuts and input methods alone", () => {
    expect(listAction(key("ArrowDown", { metaKey: true }), 0, 2)).toBeUndefined();
    expect(listAction(key("Enter", { altKey: true }), 0, 2)).toBeUndefined();
    expect(listAction(key("Enter", { isComposing: true }), 0, 2)).toBeUndefined();
    expect(listAction(key("Enter", { keyCode: 229 }), 0, 2)).toBeUndefined();
    expect(listAction(key("a"), 0, 2)).toBeUndefined();
  });

  it("does nothing in an empty list", () => {
    expect(listAction(key("ArrowDown"), -1, 0)).toBeUndefined();
  });
});

describe("rovingRow", () => {
  it("follows the paper that had the tab stop as the list reorders", () => {
    expect(rovingRow(["c", "a", "b"], "a", 0, "b")).toBe(1);
  });

  it("goes to the next row when that paper is gone, or the last", () => {
    expect(rovingRow(["a", "c"], "b", 1, null)).toBe(1);
    expect(rovingRow(["a", "b"], "c", 2, null)).toBe(1);
  });

  it("falls back to the open paper, then the first row", () => {
    expect(rovingRow(["a", "b", "c"], null, -1, "c")).toBe(2);
    expect(rovingRow(["a", "b", "c"], null, -1, "x")).toBe(0);
    expect(rovingRow([], "a", 0, "a")).toBe(-1);
  });
});

describe("placeCategory", () => {
  const list = ["A", "B", "C", "D"];

  it("puts the category before or after the one dropped on", () => {
    expect(placeCategory(list, "D", "B", false)).toEqual(["A", "D", "B", "C"]);
    expect(placeCategory(list, "A", "C", true)).toEqual(["B", "C", "A", "D"]);
    expect(placeCategory(list, "A", "D", true)).toEqual(["B", "C", "D", "A"]);
  });

  it("is null where the order would not change", () => {
    expect(placeCategory(list, "B", "B", false)).toBeNull();
    expect(placeCategory(list, "B", "C", false)).toBeNull();
    expect(placeCategory(list, "B", "A", true)).toBeNull();
    expect(placeCategory(list, "X", "A", true)).toBeNull();
  });
});

describe("languageTag", () => {
  it("gives fixed short marks, not the first letters of the names", () => {
    expect(languageTag("zh-Hans")).toBe("中");
    expect(languageTag("zh-Hant")).toBe("繁");
    expect(languageTag("en")).toBe("EN");
    expect(languageTag("ja")).toBe("日");
    expect(languageTag("fil")).toBe("FIL");
  });

  it("tells every language the app offers apart", () => {
    const tags = Object.keys(languageNames).map(languageTag);
    expect(new Set(tags).size).toBe(tags.length);
  });
});
