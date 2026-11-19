import { describe, expect, it } from "vitest";
import { markdownReady, plainHTML } from "./markdown";

describe("plainHTML", () => {
  it("shows the text as it is, escaped, until the renderer loads", () => {
    expect(plainHTML("a <b> & 'c'\n**d**\n\n\n e \n")).toBe("<p>a &lt;b&gt; &amp; &#39;c&#39;<br>**d**</p><p>e</p>");
    expect(plainHTML("")).toBe("");
  });
});

describe("markdownReady", () => {
  it("loads the renderer", async () => {
    await expect(markdownReady).resolves.toBeUndefined();
  });
});
