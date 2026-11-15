import { beforeEach, describe, expect, it } from "vitest";
import type { LibraryPaper } from "./mygo";
import { comparePapers, markOpened, papers, sortPapers, upsertPaper, withPaper } from "./state";

const paper = (id: string, addedAt: string, more: Partial<LibraryPaper> = {}): LibraryPaper => ({
  id,
  title: id,
  authors: [],
  abstract: "",
  categories: [],
  file: "paper.pdf",
  starred: false,
  addedAt,
  translations: [],
  ...more,
});
const ids = (list: LibraryPaper[]) => list.map((p) => p.id);

describe("sortPapers, as library.List", () => {
  it("puts the most recently opened or added first", () => {
    const list = [
      paper("added", "2026-11-05T10:00:00Z"),
      paper("opened", "2026-11-01T10:00:00Z", { openedAt: "2026-11-09T10:00:00Z" }),
      paper("old", "2026-11-02T10:00:00Z", { openedAt: "2026-11-03T10:00:00Z" }),
    ];
    expect(ids(sortPapers(list))).toEqual(["opened", "added", "old"]);
  });

  it("orders papers as recent by ID", () => {
    const list = [paper("b", "2026-11-03T10:00:00Z"), paper("a", "2026-11-03T10:00:00Z")];
    expect(ids(sortPapers(list))).toEqual(["a", "b"]);
  });

  it("ignores everything but the times", () => {
    const list = [
      paper("plain", "2026-11-03T10:00:00Z"),
      paper("changed", "2026-11-02T10:00:00Z", { starred: true, modifiedAt: "2026-11-10T10:00:00Z", tags: ["x"] }),
    ];
    expect(ids(sortPapers(list))).toEqual(["plain", "changed"]);
  });

  it("reads the Go side's nanoseconds and time zones", () => {
    // Imported together, less than a millisecond apart.
    const first = paper("first", "2026-11-15T12:37:00.123456100+08:00");
    const second = paper("second", "2026-11-15T12:37:00.1234562+08:00");
    expect(ids(sortPapers([first, second]))).toEqual(["second", "first"]);
    // 12:00 in Shanghai is before 05:00 in London.
    const east = paper("east", "2026-11-15T12:00:00+08:00");
    const west = paper("west", "2026-11-15T05:00:00Z");
    expect(ids(sortPapers([east, west]))).toEqual(["west", "east"]);
    expect(comparePapers(west, west)).toBe(0);
  });
});

describe("withPaper", () => {
  const list = sortPapers([
    paper("a", "2026-11-05T10:00:00Z"),
    paper("b", "2026-11-04T10:00:00Z"),
    paper("c", "2026-11-03T10:00:00Z"),
  ]);

  it("keeps a starred, translated or tagged paper where it was", () => {
    const c = { ...list[2]!, starred: true, modifiedAt: "2026-11-15T10:00:00Z" };
    const out = withPaper(list, c);
    expect(ids(out)).toEqual(["a", "b", "c"]);
    expect(out[2]).toBe(c);
    expect(list[2]).not.toBe(c);
  });

  it("moves a paper opened since to where the library lists it", () => {
    expect(ids(withPaper(list, { ...list[2]!, openedAt: "2026-11-15T10:00:00Z" }))).toEqual(["c", "a", "b"]);
    // A sync can bring an opening in between.
    expect(ids(withPaper(list, { ...list[2]!, openedAt: "2026-11-04T12:00:00Z" }))).toEqual(["a", "c", "b"]);
  });

  it("puts a new paper where the library lists it", () => {
    expect(ids(withPaper(list, paper("new", "2026-11-15T10:00:00Z")))).toEqual(["new", "a", "b", "c"]);
    expect(ids(withPaper(list, paper("synced", "2026-11-04T12:00:00Z")))).toEqual(["a", "synced", "b", "c"]);
  });
});

describe("upsertPaper and markOpened", () => {
  beforeEach(() =>
    papers.set(
      sortPapers([
        paper("a", "2026-11-05T10:00:00Z"),
        paper("b", "2026-11-04T10:00:00Z"),
        paper("c", "2026-11-03T10:00:00Z"),
      ]),
    ),
  );

  it("leaves the order after starring the last paper", () => {
    upsertPaper({ ...papers.value[2]!, starred: true });
    expect(ids(papers.value)).toEqual(["a", "b", "c"]);
    expect(papers.value[2]!.starred).toBe(true);
  });

  it("moves an opened paper to the top, as after a restart", () => {
    const c = papers.value[2]!;
    markOpened("c", new Date("2026-11-15T10:00:00Z"));
    expect(ids(papers.value)).toEqual(["c", "a", "b"]);
    // The reader holds the same paper.
    expect(papers.value[0]).toBe(c);
    expect(c.openedAt).toBe("2026-11-15T10:00:00.000Z");
    // What the Go side lists then.
    expect(ids(sortPapers(papers.value.map((p) => ({ ...p }))))).toEqual(["c", "a", "b"]);
  });

  it("does not redraw the list when the paper is at the top already", () => {
    let sets = 0;
    const off = papers.on(() => sets++);
    markOpened("a", new Date("2026-11-15T10:00:00Z"));
    off();
    expect(sets).toBe(0);
    expect(papers.value[0]!.openedAt).toBe("2026-11-15T10:00:00.000Z");
  });
});
