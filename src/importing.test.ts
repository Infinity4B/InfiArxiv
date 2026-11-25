import { describe, expect, it } from "vitest";
import { importReport, isFileDrag, isOutside, openPlan } from "./importing";
import type { ImportResult, LibraryPaper } from "./mygo";

const paper = (id: string) => ({ id, title: id }) as LibraryPaper;
const result = (r: Partial<ImportResult>): ImportResult => ({ imported: [], failed: [], skipped: [], ...r });

describe("importReport", () => {
  it("says nothing when nothing was chosen", () => {
    expect(importReport(result({}))).toBeNull();
  });

  it("confirms a clean import", () => {
    expect(importReport(result({ imported: [paper("a"), paper("b")] }))).toEqual({ message: "已导入 2 篇", kind: "success", ms: 3200 });
  });

  it("confirms the papers that came in when others failed", () => {
    const r = importReport(
      result({
        imported: [paper("a"), paper("b")],
        failed: [{ name: "c.pdf", error: "所选文件不是 PDF" }],
      }),
    )!;
    expect(r.message).toBe("已导入 2 篇\n1 个导入失败：c.pdf（所选文件不是 PDF）");
    expect(r.kind).toBe("error");
  });

  it("names a lone failure with its reason", () => {
    const r = importReport(result({ failed: [{ name: "c.pdf", error: "没有读取权限" }] }))!;
    expect(r.message).toBe("导入失败：c.pdf（没有读取权限）");
    expect(r.kind).toBe("error");
  });

  it("tells which dropped files were skipped for not being PDFs", () => {
    const r = importReport(result({ skipped: ["notes.docx", "fig.png"] }))!;
    expect(r.message).toBe("只能导入 PDF，已跳过：notes.docx、fig.png");
    expect(r.kind).toBe("info");
  });

  it("puts imported, failed and skipped in one toast", () => {
    const r = importReport(
      result({
        imported: [paper("a")],
        failed: [
          { name: "b.pdf", error: "x" },
          { name: "c.pdf", error: "y" },
        ],
        skipped: ["d.txt"],
      }),
    )!;
    expect(r.message).toBe("已导入 1 篇\n2 个导入失败：b.pdf（x）；c.pdf（y）\n已跳过 1 个非 PDF 文件：d.txt");
    expect(r.kind).toBe("error");
  });

  it("shortens long lists of names", () => {
    const r = importReport(result({ imported: [paper("a")], skipped: ["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"] }))!;
    expect(r.message).toBe("已导入 1 篇\n已跳过 5 个非 PDF 文件：1.txt、2.txt、3.txt 等 5 个");
    expect(r.kind).toBe("info");
  });
});

describe("isFileDrag", () => {
  it("knows files from Finder", () => {
    expect(isFileDrag(["Files"])).toBe(true);
    expect(isFileDrag(["text/uri-list", "Files"])).toBe(true);
  });

  it("leaves the page's own drags alone", () => {
    expect(isFileDrag(["application/x-infiarxiv-paper"])).toBe(false);
    expect(isFileDrag(["text/plain"])).toBe(false);
    expect(isFileDrag(undefined)).toBe(false);
  });
});

describe("isOutside", () => {
  it("tells a drag leaving the window from one moving between elements", () => {
    expect(isOutside(0, 300, 1200, 800)).toBe(true);
    expect(isOutside(600, 800, 1200, 800)).toBe(true);
    expect(isOutside(600, 400, 1200, 800)).toBe(false);
  });
});

describe("openPlan", () => {
  const has = (id: string) => ["a", "b"].includes(id);

  it("imports the files opened with the app", () => {
    expect(openPlan({ files: ["/x/one.pdf", "/x/two.pdf"], paper: "" }, "a", has)).toEqual({ files: ["/x/one.pdf", "/x/two.pdf"], paper: "a", page: 0 });
  });

  it("opens the paper of a clicked notification before the one last read", () => {
    expect(openPlan({ files: [], paper: "b" }, "a", has)).toEqual({ files: [], paper: "b", page: 0 });
  });

  it("keeps the requested page when opening a paper from the CLI", () => {
    expect(openPlan({ files: [], paper: "b", page: 5 }, "a", has)).toEqual({ files: [], paper: "b", page: 5 });
    expect(openPlan({ files: [], paper: "gone", page: 5 }, "a", has)).toEqual({ files: [], paper: "a", page: 0 });
  });

  it("passes over papers no longer in the library", () => {
    expect(openPlan({ files: [], paper: "gone" }, "a", has).paper).toBe("a");
    expect(openPlan({ files: [], paper: "gone" }, "also-gone", has).paper).toBeNull();
  });

  it("falls back when nothing could be taken", () => {
    expect(openPlan(null, "b", has)).toEqual({ files: [], paper: "b", page: 0 });
    expect(openPlan(undefined, null, has)).toEqual({ files: [], paper: null, page: 0 });
  });
});
