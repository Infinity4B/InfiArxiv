import { describe, expect, it } from "vitest";
import { SelectPress, inSight, popoverPlace, pressedView } from "./selpopover";

/** A tree of named nodes, standing in for the DOM: each holds itself and
 * those below it. */
class FakeNode {
  constructor(readonly name: string, readonly parent: FakeNode | null = null) {}
  contains(n: Node | null): boolean {
    for (let at = n as unknown as FakeNode | null; at; at = at.parent) if (at === this) return true;
    return false;
  }
}
const node = (n: FakeNode) => n as unknown as Node;

const stage = new FakeNode("stage");
const left = { name: "left", el: new FakeNode("left.el", stage) };
const right = { name: "right", el: new FakeNode("right.el", stage) };
const leftText = new FakeNode("textLayer span", new FakeNode("page", left.el));
const rightBlock = new FakeNode("tr-block", new FakeNode("tr-layer", new FakeNode("page", right.el)));
const toolbar = new FakeNode("toolbar");

describe("pressedView", () => {
  it("finds the view whose pages were pressed", () => {
    expect(pressedView([left, right], node(leftText))).toBe(left);
    expect(pressedView([left, right], node(rightBlock))).toBe(right);
  });

  it("is none for a press outside the views", () => {
    expect(pressedView([left, right], node(toolbar))).toBeNull();
    expect(pressedView([left, right], node(stage))).toBeNull();
    expect(pressedView([left, right], null)).toBeNull();
  });

  it("is none for a press on a view's scroll bar, its own element", () => {
    expect(pressedView([left, right], node(left.el))).toBeNull();
  });
});

describe("SelectPress", () => {
  const primary = { button: 0, ctrlKey: false };

  it("gives the view the press began in when the button comes up, wherever", () => {
    const p = new SelectPress<string>();
    p.down("left", primary);
    expect(p.up({ button: 0 })).toBe("left");
  });

  it("gives it once: a second up without a press is nothing", () => {
    const p = new SelectPress<string>();
    p.down("left", primary);
    p.up({ button: 0 });
    expect(p.up({ button: 0 })).toBeNull();
  });

  it("forgets the view for a press outside the views", () => {
    const p = new SelectPress<string>();
    p.down("left", primary);
    p.down(null, primary);
    expect(p.up({ button: 0 })).toBeNull();
  });

  it("leaves out control clicks and other buttons, which open the context menu", () => {
    const p = new SelectPress<string>();
    p.down("left", { button: 0, ctrlKey: true });
    expect(p.up({ button: 0 })).toBeNull();
    p.down("left", { button: 2, ctrlKey: false });
    expect(p.up({ button: 2 })).toBeNull();
    p.down("left", primary);
    expect(p.up({ button: 2 })).toBeNull();
  });
});

describe("popoverPlace", () => {
  const host = { left: 100, top: 50, width: 800 };
  const size = { w: 300, h: 38 };
  const sel = (left: number, top: number, width: number, height = 20) => ({ left, top, right: left + width, bottom: top + height, width });

  it("goes above the middle of the selection", () => {
    // Middle at 500, less half the width, in the host: 500 - 150 - 100.
    expect(popoverPlace(sel(400, 400, 200), host, size)).toEqual({ x: 250, y: 400 - 50 - 38 - 8 });
  });

  it("goes below where the toolbar would cover it", () => {
    expect(popoverPlace(sel(400, 120, 200), host, size)).toEqual({ x: 250, y: 140 - 50 + 8 });
  });

  it("stays 8px inside the reader at the sides", () => {
    expect(popoverPlace(sel(100, 400, 20), host, size).x).toBe(8);
    expect(popoverPlace(sel(880, 400, 20), host, size).x).toBe(800 - 300 - 8);
  });
});

describe("inSight", () => {
  const box = { left: 0, top: 100, right: 600, bottom: 700 };

  it("is true for a selection any of which shows", () => {
    expect(inSight({ left: 10, top: 300, right: 200, bottom: 320 }, box)).toBe(true);
    expect(inSight({ left: 10, top: 90, right: 200, bottom: 110 }, box)).toBe(true);
  });

  it("is false for one scrolled out of the view", () => {
    expect(inSight({ left: 10, top: 40, right: 200, bottom: 100 }, box)).toBe(false);
    expect(inSight({ left: 10, top: 700, right: 200, bottom: 720 }, box)).toBe(false);
    expect(inSight({ left: 600, top: 300, right: 800, bottom: 320 }, box)).toBe(false);
  });
});

// The translations' layer has a z-index above the popover's; each view
// must stack its pages on their own, or the translations cover the popover
// that shows over them (#137).
describe("style.css", () => {
  it("isolates each view's stacking", async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(path: URL, enc: "utf8"): string };
    const css = fs.readFileSync(new URL("./style.css", import.meta.url), "utf8");
    const rule = /^\.pdf-container \{([^}]*)\}/m.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/isolation:\s*isolate/);
  });
});
