import { describe, expect, it } from "vitest";
import { changedFields, parseInteger, parsePrice, Tracker, type FormValues } from "./formstate";

describe("Tracker", () => {
  const form = (init: FormValues) => {
    const values = { ...init };
    return { values, tracker: new Tracker(() => values) };
  };

  it("is clean as opened", () => {
    const { tracker } = form({ model: "deepseek-chat", refs: true });
    expect(tracker.dirty).toBe(false);
    expect(tracker.changed()).toEqual([]);
  });

  it("notices edited text and toggled checkboxes", () => {
    const { values, tracker } = form({ model: "deepseek-chat", refs: true });
    values.model = "qwen-plus";
    expect(tracker.dirty).toBe(true);
    values.refs = false;
    expect(tracker.changed()).toEqual(["model", "refs"]);
  });

  it("is clean again when an edit is undone", () => {
    const { values, tracker } = form({ batch: "6000" });
    values.batch = "60";
    expect(tracker.dirty).toBe(true);
    values.batch = "6000";
    expect(tracker.dirty).toBe(false);
  });

  it("keeps a copy of the values it opened with", () => {
    const init = { name: "DeepSeek" };
    const tracker = new Tracker(() => init);
    init.name = "Kimi";
    // Reading returns the same object, but the baseline was a copy.
    expect(tracker.dirty).toBe(true);
  });

  it("takes saved values as the new baseline", () => {
    const { values, tracker } = form({ key: "", url: "https://a" });
    values.url = "https://b";
    values.key = "secret";
    tracker.reset();
    expect(tracker.dirty).toBe(false);
    values.url = "https://a";
    expect(tracker.changed()).toEqual(["url"]);
  });
});

describe("changedFields", () => {
  it("counts fields present on one side only", () => {
    expect(changedFields({ a: "1" }, { a: "1", b: "" })).toEqual(["b"]);
    expect(changedFields({ a: false }, {})).toEqual(["a"]);
  });

  it("tells a checkbox from text", () => {
    expect(changedFields({ a: "true" }, { a: true })).toEqual(["a"]);
  });
});

describe("parseInteger", () => {
  it("reads whole numbers in range", () => {
    expect(parseInteger("6000", 1000, 30000)).toEqual({ ok: true, value: 6000 });
    expect(parseInteger(" 1000 ", 1000, 30000)).toEqual({ ok: true, value: 1000 });
    expect(parseInteger("30000", 1000, 30000)).toEqual({ ok: true, value: 30000 });
  });

  it("rejects what used to fall back to the default silently", () => {
    for (const raw of ["", "0", "999", "30001", "1.5", "abc", "-3"]) {
      const r = parseInteger(raw, 1000, 30000);
      expect(r.ok, raw).toBe(false);
      if (!r.ok) expect(r.error).toBe("请填写 1000–30000 之间的整数");
    }
  });
});

describe("parsePrice", () => {
  it("takes empty as no price", () => {
    expect(parsePrice("")).toEqual({ ok: true, value: 0 });
    expect(parsePrice("  ")).toEqual({ ok: true, value: 0 });
  });

  it("reads non-negative numbers", () => {
    expect(parsePrice("0")).toEqual({ ok: true, value: 0 });
    expect(parsePrice("2.5")).toEqual({ ok: true, value: 2.5 });
  });

  it("rejects negative and non-numbers", () => {
    expect(parsePrice("-1").ok).toBe(false);
    expect(parsePrice("x").ok).toBe(false);
  });
});
