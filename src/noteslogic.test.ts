import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutoSaver,
  appendMarkdownBlock,
  buildPaperLink,
  computeLineDiff,
  formatAssistantNote,
  indentLines,
  insertFigureCapture,
  insertImageRef,
  isNoteImageFile,
  parsePaperLink,
  rewriteNoteImages,
  toggleWrap,
} from "./noteslogic";

describe("paper backlinks (infiarxiv://)", () => {
  it("builds and parses paper links with page and annotation", () => {
    const u1 = buildPaperLink("2306.14048", 3);
    expect(u1).toBe("infiarxiv://paper/2306.14048?page=3");
    expect(parsePaperLink(u1)).toEqual({ paperId: "2306.14048", page: 3 });

    const u2 = buildPaperLink("2306.14048", 5, "ann-42");
    expect(u2).toBe("infiarxiv://paper/2306.14048?page=5&annotation=ann-42");
    expect(parsePaperLink(u2)).toEqual({ paperId: "2306.14048", page: 5, annotationId: "ann-42" });

    const u3 = buildPaperLink("local-abc");
    expect(u3).toBe("infiarxiv://paper/local-abc");
    expect(parsePaperLink(u3)).toEqual({ paperId: "local-abc" });
  });

  it("rejects non-infiarxiv or malformed links", () => {
    expect(parsePaperLink("https://arxiv.org/abs/2306.14048")).toBeNull();
    expect(parsePaperLink("infiarxiv://other/2306.14048")).toBeNull();
    expect(parsePaperLink("infiarxiv://paper/")).toBeNull();
    expect(parsePaperLink("not a url")).toBeNull();
    expect(parsePaperLink("infiarxiv://paper/2306.14048?page=abc")).toEqual({ paperId: "2306.14048" });
    expect(parsePaperLink("infiarxiv://paper/2306.14048?page=0")).toEqual({ paperId: "2306.14048" });
  });
});

describe("editor text helpers", () => {
  it("toggles bold and italic markers cleanly", () => {
    // Wrap selection
    expect(toggleWrap("hello world", 6, 11, "**", "粗体")).toEqual({
      value: "hello **world**",
      start: 8,
      end: 13,
    });
    // Unwrap when markers surround selection
    expect(toggleWrap("hello **world**", 8, 13, "**", "粗体")).toEqual({
      value: "hello world",
      start: 6,
      end: 11,
    });
    // Insert placeholder when collapsed
    expect(toggleWrap("abc", 3, 3, "*", "斜体")).toEqual({
      value: "abc*斜体*",
      start: 4,
      end: 6,
    });
  });

  it("indents and outdents single and multiple list lines", () => {
    const src = "- one\n- two\n- three";
    const indented = indentLines(src, 6, 19, false);
    expect(indented.value).toBe("- one\n  - two\n  - three");
    const outdented = indentLines(indented.value, indented.start, indented.end, true);
    expect(outdented.value).toBe(src);
  });

  it("inserts image references and figure captures with backlinks", () => {
    const img = insertImageRef("段落一", 3, 3, "note-0123456789ab.png");
    expect(img.value).toBe("段落一\n![](note-0123456789ab.png)");

    const fig = insertFigureCapture("# 笔记", 4, 4, "note-abcdef012345.png", "2306.14048", 7);
    expect(fig.value).toBe("# 笔记\n\n![](note-abcdef012345.png)\n图：[第 7 页](infiarxiv://paper/2306.14048?page=7)\n");
  });

  it("formats assistant Q&A block and appends cleanly", () => {
    const block = formatAssistantNote("核心思想是什么？\n第二行", "通过 KV 驱逐降低显存。", "2306.14048", 4);
    expect(block).toBe("> 核心思想是什么？\n> 第二行\n> — [第 4 页](infiarxiv://paper/2306.14048?page=4)\n\n通过 KV 驱逐降低显存。");
    expect(appendMarkdownBlock("# 笔记\n", block)).toBe(`# 笔记\n\n${block}\n`);
    expect(appendMarkdownBlock("", block)).toBe(`${block}\n`);
  });

  it("rewrites note images in Markdown outside code blocks", () => {
    const md = [
      "![](note-0123456789ab.png)",
      "![图1](./note-abcdef012345.jpg \"标题\")",
      "`![](note-0123456789ab.png)`",
      "```md",
      "![](note-0123456789ab.png)",
      "```",
    ].join("\n");
    const out = rewriteNoteImages(md, (f) => `paper://localhost/p1/${f}`);
    expect(out).toContain("![](paper://localhost/p1/note-0123456789ab.png)");
    expect(out).toContain('![图1](paper://localhost/p1/note-abcdef012345.jpg "标题")');
    expect(out).toContain("`![](note-0123456789ab.png)`");
    expect(out).toContain("```md\n![](note-0123456789ab.png)\n```");
  });

  it("detects supported image files and MIME types", () => {
    expect(isNoteImageFile("image/png")).toBe(true);
    expect(isNoteImageFile("photo.WEBP")).toBe(true);
    expect(isNoteImageFile("paper.pdf")).toBe(false);
  });
});

describe("AutoSaver timing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces edits and saves once after delay", async () => {
    vi.useFakeTimers();
    const save = vi.fn().mockResolvedValue(true);
    const saver = new AutoSaver(save, 1000);

    saver.markDirty();
    await vi.advanceTimersByTimeAsync(500);
    expect(save).not.toHaveBeenCalled();

    saver.markDirty();
    await vi.advanceTimersByTimeAsync(999);
    expect(save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(saver.dirty).toBe(false);
  });

  it("flushes immediately on demand and re-saves edits made while saving", async () => {
    vi.useFakeTimers();
    let resolveFirst!: (ok: boolean) => void;
    let calls = 0;
    const saver = new AutoSaver(() => {
      calls++;
      if (calls === 1) {
        return new Promise<boolean>((r) => {
          resolveFirst = r;
        });
      }
      return Promise.resolve(true);
    }, 1000);

    saver.markDirty();
    const firstFlush = saver.flush();
    expect(calls).toBe(1);
    expect(saver.saving).toBe(true);

    // Edit arrives while first save is in flight.
    saver.markDirty();
    resolveFirst(true);
    await firstFlush;

    expect(calls).toBe(2);
    expect(saver.dirty).toBe(false);
  });

  it("keeps dirty=true when save reports conflict/failure", async () => {
    vi.useFakeTimers();
    const saver = new AutoSaver(async () => false, 1000);
    saver.markDirty();
    const ok = await saver.flush();
    expect(ok).toBe(false);
    expect(saver.dirty).toBe(true);
  });
});

describe("computeLineDiff", () => {
  it("reports unchanged, removed, and added lines", () => {
    const diff = computeLineDiff("a\nb\nc", "a\nx\nc\nd");
    expect(diff).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ]);
  });
});
