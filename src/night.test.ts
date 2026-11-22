import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, NIGHT_KEY, isDark, nightOn, readPrefs, toggled, writePrefs } from "./night";
import type { KeyValue } from "./viewmemory";

function store(init: Record<string, string> = {}): KeyValue & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("isDark", () => {
  it("is the theme chosen, or the system's when it follows the system", () => {
    expect(isDark("dark", false)).toBe(true);
    expect(isDark("light", true)).toBe(false);
    expect(isDark("system", true)).toBe(true);
    expect(isDark("system", false)).toBe(false);
  });
});

describe("nightOn", () => {
  it("follows the appearance until the user chooses", () => {
    expect(nightOn(true, null)).toBe(true);
    expect(nightOn(false, null)).toBe(false);
  });

  it("is as the user chose, whatever the appearance", () => {
    for (const dark of [true, false]) {
      expect(nightOn(dark, true)).toBe(true);
      expect(nightOn(dark, false)).toBe(false);
    }
  });
});

describe("toggled", () => {
  it("turns night reading off in a dark app, and on in a light one", () => {
    expect(toggled(true, null)).toBe(false);
    expect(toggled(false, null)).toBe(true);
    expect(nightOn(true, toggled(true, null))).toBe(false);
    expect(nightOn(false, toggled(false, null))).toBe(true);
  });

  it("goes back to following the appearance when switched back", () => {
    expect(toggled(true, false)).toBeNull();
    expect(toggled(false, true)).toBeNull();
  });

  it("keeps a choice the appearance changed under", () => {
    // Turned on by day, then the system went dark: turning it off now is a
    // choice against the appearance.
    expect(toggled(true, true)).toBe(false);
    expect(toggled(false, false)).toBe(true);
  });

  it("always switches what shows", () => {
    for (const dark of [true, false])
      for (const o of [null, true, false]) expect(nightOn(dark, toggled(dark, o))).toBe(!nightOn(dark, o));
  });
});

describe("readPrefs and writePrefs", () => {
  it("give the defaults with nothing kept, or nowhere to keep it", () => {
    expect(readPrefs(store())).toEqual(DEFAULT_PREFS);
    expect(readPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(DEFAULT_PREFS).toEqual({ override: null, keepImages: false });
  });

  it("keep the user's choices", () => {
    const s = store();
    writePrefs(s, { override: false, keepImages: true });
    expect(readPrefs(s)).toEqual({ override: false, keepImages: true });
    writePrefs(s, { override: null, keepImages: false });
    expect(readPrefs(s)).toEqual({ override: null, keepImages: false });
  });

  it("ignore what is not theirs", () => {
    expect(readPrefs(store({ [NIGHT_KEY]: "{oops" }))).toEqual(DEFAULT_PREFS);
    expect(readPrefs(store({ [NIGHT_KEY]: "3" }))).toEqual(DEFAULT_PREFS);
    expect(readPrefs(store({ [NIGHT_KEY]: '{"override":"yes","keepImages":1}' }))).toEqual(DEFAULT_PREFS);
  });

  it("survive a store that throws", () => {
    const bad: KeyValue = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(readPrefs(bad)).toEqual(DEFAULT_PREFS);
    expect(() => writePrefs(bad, DEFAULT_PREFS)).not.toThrow();
  });
});
