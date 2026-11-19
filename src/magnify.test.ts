import { describe, expect, it } from "vitest";
import { placePopover } from "./magnify";

const view = { w: 1000, h: 800 };
const anchor = { left: 300, top: 100, right: 320, bottom: 120 };

describe("placePopover", () => {
  it("goes below the anchor, from its left edge", () => {
    expect(placePopover(anchor, { w: 400, h: 200 }, view)).toEqual({ left: 300, top: 126, maxHeight: 666 });
  });

  it("goes above when it does not fit below but does above", () => {
    const low = { left: 300, top: 600, right: 320, bottom: 620 };
    expect(placePopover(low, { w: 400, h: 300 }, view)).toEqual({ left: 300, top: 294, maxHeight: 586 });
  });

  it("takes the larger side, and scrolls, when it fits neither", () => {
    const mid = { left: 300, top: 300, right: 320, bottom: 320 };
    // 466 below, 286 above.
    expect(placePopover(mid, { w: 400, h: 700 }, view)).toEqual({ left: 300, top: 326, maxHeight: 466 });
    const high = { left: 300, top: 500, right: 320, bottom: 520 };
    // 266 below, 486 above.
    expect(placePopover(high, { w: 400, h: 700 }, view)).toEqual({ left: 300, top: 8, maxHeight: 486 });
  });

  it("stays inside the viewport sideways", () => {
    expect(placePopover({ ...anchor, left: 900 }, { w: 400, h: 100 }, view).left).toBe(592);
    expect(placePopover({ ...anchor, left: -50 }, { w: 400, h: 100 }, view).left).toBe(8);
  });
});
