import { describe, expect, it } from "vitest";
import { fitScale, sideSlack, type Measure } from "./fit";

/** A translation as tall as height(scale) in a box 1 high, sticking out
 * sideways where wide(scale). */
const layout =
  (height: (s: number) => number, wide: (s: number) => boolean = () => false) =>
  (s: number): Measure => ({ tall: height(s) > 1, wide: wide(s) });

describe("sideSlack", () => {
  it("lets KaTeX's 2px cell at the end of a line stick out at any size", () => {
    for (const px of [4, 8, 12, 24]) expect(sideSlack(px)).toBeGreaterThan(2);
  });

  it("grows with the font", () => {
    expect(sideSlack(40)).toBe(10);
  });
});

describe("fitScale", () => {
  it("keeps the full size when the translation fits", () => {
    expect(fitScale(layout(() => 0.6), 0.5)).toEqual({ scale: 1, over: false });
  });

  it("shrinks a tall translation to about the largest size that fits", () => {
    // Height goes with the square of the scale: it fits up to 1/√1.4.
    const { scale, over } = fitScale(layout((s) => 1.4 * s * s), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeLessThanOrEqual(1 / Math.sqrt(1.4));
    expect(scale).toBeGreaterThan(1 / Math.sqrt(1.4) - 0.5 / 64);
  });

  it("does not shrink for what sticks out sideways at every size", () => {
    // A sub- or superscript at the end of a line, past the slack at any size.
    const { scale, over } = fitScale(layout(() => 0.5, () => true), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeGreaterThan(0.99);
  });

  it("takes the largest short size when no size is narrow enough", () => {
    const { scale, over } = fitScale(layout((s) => 1.4 * s * s, () => true), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeGreaterThan(1 / Math.sqrt(1.4) - 0.5 / 64);
    expect(scale).toBeLessThanOrEqual(1 / Math.sqrt(1.4));
  });

  it("still shrinks a translation that is too wide until it is not", () => {
    // A long formula that cannot break, narrow enough from 0.7 down.
    const { scale, over } = fitScale(layout(() => 0.5, (s) => s > 0.7), 0.5);
    expect(over).toBe(false);
    expect(scale).toBeLessThanOrEqual(0.7);
    expect(scale).toBeGreaterThan(0.69);
  });

  it("lets a translation too tall at the smallest size grow below its box", () => {
    expect(fitScale(layout((s) => 3 * s), 0.5)).toEqual({ scale: 0.5, over: true });
  });
});
