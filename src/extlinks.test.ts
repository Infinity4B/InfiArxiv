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

  it("keeps Windows WebView2 virtual local hosts and subdomains in the window", () => {
    const own = "http://mygo.localhost";
    expect(externalURL("http://mygo.localhost/#paper", own)).toBeNull();
    expect(externalURL("http://paper.localhost/2401.00001/paper.pdf", own)).toBeNull();
    expect(externalURL("http://font.localhost/SimSun.ttf", own)).toBeNull();
    expect(externalURL("https://PAPER.LOCALHOST/2401.00001/img.png", own)).toBeNull();
    expect(externalURL("http://sub.paper.localhost/a", own)).toBeNull();
    expect(externalURL("http://a.b.font.localhost/x.woff2", own)).toBeNull();
    expect(externalURL("http://app.mygo.localhost/index.html", own)).toBeNull();

    // Lookalike or suffix-spoofed external hosts must still open externally.
    expect(externalURL("http://not-paper.localhost/a", own)).toBe("http://not-paper.localhost/a");
    expect(externalURL("https://paper.localhost.evil.com/a", own)).toBe("https://paper.localhost.evil.com/a");
    expect(externalURL("https://mygo.localhost.attacker.org/", own)).toBe("https://mygo.localhost.attacker.org/");
    expect(externalURL("http://evilfont.localhost/f", own)).toBe("http://evilfont.localhost/f");
    expect(externalURL("https://arxiv.org/abs/2401.00001", own)).toBe("https://arxiv.org/abs/2401.00001");
  });
});
