import { afterEach, describe, expect, it } from "vitest";
import { COMMANDS, CommandGate, SHORTCUTS, isCommand, keyName, pageTurn, shortcutKey, tabNumberKey, withShortcut, type ShortcutEvent } from "./shortcuts";

const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

function setPlatform(platform: "darwin" | "win32" | "linux") {
  Object.defineProperty(globalThis, "window", {
    value: { mygo: { platform } },
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (origWindowDescriptor) Object.defineProperty(globalThis, "window", origWindowDescriptor);
  else delete (globalThis as { window?: unknown }).window;
});

const ev = (o: Partial<ShortcutEvent> = {}): ShortcutEvent => ({
  key: "f",
  code: "KeyF",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  keyCode: 70,
  target: null,
  ...o,
});
const input = { tagName: "INPUT" } as unknown as EventTarget;
const textarea = { tagName: "textarea" } as unknown as EventTarget;
const command = (o: Partial<ShortcutEvent>) => shortcutKey(ev(o))?.command;

describe("shortcutKey", () => {
  it("knows the shortcut of each command", () => {
    expect(command({})).toBe("find");
    expect(command({ key: "g", code: "KeyG" })).toBe("findNext");
    expect(command({ key: "G", code: "KeyG", shiftKey: true })).toBe("findPrevious");
    expect(command({ key: "1", code: "Digit1", altKey: true })).toBe("viewOriginal");
    expect(command({ key: "2", code: "Digit2", altKey: true })).toBe("viewTranslated");
    expect(command({ key: "3", code: "Digit3", altKey: true })).toBe("viewSplit");
    expect(command({ key: "4", code: "Digit4", altKey: true })).toBe("viewHover");
    expect(command({ key: "p", code: "KeyP" })).toBe("quickOpen");
    expect(command({ key: "w", code: "KeyW" })).toBe("closeTab");
    expect(command({ key: "T", code: "KeyT", shiftKey: true })).toBe("reopenTab");
    expect(command({ key: "{", code: "BracketLeft", shiftKey: true })).toBe("prevTab");
    expect(command({ key: "}", code: "BracketRight", shiftKey: true })).toBe("nextTab");
    expect(command({ key: "Tab", code: "Tab", metaKey: false, ctrlKey: true })).toBe("nextTab");
    expect(command({ key: "Tab", code: "Tab", metaKey: false, ctrlKey: true, shiftKey: true })).toBe("prevTab");
    expect(command({ key: "Tab", code: "Tab", metaKey: false, ctrlKey: true, target: input })).toBe("nextTab");
    expect(command({ key: "a", code: "KeyA", altKey: true })).toBe("assistant");
    expect(command({ key: "n", code: "KeyN", altKey: true })).toBe("notes");
    expect(command({ key: "k", code: "KeyK" })).toBe("search");
    expect(command({ key: "n", code: "KeyN" })).toBe("newChat");
    expect(command({ key: "t", code: "KeyT" })).toBe("translate");
    expect(command({ key: "[", code: "BracketLeft" })).toBe("back");
    expect(command({ key: "]", code: "BracketRight" })).toBe("forward");
    expect(command({ key: "PageUp", code: "PageUp", metaKey: false })).toBe("previousPage");
    expect(command({ key: "PageDown", code: "PageDown", metaKey: false })).toBe("nextPage");
  });

  it("runs a shortcut and keeps its key from the menu", () => {
    expect(shortcutKey(ev())).toEqual({ command: "find", run: true, keep: true });
    expect(shortcutKey(ev({ key: "PageDown", code: "PageDown", metaKey: false }))).toEqual({ command: "nextPage", run: true, keep: false });
  });

  it("takes ctrl for ⌘ on macOS, but not in a text field, where ctrl keys move the caret", () => {
    setPlatform("darwin");
    expect(command({ metaKey: false, ctrlKey: true })).toBe("find");
    expect(command({ key: "[", code: "BracketLeft", metaKey: false, ctrlKey: true })).toBe("back");
    expect(shortcutKey(ev({ metaKey: false, ctrlKey: true, target: textarea }))).toBeUndefined();
    expect(shortcutKey(ev({ key: "n", code: "KeyN", metaKey: false, ctrlKey: true, target: input }))).toBeUndefined();
    expect(shortcutKey(ev({ key: "k", code: "KeyK", metaKey: false, ctrlKey: true, target: input }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", metaKey: false, ctrlKey: true, target: input }))).toBeUndefined();
    expect(command({ ctrlKey: true })).toBeUndefined();
  });

  it("handles Ctrl+* shortcuts inside text fields on Windows without hijacking text editing keys", () => {
    setPlatform("win32");
    const editable = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    const ctrl = (o: Partial<ShortcutEvent>) => ev({ metaKey: false, ctrlKey: true, ...o });

    // Core app shortcuts work in inputs, textareas, and contentEditable editors.
    expect(shortcutKey(ctrl({ key: "p", code: "KeyP", target: input }))).toEqual({ command: "quickOpen", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "k", code: "KeyK", target: input }))).toEqual({ command: "search", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "f", code: "KeyF", target: textarea }))).toEqual({ command: "find", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "w", code: "KeyW", target: textarea }))).toEqual({ command: "closeTab", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "n", code: "KeyN", target: editable }))).toEqual({ command: "newChat", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "t", code: "KeyT", target: input }))).toEqual({ command: "translate", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "T", code: "KeyT", shiftKey: true, target: input }))).toEqual({ command: "reopenTab", run: true, keep: true });
    expect(shortcutKey(ctrl({ key: "a", code: "KeyA", altKey: true, target: textarea }))).toEqual({ command: "assistant", run: true, keep: true });

    // Tab number switching Ctrl+1..9 works inside text fields too.
    for (let n = 1; n <= 9; n++) {
      expect(tabNumberKey(ctrl({ key: String(n), code: `Digit${n}`, target: input }))).toEqual({ index: n, run: true, keep: true });
    }

    // Standard editing shortcuts Ctrl+C/V/X/A/Z are never intercepted.
    for (const [key, code] of [
      ["c", "KeyC"],
      ["v", "KeyV"],
      ["x", "KeyX"],
      ["a", "KeyA"],
      ["z", "KeyZ"],
    ]) {
      expect(shortcutKey(ctrl({ key, code, target: textarea }))).toBeUndefined();
      expect(shortcutKey(ctrl({ key, code, target: input }))).toBeUndefined();
    }

    // Windows key (Meta) does not trigger app shortcuts on Windows.
    expect(shortcutKey(ev({ key: "f", code: "KeyF", metaKey: true, ctrlKey: false }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", metaKey: true, ctrlKey: false }))).toBeUndefined();
  });

  it("leaves other keys and other modifiers alone", () => {
    expect(command({ metaKey: false })).toBeUndefined();
    expect(command({ shiftKey: true })).toBeUndefined();
    expect(command({ altKey: true })).toBeUndefined();
    expect(command({ key: "s", code: "KeyS" })).toBeUndefined();
    expect(command({ key: "1", code: "Digit1" })).toBeUndefined();
    expect(command({ key: "!", code: "Digit1", shiftKey: true })).toBeUndefined();
    expect(command({ key: "5", code: "Digit5", altKey: true })).toBeUndefined();
    expect(command({ key: "PageDown", code: "PageDown" })).toBeUndefined();
    expect(command({ key: "PageDown", code: "PageDown", metaKey: false, shiftKey: true })).toBeUndefined();
    expect(command({ key: "PageDown", code: "PageDown", metaKey: false, ctrlKey: true })).toBeUndefined();
    expect(command({ key: ",", code: "Comma" })).toBeUndefined();
  });

  it("finds the keys by place where ⌥ or the layout types other characters", () => {
    expect(command({ key: "s", code: "KeyS", altKey: true })).toBeUndefined();
    expect(command({ key: "ß", code: "KeyS", altKey: true })).toBeUndefined();
    expect(command({ key: "å", code: "KeyA", altKey: true })).toBe("assistant");
    expect(command({ key: "а", code: "KeyF" })).toBe("find");
    expect(command({ key: "【", code: "BracketLeft" })).toBe("back");
    expect(command({ key: "】", code: "BracketRight" })).toBe("forward");
    expect(command({ key: "¡", code: "Digit1", altKey: true })).toBe("viewOriginal");
    expect(command({ key: "【", code: "BracketLeft", shiftKey: true })).toBe("prevTab");
    expect(command({ key: "】", code: "BracketRight", shiftKey: true })).toBe("nextTab");
    // A layout's own letter there is its key.
    expect(command({ key: "ü", code: "BracketLeft" })).toBeUndefined();
  });

  it("maps ⌘1..⌘9 via tabNumberKey without conflicting with ⌥⌘1..4", () => {
    expect(tabNumberKey(ev({ key: "1", code: "Digit1" }))).toEqual({ index: 1, run: true, keep: true });
    expect(tabNumberKey(ev({ key: "9", code: "Digit9" }))).toEqual({ index: 9, run: true, keep: true });
    expect(tabNumberKey(ev({ key: "&", code: "Digit1" }))).toEqual({ index: 1, run: true, keep: true });
    expect(tabNumberKey(ev({ key: "0", code: "Digit0" }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", altKey: true }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", shiftKey: true }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", metaKey: false }))).toBeUndefined();
    expect(tabNumberKey(ev({ key: "1", code: "Digit1", isComposing: true }))).toEqual({ index: 1, run: false, keep: true });
  });

  it("runs nothing for an input method's keys", () => {
    expect(shortcutKey(ev({ isComposing: true }))).toEqual({ command: "find", run: false, keep: true });
    expect(shortcutKey(ev({ key: "Process", code: "KeyT", keyCode: 229 }))).toEqual({ command: "translate", run: false, keep: true });
    // Page Down pages the candidates.
    expect(shortcutKey(ev({ key: "PageDown", code: "PageDown", metaKey: false, isComposing: true }))).toEqual({ command: "nextPage", run: false, keep: false });
  });

  it("leaves typing keys to a text field", () => {
    expect(shortcutKey(ev({ key: "PageUp", code: "PageUp", metaKey: false, target: textarea }))).toEqual({ command: "previousPage", run: false, keep: false });
    expect(shortcutKey(ev({ key: "[", code: "BracketLeft", target: input }))).toEqual({ command: "back", run: false, keep: true });
    // The others are the app's wherever focus is.
    expect(shortcutKey(ev({ target: input }))).toEqual({ command: "find", run: true, keep: true });
    expect(shortcutKey(ev({ key: "n", code: "KeyN", target: textarea }))).toEqual({ command: "newChat", run: true, keep: true });
  });
});

describe("keyName", () => {
  it("names keys as the shortcuts do", () => {
    expect(keyName({ key: "F", code: "KeyF" })).toBe("f");
    expect(keyName({ key: "Dead", code: "KeyE" })).toBe("e");
    expect(keyName({ key: "PageDown", code: "PageDown" })).toBe("PageDown");
    expect(keyName({ key: "Process", code: "BracketLeft" })).toBe("[");
    expect(keyName({ key: "Escape", code: "Escape" })).toBe("Escape");
  });
});

describe("CommandGate", () => {
  it("drops the menu's command a key just sent, once", () => {
    const gate = new CommandGate(500);
    gate.key("nextPage", 1000);
    expect(gate.menu("nextPage", 1010)).toBe(false);
    expect(gate.menu("nextPage", 1020)).toBe(true);
  });

  it("lets other commands and later clicks through", () => {
    const gate = new CommandGate(500);
    expect(gate.menu("find", 0)).toBe(true);
    gate.key("nextPage", 1000);
    expect(gate.menu("previousPage", 1010)).toBe(true);
    expect(gate.menu("nextPage", 1600)).toBe(true);
  });
});

describe("commands", () => {
  it("are listed once, and the shortcuts are each one command's", () => {
    expect(new Set(COMMANDS).size).toBe(COMMANDS.length);
    const keys = Object.values(SHORTCUTS).map((s) => `${s.key}|${s.mod}|${!!s.alt}|${!!s.shift}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(isCommand("find")).toBe(true);
    expect(isCommand("settings")).toBe(false);
  });

  it("put the shortcut in a tooltip dynamically per platform", () => {
    expect(withShortcut("查找", "find")).toBe("查找 (⌘F)");
    expect(withShortcut("快速打开", "quickOpen")).toBe("快速打开 (⌘P)");
    expect(withShortcut("论文助手", "assistant")).toBe("论文助手 (⌥⌘A)");
    expect(withShortcut("重新打开标签页", "reopenTab")).toBe("重新打开标签页 (⇧⌘T)");
    expect(withShortcut("目录", "outline")).toBe("目录");
    expect(SHORTCUTS.find?.aria).toBe("Meta+F");

    setPlatform("win32");
    expect(withShortcut("查找", "find")).toBe("查找 (Ctrl+F)");
    expect(withShortcut("快速打开", "quickOpen")).toBe("快速打开 (Ctrl+P)");
    expect(withShortcut("论文助手", "assistant")).toBe("论文助手 (Ctrl+Alt+A)");
    expect(withShortcut("重新打开标签页", "reopenTab")).toBe("重新打开标签页 (Ctrl+Shift+T)");
    expect(withShortcut("上一个", "findPrevious")).toBe("上一个 (Ctrl+Shift+G)");
    expect(withShortcut("目录", "outline")).toBe("目录");
    expect(SHORTCUTS.find?.aria).toBe("Control+F");
    expect(SHORTCUTS.assistant?.aria).toBe("Control+Alt+A");
  });
});

describe("pageTurn", () => {
  it("turns to the next page, and back to the top of this one or the one before", () => {
    expect(pageTurn(3, 0, 10, 1)).toBe(4);
    expect(pageTurn(3, 0.5, 10, 1)).toBe(4);
    expect(pageTurn(10, 0.5, 10, 1)).toBeUndefined();
    expect(pageTurn(3, 0.5, 10, -1)).toBe(3);
    expect(pageTurn(3, 0, 10, -1)).toBe(2);
    expect(pageTurn(3, 0.01, 10, -1)).toBe(2);
    expect(pageTurn(1, 0, 10, -1)).toBeUndefined();
    expect(pageTurn(1, 0, 0, 1)).toBeUndefined();
  });
});
