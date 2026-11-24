import { describe, expect, it } from "vitest";
import { LAYOUT_VERSION } from "./layout";

// The backend refuses layouts whose version it doesn't know, so the two
// constants have to move together.
describe("LAYOUT_VERSION", () => {
  it("matches LayoutVersion in internal/engine/engine.go", async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(path: URL, enc: "utf8"): string };
    const go = fs.readFileSync(new URL("../internal/engine/engine.go", import.meta.url), "utf8");
    const m = /const LayoutVersion = (\d+)/.exec(go);
    expect(m, "const LayoutVersion not found in engine.go").not.toBeNull();
    expect(Number(m![1])).toBe(LAYOUT_VERSION);
  });
});
