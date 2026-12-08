// Cross-platform OS detection, modifier/shortcut formatting, and OS terminology.
// Reads MyGo's injected `window.mygo?.platform` first ("darwin" | "win32" | "linux"),
// falling back to `navigator.userAgent` outside MyGo (browser dev server or tests).

/**
 * isMac reports whether the app is running on macOS.
 * Prefers `window.mygo?.platform`, falls back to `navigator.userAgent`.
 * In headless Node test environments with no OS token in the UA string,
 * defaults to true (macOS) so platform-neutral tests behave identically on
 * macOS and Linux CI runners.
 */
export function isMac(): boolean {
  const platform = typeof window !== "undefined" ? window.mygo?.platform : undefined;
  if (platform) return platform === "darwin";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/Mac|iPhone|iPad|iPod/i.test(ua)) return true;
  if (/Windows|Win32|Win64|Linux|X11|Android|CrOS/i.test(ua)) return false;
  return true;
}

/** Primary command modifier prefix: "⌘" on macOS, "Ctrl+" on Windows/Linux. */
export function modLabel(): string {
  return isMac() ? "⌘" : "Ctrl+";
}

/** Alt/Option modifier prefix: "⌥" on macOS, "Alt+" on Windows/Linux. */
export function altLabel(): string {
  return isMac() ? "⌥" : "Alt+";
}

/** Shift modifier prefix: "⇧" on macOS, "Shift+" on Windows/Linux. */
export function shiftLabel(): string {
  return isMac() ? "⇧" : "Shift+";
}

/** Standalone Alt/Option key name for prose hints ("⌥" vs "Alt"). */
export function altKeyName(): string {
  return isMac() ? "⌥" : "Alt";
}

/** Native file manager name ("访达" on macOS, "文件资源管理器" on Windows/Linux). */
export function fileManagerName(): string {
  return isMac() ? "访达" : "文件资源管理器";
}

/** Action label to reveal a file or folder in the native file manager. */
export function revealInFileManager(target = ""): string {
  return `在${fileManagerName()}中显示${target}`;
}

export interface ShortcutFormatSpec {
  key: string;
  mod?: boolean;
  alt?: boolean;
  shift?: boolean;
}

function displayKey(key: string, mac: boolean): string {
  if (key === "PageUp") return "Page Up";
  if (key === "PageDown") return "Page Down";
  if (key === "Enter") return mac ? "↩" : "Enter";
  if (key.length === 1 && key >= "a" && key <= "z") return key.toUpperCase();
  return key;
}

/**
 * formatShortcut formats a key combination for display on the current platform:
 * - macOS: ⌘P, ⇧⌘T, ⌥⌘A, ⌘↩ (Apple modifier order: ⌥, ⇧, ⌘)
 * - Windows/Linux: Ctrl+P, Ctrl+Shift+T, Ctrl+Alt+A, Ctrl+Enter
 */
export function formatShortcut(spec: ShortcutFormatSpec): string {
  const mac = isMac();
  const key = displayKey(spec.key, mac);
  if (mac) {
    return `${spec.alt ? "⌥" : ""}${spec.shift ? "⇧" : ""}${spec.mod ? "⌘" : ""}${key}`;
  }
  const parts: string[] = [];
  if (spec.mod) parts.push("Ctrl");
  if (spec.alt) parts.push("Alt");
  if (spec.shift) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/** formatAriaShortcut formats a key combination for aria-keyshortcuts. */
export function formatAriaShortcut(spec: ShortcutFormatSpec): string {
  const mac = isMac();
  const key = spec.key.length === 1 && spec.key >= "a" && spec.key <= "z" ? spec.key.toUpperCase() : spec.key;
  const parts: string[] = [];
  if (mac) {
    if (spec.alt) parts.push("Alt");
    if (spec.shift) parts.push("Shift");
    if (spec.mod) parts.push("Meta");
  } else {
    if (spec.mod) parts.push("Control");
    if (spec.alt) parts.push("Alt");
    if (spec.shift) parts.push("Shift");
  }
  parts.push(key);
  return parts.join("+");
}
