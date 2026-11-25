import { describe, expect, it } from "vitest";
import { markdownReady, normalizeMath, parseNormalized, plainHTML } from "./markdown";
import { ALLOWED_URI_REGEXP } from "./mdrender";
import { rewriteNoteImages } from "./noteslogic";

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

  it("parses notes Markdown with rewritten images and allows infiarxiv:// and paper:// URIs", async () => {
    await markdownReady;
    const html = parseNormalized(
      normalizeMath(
        rewriteNoteImages(
          "![](note-0123456789ab.png)\n\n图：[第 3 页](infiarxiv://paper/2306.14048?page=3)",
          (f) => `paper://localhost/2306.14048/${f}`,
        ),
      ),
    );
    expect(html).toContain('src="paper://localhost/2306.14048/note-0123456789ab.png"');
    expect(html).toContain('href="infiarxiv://paper/2306.14048?page=3"');
    expect(ALLOWED_URI_REGEXP.test("https://arxiv.org/abs/2306.14048")).toBe(true);
    expect(ALLOWED_URI_REGEXP.test("infiarxiv://paper/2306.14048?page=3")).toBe(true);
    expect(ALLOWED_URI_REGEXP.test("paper://localhost/2306.14048/note-0123456789ab.png")).toBe(true);
    expect(ALLOWED_URI_REGEXP.test("foo/bar")).toBe(true);
    expect(ALLOWED_URI_REGEXP.test("javascript:alert(1)")).toBe(false);
    expect(ALLOWED_URI_REGEXP.test("x-apple-test:foo")).toBe(false);
    expect(ALLOWED_URI_REGEXP.test("vbscript:msgbox(1)")).toBe(false);
  });
});
