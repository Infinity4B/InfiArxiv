import { describe, expect, it } from "vitest";
import { pulseDelay, translating, waitable } from "./waiting";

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
