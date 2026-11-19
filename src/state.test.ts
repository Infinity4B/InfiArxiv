import { beforeEach, describe, expect, it } from "vitest";
import type { LibraryPaper, Task } from "./mygo";
import { afterEach } from "vitest";
import { busyPapers, comparePapers, markOpened, markRead, papers, parseSortKey, readingProgress, savedSortKey, setPapers, setSortKey, sortKey, sortPapers, taskShape, upsertPaper, withPaper } from "./state";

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

describe("sort keys", () => {
  afterEach(() => {
    sortKey.value = "recent";
    papers.value = [];
  });

  it("orders by added time, newest first, ties by ID", () => {
    const list = [
      paper("b", "2026-11-03T10:00:00Z"),
      paper("old", "2026-11-01T10:00:00Z", { openedAt: "2026-11-20T10:00:00Z" }),
      paper("a", "2026-11-03T10:00:00Z"),
      paper("new", "2026-11-05T10:00:00Z"),
    ];
    expect(ids(sortPapers(list, "added"))).toEqual(["new", "a", "b", "old"]);
    // Opening does not move a paper by when it was added.
    expect(ids(sortPapers(list, "recent"))).toEqual(["old", "new", "a", "b"]);
  });

  it("orders titles for Chinese and English alike, setting TeX and case aside", () => {
    const t = (id: string, title: string) => paper(id, "2026-11-01T10:00:00Z", { title });
    const list = [
      t("zh2", "注意力机制"),
      t("en-b", "bert: pre-training"),
      t("tex", "$\\alpha$-entmax"),
      t("en-A", "Attention Is All You Need"),
      t("n10", "Paper 10"),
      t("n2", "Paper 2"),
    ];
    const out = ids(sortPapers(list, "title"));
    // Digits go by value, and case does not matter.
    expect(out.indexOf("n2")).toBeLessThan(out.indexOf("n10"));
    expect(out.indexOf("en-A")).toBeLessThan(out.indexOf("en-b"));
    // The zh collation lists Chinese titles before Latin ones.
    expect(out[0]).toBe("zh2");
  });

  it("reads TeX markup in titles as the text it stands for", () => {
    const t = (id: string, title: string) => paper(id, "2026-11-01T10:00:00Z", { title });
    // Alike but for the markup: told apart by ID only.
    expect(ids(sortPapers([t("b", "H₂O sensors"), t("a", "H$_2$O sensors")], "title"))).toEqual(["a", "b"]);
    expect(ids(sortPapers([t("a", "H₂O sensors"), t("b", "H$_2$O sensors")], "title"))).toEqual(["a", "b"]);
  });

  it("orders equal titles by ID", () => {
    const t = (id: string) => paper(id, "2026-11-01T10:00:00Z", { title: "Same" });
    expect(ids(sortPapers([t("b"), t("a")], "title"))).toEqual(["a", "b"]);
    expect(ids(sortPapers([t("a"), t("b")], "title"))).toEqual(["a", "b"]);
  });

  it("orders by published date, newest first, undated papers last", () => {
    const p = (id: string, published?: string) => paper(id, "2026-11-01T10:00:00Z", { published });
    const list = [p("local"), p("old", "2019-05-01T00:00:00Z"), p("b", "2024-01-01T00:00:00Z"), p("bad", "n/a"), p("a", "2024-01-01T00:00:00Z"), p("new", "2025-06-01T00:00:00Z")];
    expect(ids(sortPapers(list, "published"))).toEqual(["new", "a", "b", "old", "bad", "local"]);
  });

  it("does not depend on the order the papers come in", () => {
    const list = [paper("a", "2026-11-01T10:00:00Z", { title: "X" }), paper("b", "2026-11-01T10:00:00Z", { title: "X" }), paper("c", "2026-11-01T10:00:00Z")];
    for (const key of ["recent", "added", "title", "published"] as const) {
      expect(ids(sortPapers(list, key))).toEqual(ids(sortPapers(list.slice().reverse(), key)));
    }
  });

  it("orders the list again when the key changes", () => {
    setPapers([paper("a", "2026-11-01T10:00:00Z", { title: "B" }), paper("b", "2026-11-02T10:00:00Z", { title: "A" })]);
    expect(ids(papers.value)).toEqual(["b", "a"]);
    setSortKey("title");
    expect(sortKey.value).toBe("title");
    expect(ids(papers.value)).toEqual(["b", "a"]);
    setSortKey("added");
    expect(ids(papers.value)).toEqual(["b", "a"]);
    papers.value = [paper("a", "2026-11-02T10:00:00Z", { title: "B" }), paper("b", "2026-11-01T10:00:00Z", { title: "A" })];
    setSortKey("title");
    expect(ids(papers.value)).toEqual(["b", "a"]);
  });

  it("moves a renamed paper under the title order and leaves it under the others", () => {
    const base = [paper("a", "2026-11-01T10:00:00Z", { title: "A" }), paper("b", "2026-11-02T10:00:00Z", { title: "B" })];
    sortKey.value = "title";
    const list = sortPapers(base);
    expect(ids(withPaper(list, { ...list[0]!, title: "Z" }))).toEqual(["b", "a"]);
    sortKey.value = "added";
    const added = sortPapers(base);
    expect(ids(withPaper(added, { ...added[1]!, title: "Z" }))).toEqual(ids(added));
  });

  it("does not move a paper opened under the other orders", () => {
    sortKey.value = "title";
    papers.value = sortPapers([paper("a", "2026-11-01T10:00:00Z", { title: "A" }), paper("b", "2026-11-02T10:00:00Z", { title: "B" })]);
    markOpened("b", new Date("2026-11-15T10:00:00Z"));
    expect(ids(papers.value)).toEqual(["a", "b"]);
  });

  it("keeps and reads the choice", () => {
    expect(parseSortKey("title")).toBe("title");
    expect(parseSortKey("nonsense")).toBe("recent");
    expect(parseSortKey(null)).toBe("recent");
    expect(savedSortKey({ getItem: () => "published" })).toBe("published");
    expect(savedSortKey(null)).toBe("recent");
    expect(savedSortKey({ getItem: () => { throw new Error("denied"); } })).toBe("recent");
  });
});

