import { describe, expect, it } from "vitest";
import { LayerStack, isEditable, menuStep, navKey, peekKey } from "./keys";

const esc = { key: "Escape", isComposing: false, keyCode: 27 };

function focusable() {
  const f = { focused: 0, isConnected: true, focus: () => void f.focused++ };
  return f;
}

describe("LayerStack", () => {
  it("closes the topmost layer only, one per Esc", () => {
    const stack = new LayerStack();
    const closed: string[] = [];
    stack.push({ close: () => closed.push("tasks") });
    stack.push({ close: () => closed.push("menu") });
    expect(stack.escape(esc)).toBe(true);
    expect(closed).toEqual(["menu"]);
    expect(stack.escape(esc)).toBe(true);
    expect(closed).toEqual(["menu", "tasks"]);
    expect(stack.escape(esc)).toBe(false);
    expect(closed).toEqual(["menu", "tasks"]);
  });

  it("leaves Esc alone for the input method and other keys", () => {
    const stack = new LayerStack();
    let closed = 0;
    stack.push({ close: () => closed++ });
    expect(stack.escape({ key: "Escape", isComposing: true, keyCode: 229 })).toBe(false);
    expect(stack.escape({ key: "Escape", isComposing: false, keyCode: 229 })).toBe(false);
    expect(stack.escape({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
    expect(closed).toBe(0);
    expect(stack.escape(esc)).toBe(true);
    expect(closed).toBe(1);
  });

  it("forgets a layer that closed some other way", () => {
    const stack = new LayerStack();
    const closed: string[] = [];
    stack.push({ close: () => closed.push("popover") });
    const off = stack.push({ close: () => closed.push("menu") });
    off();
    off();
    expect(stack.size).toBe(1);
    stack.escape(esc);
    expect(closed).toEqual(["popover"]);
  });

  it("lets a layer's close take itself off while Esc closes it", () => {
    const stack = new LayerStack();
    let off = () => {};
    const below = stack.push({ close: () => {} });
    off = stack.push({ close: () => off() });
    expect(stack.escape(esc)).toBe(true);
    expect(stack.size).toBe(1);
    below();
    expect(stack.size).toBe(0);
  });

  it("gives focus back to what opened the layer, if it is still there", () => {
    const stack = new LayerStack();
    const button = focusable();
    const gone = { ...focusable(), isConnected: false };
    stack.push({ close: () => {}, returnFocus: gone });
    stack.push({ close: () => {}, returnFocus: button });
    stack.escape(esc);
    expect(button.focused).toBe(1);
    stack.escape(esc);
    expect(gone.focused).toBe(0);
  });

  it("does nothing while a dialog covers the topmost layer", () => {
    const stack = new LayerStack();
    let closed = 0;
    stack.push({ el: "popover", close: () => closed++ });
    expect(stack.escape(esc, (el) => el === "popover")).toBe(false);
    expect(closed).toBe(0);
    expect(stack.size).toBe(1);
    expect(stack.escape(esc, () => false)).toBe(true);
    expect(closed).toBe(1);
  });
});

describe("isEditable", () => {
  it("knows the elements that take typing", () => {
    expect(isEditable({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isEditable({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
  });

  it("does not count the rest of the page", () => {
    expect(isEditable({ tagName: "BODY", isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isEditable({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isEditable({} as EventTarget)).toBe(false);
    expect(isEditable(null)).toBe(false);
  });
});

describe("peekKey", () => {
  const body = { tagName: "BODY" } as unknown as EventTarget;
  const textarea = { tagName: "TEXTAREA" } as unknown as EventTarget;

  it("shows the original while ⌥ is held outside a text field", () => {
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, target: body })).toBe(true);
    expect(peekKey({ type: "keyup", key: "Alt", altKey: false, target: body })).toBe(false);
  });

  it("ignores ⌥ pressed while typing", () => {
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, target: textarea })).toBe(false);
  });

  it("ends the peek when ⌥ comes up in another element", () => {
    expect(peekKey({ type: "keyup", key: "Alt", altKey: false, target: textarea })).toBe(false);
  });

  it("ends the peek on a key pressed without ⌥, and keeps it for ⌥ chords", () => {
    expect(peekKey({ type: "keydown", key: "a", altKey: false, target: body })).toBe(false);
    expect(peekKey({ type: "keydown", key: "å", altKey: true, target: body })).toBeUndefined();
    expect(peekKey({ type: "keyup", key: "a", altKey: true, target: body })).toBeUndefined();
  });
});

describe("menuStep", () => {
  const all = [true, true, true];
  it("moves down and up, round the ends", () => {
    expect(menuStep("ArrowDown", 0, all)).toBe(1);
    expect(menuStep("ArrowDown", 2, all)).toBe(0);
    expect(menuStep("ArrowUp", 1, all)).toBe(0);
    expect(menuStep("ArrowUp", 0, all)).toBe(2);
  });

  it("starts at the first or last item when none has focus", () => {
    expect(menuStep("ArrowDown", -1, all)).toBe(0);
    expect(menuStep("ArrowUp", -1, all)).toBe(2);
    expect(menuStep("ArrowDown", -1, [false, true, true])).toBe(1);
    expect(menuStep("ArrowUp", -1, [true, true, false])).toBe(1);
  });

  it("skips disabled items", () => {
    const en = [true, false, true, false];
    expect(menuStep("ArrowDown", 0, en)).toBe(2);
    expect(menuStep("ArrowDown", 2, en)).toBe(0);
    expect(menuStep("ArrowUp", 0, en)).toBe(2);
    expect(menuStep("ArrowUp", 2, en)).toBe(0);
  });

  it("stays on the only enabled item", () => {
    expect(menuStep("ArrowDown", 1, [false, true, false])).toBe(1);
    expect(menuStep("ArrowUp", 1, [false, true, false])).toBe(1);
  });

  it("goes to the first and last enabled items with Home and End", () => {
    const en = [false, true, true, false];
    expect(menuStep("Home", 2, en)).toBe(1);
    expect(menuStep("End", 1, en)).toBe(2);
    expect(menuStep("End", -1, en)).toBe(2);
  });

  it("ignores other keys, and menus with nothing enabled", () => {
    expect(menuStep("Enter", 0, all)).toBeUndefined();
    expect(menuStep("ArrowLeft", 0, all)).toBeUndefined();
    expect(menuStep("ArrowDown", -1, [false, false])).toBeUndefined();
    expect(menuStep("Home", -1, [])).toBeUndefined();
  });
});

describe("navKey", () => {
  const key = (o: Partial<KeyboardEvent> & { target?: unknown } = {}) =>
    ({ key: "[", code: "BracketLeft", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 219, target: null, ...o }) as Parameters<typeof navKey>[0];

  it("goes back with ⌘[ and forward with ⌘]", () => {
    expect(navKey(key())).toBe("back");
    expect(navKey(key({ key: "]", code: "BracketRight" }))).toBe("forward");
    expect(navKey(key({ metaKey: false, ctrlKey: true }))).toBe("back");
  });

  it("finds the keys by position where the layout types other characters", () => {
    expect(navKey(key({ key: "【" }))).toBe("back");
    expect(navKey(key({ key: "】", code: "BracketRight" }))).toBe("forward");
  });

  it("leaves other keys and other modifiers alone", () => {
    expect(navKey(key({ metaKey: false }))).toBeUndefined();
    expect(navKey(key({ shiftKey: true }))).toBeUndefined();
    expect(navKey(key({ altKey: true }))).toBeUndefined();
    expect(navKey(key({ key: "f", code: "KeyF" }))).toBeUndefined();
    // A layout with another character on the key's place types that one.
    expect(navKey(key({ key: "ü" }))).toBeUndefined();
  });

  it("does nothing while typing or composing", () => {
    expect(navKey(key({ target: { tagName: "TEXTAREA" } as unknown as EventTarget }))).toBeUndefined();
    expect(navKey(key({ target: { tagName: "INPUT" } as unknown as EventTarget }))).toBeUndefined();
    expect(navKey(key({ isComposing: true }))).toBeUndefined();
    expect(navKey(key({ keyCode: 229 }))).toBeUndefined();
  });
});
