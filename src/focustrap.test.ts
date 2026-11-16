import { describe, expect, it } from "vitest";
import { radioStops, strayFocus, trapTab } from "./focustrap";

describe("trapTab", () => {
  it("leaves moves between the dialog's tab stops to the browser", () => {
    expect(trapTab(0, 3, false)).toBeUndefined();
    expect(trapTab(1, 3, false)).toBeUndefined();
    expect(trapTab(2, 3, true)).toBeUndefined();
    expect(trapTab(1, 3, true)).toBeUndefined();
  });

  it("goes round past the last and before the first", () => {
    expect(trapTab(2, 3, false)).toBe(0);
    expect(trapTab(0, 3, true)).toBe(2);
  });

  it("stays on the one tab stop there is", () => {
    expect(trapTab(0, 1, false)).toBe(0);
    expect(trapTab(0, 1, true)).toBe(0);
  });

  it("brings focus from outside the tab stops in at the near end", () => {
    // On the dialog itself, behind it, or in a toast.
    expect(trapTab(-1, 3, false)).toBe(0);
    expect(trapTab(-1, 3, true)).toBe(2);
  });

  it("holds focus on the dialog when nothing in it takes focus", () => {
    expect(trapTab(-1, 0, false)).toBe(-1);
    expect(trapTab(-1, 0, true)).toBe(-1);
  });
});

describe("strayFocus", () => {
  const at = (p: Partial<Parameters<typeof strayFocus>[0]>) =>
    strayFocus({ inDialog: false, inToast: false, afterDialog: false, ...p });

  it("brings back focus that went behind the dialog", () => {
    expect(at({})).toBe(true);
  });

  it("lets focus stay in the dialog, a toast, or what opened over it", () => {
    expect(at({ inDialog: true })).toBe(false);
    expect(at({ inToast: true })).toBe(false);
    expect(at({ afterDialog: true })).toBe(false);
  });
});

describe("radioStops", () => {
  const r = (name: string, checked = false, form?: unknown) => ({ name, checked, form });

  it("stops at the checked radio of a group", () => {
    const g = [r("a"), r("a", true), r("a")];
    expect(radioStops(g)).toEqual([g[1]]);
  });

  it("stops at the first radio of a group with none checked", () => {
    const g = [r("a"), r("a")];
    expect(radioStops(g)).toEqual([g[0]]);
  });

  it("keeps one per group, and every radio without a name", () => {
    const rs = [r("a"), r(""), r("b", true), r("a", true), r("b"), r("")];
    expect(radioStops(rs)).toEqual([rs[1], rs[2], rs[3], rs[5]]);
  });

  it("tells groups of the same name in different forms apart", () => {
    const f1 = {};
    const f2 = {};
    const rs = [r("a", false, f1), r("a", false, f2), r("a", true, f2)];
    expect(radioStops(rs)).toEqual([rs[0], rs[2]]);
  });
});
