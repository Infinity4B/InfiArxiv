import { describe, expect, it } from "vitest";
import {
  canTranslateAppendix,
  canTranslateWithAppendix,
  effectiveAppendix,
  hasUntranslatedOptional,
  pulseDelay,
  translating,
  waitable,
} from "./waiting";

describe("waitable", () => {
  it("is what the engine translates", () => {
    expect(waitable({ kind: "text", text: "Attention is all you need." }, false)).toBe(true);
    expect(waitable({ kind: "heading", text: "1 Intro" }, false)).toBe(true);
    // Numbers, formulas and marks alone are left as they are.
    expect(waitable({ kind: "text", text: "12.5 (3)" }, false)).toBe(false);
    expect(waitable({ kind: "text", text: "x" }, false)).toBe(false);
    expect(waitable({ kind: "text", text: "$^{1}$" }, false)).toBe(false);
  });
  it("counts letters without the style tags", () => {
    expect(waitable({ kind: "text", text: "<b>x</b>" }, false)).toBe(false);
    expect(waitable({ kind: "text", text: "<i>xy</i>" }, false)).toBe(true);
    expect(waitable({ kind: "text", text: "<code><c=#70ad47>1</c></code>" }, false)).toBe(false);
    expect(waitable({ kind: "text", text: "注意" }, false)).toBe(true);
  });
  it("leaves references out unless they are translated", () => {
    const ref = { kind: "reference", text: "[1] A. Vaswani et al. Attention is all you need." };
    expect(waitable(ref, false)).toBe(false);
    expect(waitable(ref, true)).toBe(true);
  });
  it("leaves appendix blocks out unless appendix translation is enabled", () => {
    const appText = { kind: "text", text: "Proof of Theorem 1 follows by induction.", appendix: true };
    const appHeading = { kind: "heading", text: "Appendix A", appendix: true };
    const appCell = { kind: "cell", text: "Baseline", appendix: true };
    for (const b of [appText, appHeading, appCell]) {
      expect(waitable(b, false)).toBe(false);
      expect(waitable(b, true, false)).toBe(false);
      expect(waitable(b, false, true)).toBe(true);
      expect(waitable(b, true, true)).toBe(true);
    }
    // Non-letter appendix blocks still stay non-waitable even when appendix is enabled.
    expect(waitable({ kind: "text", text: "12.5", appendix: true }, true, true)).toBe(false);
  });
});

describe("translating", () => {
  const tr = { language: "zh-Hans", partial: true };
  const task = (status: string, target = "zh-Hans", paperId = "p") => ({ paperId, target, status });
  it("is a partial translation with its task under way", () => {
    for (const s of ["queued", "preparing", "running"]) expect(translating("p", tr, [task(s)])).toBe(true);
  });
  it("is not once the task ended", () => {
    for (const s of ["completed", "review", "failed", "cancelled", "interrupted"]) expect(translating("p", tr, [task(s)])).toBe(false);
    expect(translating("p", tr, [])).toBe(false);
  });
  it("is not for another paper or language, or a finished translation", () => {
    expect(translating("p", tr, [task("running", "en")])).toBe(false);
    expect(translating("p", tr, [task("running", "zh-Hans", "q")])).toBe(false);
    expect(translating("p", { ...tr, partial: false }, [task("running")])).toBe(false);
    expect(translating("p", undefined, [task("running")])).toBe(false);
  });
});

describe("pulseDelay", () => {
  it("puts pulses started at any time in step", () => {
    expect(pulseDelay(0)).toBe("0ms");
    expect(pulseDelay(400)).toBe("-400ms");
    expect(pulseDelay(1600 * 7 + 400)).toBe("-400ms");
    expect(pulseDelay(250, 1000)).toBe("-250ms");
  });
});

