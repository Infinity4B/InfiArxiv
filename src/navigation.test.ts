import { describe, expect, it } from "vitest";
import { NavHistory, parsePage, samePlace, type Place } from "./navigation";

const at = (page: number, top = 0, x = 0.5): Place => ({ page, top, x });

describe("samePlace", () => {
  it("takes places a few lines apart as the same", () => {
    expect(samePlace(at(3, 0.2), at(3, 0.205))).toBe(true);
    expect(samePlace(at(3, 0.2), at(3, 0.25))).toBe(false);
    expect(samePlace(at(3, 0.2), at(4, 0.2))).toBe(false);
    expect(samePlace(at(3, 0.2, 0.2), at(3, 0.2, 0.8))).toBe(false);
  });
});

describe("NavHistory", () => {
  it("goes back to where each jump left, and forward again", () => {
    const h = new NavHistory();
    expect(h.canBack).toBe(false);
    expect(h.canForward).toBe(false);
    h.push(at(2, 0.3)); // a citation on page 2 jumps to page 9
    h.push(at(9, 0.1)); // a figure link on page 9 jumps to page 5
    expect(h.canBack).toBe(true);
    expect(h.back(at(5))).toEqual(at(9, 0.1));
    expect(h.back(at(9, 0.1))).toEqual(at(2, 0.3));
    expect(h.canBack).toBe(false);
    expect(h.back(at(2, 0.3))).toBeUndefined();
    expect(h.canForward).toBe(true);
    expect(h.forward(at(2, 0.3))).toEqual(at(9, 0.1));
    expect(h.forward(at(9, 0.1))).toEqual(at(5));
    expect(h.canForward).toBe(false);
    expect(h.back(at(5))).toEqual(at(9, 0.1));
  });

  it("forgets the places gone back from on a new jump", () => {
    const h = new NavHistory();
    h.push(at(1));
    h.push(at(4));
    expect(h.back(at(7))).toEqual(at(4));
    expect(h.canForward).toBe(true);
    h.push(at(4, 0.5));
    expect(h.canForward).toBe(false);
    expect(h.back(at(8))).toEqual(at(4, 0.5));
    expect(h.back(at(4, 0.5))).toEqual(at(1));
  });

  it("keeps a place jumped from twice in a row once, the latest", () => {
    const h = new NavHistory();
    h.push(at(3, 0.2));
    h.push(at(3, 0.204));
    expect(h.back(at(10))).toEqual(at(3, 0.204));
    expect(h.canBack).toBe(false);
  });

  it("passes over places where the reader already is", () => {
    const h = new NavHistory();
    h.push(at(1));
    h.push(at(6, 0.4));
    // Scrolled back to page 6 by hand: back goes on to page 1.
    expect(h.back(at(6, 0.4))).toEqual(at(1));
    expect(h.canBack).toBe(false);
    // Nowhere else to go: nothing changes.
    const fresh = new NavHistory();
    fresh.push(at(2));
    expect(fresh.back(at(2))).toBeUndefined();
    expect(fresh.canBack).toBe(true);
    expect(fresh.canForward).toBe(false);
  });

  it("keeps at most max places, dropping the oldest", () => {
    const h = new NavHistory(3);
    for (let p = 1; p <= 5; p++) h.push(at(p));
    expect(h.back(at(9))).toEqual(at(5));
    expect(h.back(at(5))).toEqual(at(4));
    expect(h.back(at(4))).toEqual(at(3));
    expect(h.back(at(3))).toBeUndefined();
  });

  it("clears for another paper, and tells its listeners of changes", () => {
    const h = new NavHistory();
    let calls = 0;
    const off = h.on(() => calls++);
    h.push(at(1));
    h.back(at(2));
    h.forward(at(1));
    expect(calls).toBe(3);
    h.clear();
    expect(calls).toBe(4);
    expect(h.canBack || h.canForward).toBe(false);
    h.clear();
    expect(calls).toBe(4);
    off();
    h.push(at(1));
    expect(calls).toBe(4);
  });

  it("keeps whatever else the places carry", () => {
    const h = new NavHistory<Place & { scale: number }>();
    h.push({ ...at(2), scale: 1.5 });
    expect(h.back({ ...at(3), scale: 1 })).toEqual({ ...at(2), scale: 1.5 });
  });
});

describe("parsePage", () => {
  it("reads a page the paper has", () => {
    expect(parsePage("7", 12)).toBe(7);
    expect(parsePage(" 12 ", 12)).toBe(12);
    expect(parsePage("1", 1)).toBe(1);
    expect(parsePage("007", 12)).toBe(7);
  });

  it("reads the full-width digits of an input method", () => {
    expect(parsePage("１２", 20)).toBe(12);
  });

  it("refuses what is out of range or not a page number", () => {
    expect(parsePage("0", 12)).toBeNull();
    expect(parsePage("13", 12)).toBeNull();
    expect(parsePage("", 12)).toBeNull();
    expect(parsePage("  ", 12)).toBeNull();
    expect(parsePage("-3", 12)).toBeNull();
    expect(parsePage("2.5", 12)).toBeNull();
    expect(parsePage("3a", 12)).toBeNull();
    expect(parsePage("1e1", 12)).toBeNull();
    expect(parsePage("5", 0)).toBeNull();
  });
});
