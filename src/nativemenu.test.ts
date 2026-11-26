import { describe, expect, it } from "vitest";
import { keepsNativeMenu } from "./nativemenu";

/** target is an element inside elements matching the given selectors. */
function target(...matches: string[]) {
  return { closest: (sel: string) => (matches.some((m) => sel.includes(m)) ? {} : null) };
}

describe("keepsNativeMenu", () => {
  it("hides the menu on blank chrome, as the library and discover pages", () => {
    expect(keepsNativeMenu(target(), "")).toBe(false);
    expect(keepsNativeMenu(null, "")).toBe(false);
    expect(keepsNativeMenu(target(), "  \n")).toBe(false);
  });

  it("keeps it in text fields, on selected text and on web links", () => {
    expect(keepsNativeMenu(target("textarea"), "")).toBe(true);
    expect(keepsNativeMenu(target("input:not"), "")).toBe(true);
    expect(keepsNativeMenu(target("[contenteditable]"), "")).toBe(true);
    expect(keepsNativeMenu(target(), "selected words")).toBe(true);
    expect(keepsNativeMenu(target('a[href^="https:"]'), "")).toBe(true);
  });
});