describe("effectiveAppendix", () => {
  it("is true if any of global, doc, or active task enables appendix", () => {
    expect(effectiveAppendix({ globalAppendix: false })).toBe(false);
    expect(effectiveAppendix({ globalAppendix: false, docAppendix: false, taskAppendix: false })).toBe(false);
    expect(effectiveAppendix({ globalAppendix: true, docAppendix: false, taskAppendix: false })).toBe(true);
    expect(effectiveAppendix({ globalAppendix: false, docAppendix: true, taskAppendix: false })).toBe(true);
    expect(effectiveAppendix({ globalAppendix: false, docAppendix: false, taskAppendix: true })).toBe(true);
  });
});

describe("canTranslateAppendix", () => {
  const blocks = [
    { id: 0, kind: "text", text: "Introduction paragraph with enough letters." },
    { id: 1, kind: "heading", text: "Appendix A", appendix: true },
    { id: 2, kind: "text", text: "Proof of Theorem 1 in the appendix.", appendix: true },
    { id: 3, kind: "text", text: "123.45", appendix: true },
  ];
  const baseDoc = () => ({
    appendix: false,
    blocks,
    items: new Map([[0, "引言"]]),
  });

  it("shows when translation exists, is current, appendix is not selected, and untranslated waitable appendix blocks remain", () => {
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: baseDoc(),
      }),
    ).toBe(true);
  });

  it("hides when global appendix setting is on", () => {
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: true,
        references: false,
        doc: baseDoc(),
      }),
    ).toBe(false);
  });

  it("hides when paper appendix is already selected (doc or active task)", () => {
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: { ...baseDoc(), appendix: true },
      }),
    ).toBe(false);
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: baseDoc(),
        taskAppendix: true,
      }),
    ).toBe(false);
  });

  it("hides when there are no untranslated waitable appendix blocks", () => {
    // No appendix blocks at all.
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: { appendix: false, blocks: [blocks[0]!], items: new Map([[0, "引言"]]) },
      }),
    ).toBe(false);
    // Only non-waitable (numeric) appendix block left untranslated.
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: {
          appendix: false,
          blocks,
          items: new Map([
            [0, "引言"],
            [1, "附录 A"],
            [2, "定理证明"],
          ]),
        },
      }),
    ).toBe(false);
  });

  it("hides when outdated, no translation, or doc not loaded", () => {
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: true,
        globalAppendix: false,
        references: false,
        doc: baseDoc(),
      }),
    ).toBe(false);
    expect(
      canTranslateAppendix({
        hasTranslation: false,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: baseDoc(),
      }),
    ).toBe(false);
    expect(
      canTranslateAppendix({
        hasTranslation: true,
        outdated: false,
        globalAppendix: false,
        references: false,
        doc: null,
      }),
    ).toBe(false);
  });
});

describe("canTranslateWithAppendix", () => {
  it("only shows when there is no translation, no active task, and global appendix is off", () => {
    expect(canTranslateWithAppendix({ hasTranslation: false, globalAppendix: false, hasActiveTask: false })).toBe(true);
    expect(canTranslateWithAppendix({ hasTranslation: true, globalAppendix: false, hasActiveTask: false })).toBe(false);
    expect(canTranslateWithAppendix({ hasTranslation: false, globalAppendix: true, hasActiveTask: false })).toBe(false);
    expect(canTranslateWithAppendix({ hasTranslation: false, globalAppendix: false, hasActiveTask: true })).toBe(false);
  });
});

describe("hasUntranslatedOptional", () => {
  const blocks = [
    { id: 0, kind: "text", text: "Body paragraph with text." },
    { id: 1, kind: "reference", text: "[1] Vaswani et al. Attention is all you need." },
    { id: 2, kind: "text", text: "Appendix proof text.", appendix: true },
  ];
  const doc = { blocks, items: new Map([[0, "正文"]]) };

  it("respects effective appendix even when global setting is off", () => {
    expect(hasUntranslatedOptional({ outdated: false, references: false, appendix: false, doc })).toBe(false);
    expect(hasUntranslatedOptional({ outdated: false, references: false, appendix: true, doc })).toBe(true);
    expect(hasUntranslatedOptional({ outdated: false, references: true, appendix: false, doc })).toBe(true);
    expect(hasUntranslatedOptional({ outdated: true, references: true, appendix: true, doc })).toBe(false);
  });
});
