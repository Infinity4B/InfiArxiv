import { describe, expect, it, vi } from "vitest";
import { LayerStack, handlePeekKey, isEditable, menuStep, peekKey } from "./keys";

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
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, metaKey: false, ctrlKey: false, target: body })).toBe(true);
    expect(peekKey({ type: "keyup", key: "Alt", altKey: false, metaKey: false, ctrlKey: false, target: body })).toBe(false);
  });

  it("ignores ⌥ pressed while typing", () => {
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, metaKey: false, ctrlKey: false, target: textarea })).toBe(false);
  });

  it("ends the peek when ⌥ comes up in another element", () => {
    expect(peekKey({ type: "keyup", key: "Alt", altKey: false, metaKey: false, ctrlKey: false, target: textarea })).toBe(false);
  });

  it("ends the peek on a key pressed without ⌥, and keeps it for ⌥ chords", () => {
    expect(peekKey({ type: "keydown", key: "a", altKey: false, metaKey: false, ctrlKey: false, target: body })).toBe(false);
    expect(peekKey({ type: "keydown", key: "å", altKey: true, metaKey: false, ctrlKey: false, target: body })).toBeUndefined();
    expect(peekKey({ type: "keyup", key: "a", altKey: true, metaKey: false, ctrlKey: false, target: body })).toBeUndefined();
  });

  it("leaves ⌥ to a shortcut with ⌘ or ctrl", () => {
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, metaKey: true, ctrlKey: false, target: body })).toBe(false);
    expect(peekKey({ type: "keydown", key: "Meta", altKey: true, metaKey: true, ctrlKey: false, target: body })).toBe(false);
    expect(peekKey({ type: "keydown", key: "ß", altKey: true, metaKey: true, ctrlKey: false, target: body })).toBe(false);
    expect(peekKey({ type: "keydown", key: "Alt", altKey: true, metaKey: false, ctrlKey: true, target: body })).toBe(false);
  });
});

describe("handlePeekKey", () => {
  const body = { tagName: "BODY" } as unknown as EventTarget;
  const textarea = { tagName: "TEXTAREA" } as unknown as EventTarget;

  const keyEv = (
    o: Partial<Pick<KeyboardEvent, "type" | "key" | "altKey" | "metaKey" | "ctrlKey" | "target">>,
  ) => ({
    type: "keydown",
    key: "Alt",
    altKey: true,
    metaKey: false,
    ctrlKey: false,
    target: body,
    preventDefault: vi.fn(),
    ...o,
  });

  it("calls preventDefault when entering, maintaining, and ending Alt peek", () => {
    const state = { active: true, peeking: false };
    const calls: boolean[] = [];
    const setPeek = (on: boolean) => {
      calls.push(on);
      state.peeking = on;
    };

    const down = keyEv({ type: "keydown", key: "Alt", altKey: true });
    handlePeekKey(down, state, setPeek);
    expect(down.preventDefault).toHaveBeenCalledTimes(1);
    expect(state.peeking).toBe(true);

    // Key repeat while holding Alt still suppresses default menu activation.
    const repeat = keyEv({ type: "keydown", key: "Alt", altKey: true });
    handlePeekKey(repeat, state, setPeek);
    expect(repeat.preventDefault).toHaveBeenCalledTimes(1);
    expect(state.peeking).toBe(true);

    // Releasing Alt (even after focus moved) ends peek and calls preventDefault.
    const up = keyEv({ type: "keyup", key: "Alt", altKey: false, target: textarea });
    handlePeekKey(up, state, setPeek);
    expect(up.preventDefault).toHaveBeenCalledTimes(1);
    expect(state.peeking).toBe(false);
    expect(calls).toEqual([true, true, false]);
  });

  it("does not preventDefault when inactive, typing, in chords, or ending on a non-Alt key", () => {
    const setPeek = vi.fn();

    // Reader inactive: ignore Alt keydown.
    const inactive = keyEv({ type: "keydown", key: "Alt", altKey: true });
    handlePeekKey(inactive, { active: false, peeking: false }, setPeek);
    expect(inactive.preventDefault).not.toHaveBeenCalled();
    expect(setPeek).not.toHaveBeenCalled();

    // Typing in textarea: ignore Alt keydown.
    const typing = keyEv({ type: "keydown", key: "Alt", altKey: true, target: textarea });
    handlePeekKey(typing, { active: true, peeking: false }, setPeek);
    expect(typing.preventDefault).not.toHaveBeenCalled();
    expect(setPeek).not.toHaveBeenCalled();

    // Ctrl+Alt shortcut: do not swallow Alt.
    const chord = keyEv({ type: "keydown", key: "Alt", altKey: true, ctrlKey: true });
    handlePeekKey(chord, { active: true, peeking: false }, setPeek);
    expect(chord.preventDefault).not.toHaveBeenCalled();
    expect(setPeek).not.toHaveBeenCalled();

    // Ending peek on a non-Alt key leaves that key un-prevented.
    const other = keyEv({ type: "keydown", key: "a", altKey: false });
    handlePeekKey(other, { active: true, peeking: true }, setPeek);
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(setPeek).toHaveBeenCalledWith(false);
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