describe("reading progress", () => {
  const p = (more: Partial<LibraryPaper>) => paper("a", "2026-11-01T10:00:00Z", more);
  afterEach(() => {
    papers.value = [];
  });

  it("is known only with the page and the page count", () => {
    expect(readingProgress(p({}))).toBeNull();
    expect(readingProgress(p({ lastPage: 5 }))).toBeNull();
    expect(readingProgress(p({ pages: 30 }))).toBeNull();
    expect(readingProgress(p({ lastPage: 0, pages: 30 }))).toBeNull();
    expect(readingProgress(p({ lastPage: 15, pages: 30 }))).toBe(0.5);
    expect(readingProgress(p({ lastPage: 40, pages: 30 }))).toBe(1);
  });

  it("is noted for the paper in the list and draws the list again", () => {
    papers.value = [p({})];
    let sets = 0;
    const off = papers.on(() => sets++);
    markRead("a", 12, 30);
    markRead("a", 0, 0);
    off();
    expect(sets).toBe(2);
    expect(papers.value[0]).toMatchObject({ lastPage: 12, pages: 30 });
  });
});

const task = (id: string, more: Partial<Task> = {}): Task => ({
  id,
  paperId: `p-${id}`,
  title: id,
  source: "en",
  target: "zh-Hans",
  status: "running",
  message: "正在翻译 1 / 10 段",
  percent: 10,
  model: "A · m",
  createdAt: "2026-11-15T10:00:00Z",
  updatedAt: "2026-11-15T10:00:00Z",
  ...more,
});

describe("taskShape", () => {
  const list = [task("a"), task("b", { status: "completed", percent: 100 })];

  it("stays the same while only progress changes", () => {
    const later = [
      task("a", {
        message: "正在翻译 7 / 10 段",
        percent: 70,
        updatedAt: "2026-11-15T10:01:00Z",
        usage: { requests: 3, inputTokens: 100, outputTokens: 50 },
      }),
      list[1]!,
    ];
    expect(taskShape(later)).toBe(taskShape(list));
  });

  it("changes with a status, a new task or another order", () => {
    expect(taskShape([task("a", { status: "completed" }), list[1]!])).not.toBe(taskShape(list));
    expect(taskShape([task("c"), ...list])).not.toBe(taskShape(list));
    expect(taskShape([list[1]!, list[0]!])).not.toBe(taskShape(list));
  });
});

describe("busyPapers", () => {
  it("is the papers with an active task", () => {
    const list = [task("a"), task("b", { status: "queued" }), task("c", { status: "failed" }), task("d", { paperId: "p-a" })];
    expect(busyPapers(list)).toBe("p-a\np-b");
    expect(busyPapers([task("b", { status: "preparing" }), task("a", { percent: 90 })])).toBe(busyPapers(list));
  });
});
