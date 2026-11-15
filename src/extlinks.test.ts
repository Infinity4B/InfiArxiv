import { describe, expect, it } from "vitest";
import { externalURL } from "./extlinks";

describe("externalURL", () => {
  it("sends web pages to the browser from the built app", () => {
    const own = new URL("mygo://localhost/").origin;
    expect(externalURL("https://example.com/", own)).toBe("https://example.com/");
    expect(externalURL("http://arxiv.org/abs/2401.00001", own)).toBe("http://arxiv.org/abs/2401.00001");
  });

  it("keeps the app's own pages and other schemes in the window", () => {
    const own = new URL("mygo://localhost/").origin;
    expect(externalURL("mygo://localhost/#x", own)).toBeNull();
    expect(externalURL("paper://localhost/a/paper.pdf", own)).toBeNull();
    expect(externalURL("mailto:a@example.com", own)).toBeNull();
    expect(externalURL("not a url", own)).toBeNull();
  });

  it("keeps the dev server's pages in the window during development", () => {
    const own = "http://localhost:5173";
    expect(externalURL("http://localhost:5173/#page=2", own)).toBeNull();
    expect(externalURL("http://localhost:5174/", own)).toBe("http://localhost:5174/");
    expect(externalURL("https://example.com/a?b#c", own)).toBe("https://example.com/a?b#c");
  });
});
