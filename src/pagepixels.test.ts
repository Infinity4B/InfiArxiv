import { describe, expect, it } from "vitest";
import { coversPage } from "./pagepixels";

describe("coversPage", () => {
  const page = { left: 100, top: 50, right: 900, bottom: 1085 };

  it("is true of the canvas pdf.js drew the whole page on", () => {
    expect(coversPage(page, page)).toBe(true);
    // Rounded to whole pixels on the screen.
    expect(coversPage({ left: 100.4, top: 49.6, right: 899.5, bottom: 1085.5 }, page)).toBe(true);
  });

  it("is false of a detail view over the part of a page zoomed in that shows", () => {
    // Its class does not tell it (pdf.js sets detailView only with
    // enableOptimizedPartialRendering): the part it covers does.
    expect(coversPage({ left: 100, top: 50, right: 568, bottom: 636 }, page)).toBe(false);
    expect(coversPage({ left: 300, top: 400, right: 900, bottom: 1085 }, page)).toBe(false);
  });

  it("is true of a detail view over all of a page, which is the page drawn whole", () => {
    expect(coversPage({ ...page }, page)).toBe(true);
  });
});
