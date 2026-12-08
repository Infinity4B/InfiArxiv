import { afterEach, describe, expect, it } from "vitest";
import {
  altKeyName,
  altLabel,
  fileManagerName,
  formatAriaShortcut,
  formatShortcut,
  isMac,
  modLabel,
  revealInFileManager,
  shiftLabel,
} from "./platform";

const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const origNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function stubEnv(opts: { mygoPlatform?: string; userAgent?: string; omitWindow?: boolean }) {
  if (opts.omitWindow) {
    Object.defineProperty(globalThis, "window", { value: undefined, configurable: true, writable: true });
  } else {
    const win = opts.mygoPlatform !== undefined ? { mygo: { platform: opts.mygoPlatform } } : {};
    Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  }
  if (opts.userAgent !== undefined) {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: opts.userAgent },
      configurable: true,
      writable: true,
    });
  }
}

function restoreEnv() {
  if (origWindowDescriptor) Object.defineProperty(globalThis, "window", origWindowDescriptor);
  else delete (globalThis as { window?: unknown }).window;
  if (origNavigatorDescriptor) Object.defineProperty(globalThis, "navigator", origNavigatorDescriptor);
  else delete (globalThis as { navigator?: unknown }).navigator;
}

afterEach(restoreEnv);

describe("isMac", () => {
  it("prefers window.mygo.platform over navigator.userAgent", () => {
    stubEnv({
      mygoPlatform: "win32",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });
    expect(isMac()).toBe(false);

    stubEnv({
      mygoPlatform: "linux",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });
    expect(isMac()).toBe(false);

    stubEnv({
      mygoPlatform: "darwin",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
    expect(isMac()).toBe(true);
  });

  it("falls back to navigator.userAgent outside MyGo", () => {
    stubEnv({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15" });
    expect(isMac()).toBe(true);

    stubEnv({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" });
    expect(isMac()).toBe(false);

    stubEnv({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" });
    expect(isMac()).toBe(false);
  });

  it("defaults to macOS in headless Node environments without OS userAgent tokens", () => {
    stubEnv({ omitWindow: true, userAgent: "Node.js/24" });
    expect(isMac()).toBe(true);
  });
});

describe("labels and shortcut formatting", () => {
  it("renders macOS symbols and Finder terminology on darwin", () => {
    stubEnv({ mygoPlatform: "darwin" });
    expect(modLabel()).toBe("⌘");
    expect(altLabel()).toBe("⌥");
    expect(shiftLabel()).toBe("⇧");
    expect(altKeyName()).toBe("⌥");
    expect(fileManagerName()).toBe("访达");
    expect(revealInFileManager()).toBe("在访达中显示");
    expect(revealInFileManager("译文 PDF")).toBe("在访达中显示译文 PDF");

    expect(formatShortcut({ key: "p", mod: true })).toBe("⌘P");
    expect(formatShortcut({ key: "t", mod: true, shift: true })).toBe("⇧⌘T");
    expect(formatShortcut({ key: "a", mod: true, alt: true })).toBe("⌥⌘A");
    expect(formatShortcut({ key: "Enter", mod: true })).toBe("⌘↩");
    expect(formatShortcut({ key: "Enter" })).toBe("↩");
    expect(formatShortcut({ key: "PageUp" })).toBe("Page Up");
    expect(formatAriaShortcut({ key: "p", mod: true })).toBe("Meta+P");
    expect(formatAriaShortcut({ key: "t", mod: true, shift: true })).toBe("Shift+Meta+T");
    expect(formatAriaShortcut({ key: "a", mod: true, alt: true })).toBe("Alt+Meta+A");
  });

  it("renders Windows/Linux labels and Explorer terminology on win32", () => {
    stubEnv({ mygoPlatform: "win32" });
    expect(modLabel()).toBe("Ctrl+");
    expect(altLabel()).toBe("Alt+");
    expect(shiftLabel()).toBe("Shift+");
    expect(altKeyName()).toBe("Alt");
    expect(fileManagerName()).toBe("文件资源管理器");
    expect(revealInFileManager()).toBe("在文件资源管理器中显示");
    expect(revealInFileManager("译文 PDF")).toBe("在文件资源管理器中显示译文 PDF");

    expect(formatShortcut({ key: "p", mod: true })).toBe("Ctrl+P");
    expect(formatShortcut({ key: "t", mod: true, shift: true })).toBe("Ctrl+Shift+T");
    expect(formatShortcut({ key: "a", mod: true, alt: true })).toBe("Ctrl+Alt+A");
    expect(formatShortcut({ key: "Enter", mod: true })).toBe("Ctrl+Enter");
    expect(formatShortcut({ key: "Enter" })).toBe("Enter");
    expect(formatShortcut({ key: "PageDown" })).toBe("Page Down");
    expect(formatAriaShortcut({ key: "p", mod: true })).toBe("Control+P");
    expect(formatAriaShortcut({ key: "t", mod: true, shift: true })).toBe("Control+Shift+T");
    expect(formatAriaShortcut({ key: "a", mod: true, alt: true })).toBe("Control+Alt+A");
  });
});
