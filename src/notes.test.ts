import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./reader", () => ({ popupMenu: vi.fn() }));

import { NotesPanel } from "./notes";
import { AnnotationsService, NotesService, type NoteData } from "./mygo";
import { AutoSaver } from "./noteslogic";

type TestPanel = any

const note = (text: string, hash: string): NoteData => ({ text, hash, exists: !!text, conflicts: [] });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function panel(): TestPanel {
  const p = Object.create(NotesPanel.prototype) as TestPanel;
  p.paperId = null;
  p.loadSeq = 0;
  p.saveSeq = 0;
  p.loading = false;
  p.loadingPromise = null;
  p.externalConflict = null;
  p.conflicts = [];
  p.paperAnnotations = [];
  p.staleAnnotationIds = new Set();
  p.baseHash = "";
  p.diskText = "";
  p.editor = {
    value: "",
    readOnly: false,
    setSelectionRange() {},
    scrollTop: 0,
    scrollHeight: 0,
  } as unknown as HTMLTextAreaElement;
  p.renderBanners = vi.fn();
  p.renderVisibility = vi.fn();
  p.renderPreview = vi.fn();
  p.renderAnnotationsList = vi.fn();
  p.renderStatus = vi.fn();
  p.saver = new AutoSaver(() => p.persistCurrent(), 0);
  p.renderBanners = vi.fn();
  return p;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NotesPanel async note lifecycle", () => {
  it("invalidates an older tab switch before its flush completes", async () => {
    const p = panel();
    p.paperId = "A";
    p.editor.value = "A local edit";
    const save = deferred<{ note: NoteData; conflict: boolean }>();
    const loads = new Map<string, ReturnType<typeof deferred<NoteData>>>();
    vi.spyOn(NotesService, "save").mockReturnValue(save.promise);
    vi.spyOn(NotesService, "get").mockImplementation((id) => {
      const d = deferred<NoteData>();
      loads.set(id, d);
      return d.promise;
    });
    vi.spyOn(AnnotationsService, "list").mockResolvedValue([]);
    p.saver.markDirty();

    const switchToB = p.setPaper("B");
    const switchBackToA = p.setPaper("A");
    await Promise.resolve();
    loads.get("A")!.resolve(note("A from disk", "ha"));
    await switchBackToA;
    save.resolve({ note: note("A local edit", "ha2"), conflict: false });
    await switchToB;

    expect(p.currentPaperId).toBe("A");
    expect(p.editor.value).toBe("A from disk");
    expect(NotesService.save).toHaveBeenCalledWith("A", "A local edit", "");
  });

  it("drops a stale external snapshot after a newer save generation", async () => {
    const p = panel();
    p.paperId = "A";
    p.baseHash = "h2";
    p.editor.value = "new text";
    const oldRead = deferred<NoteData>();
    const save = deferred<{ note: NoteData; conflict: boolean }>();
    vi.spyOn(NotesService, "get").mockReturnValue(oldRead.promise);
    vi.spyOn(NotesService, "save").mockReturnValue(save.promise);
    (globalThis as { document?: unknown }).document = { activeElement: null };

    const checking = p.checkExternal();
    p.editor.value = "new text saved";
    p.saver.markDirty();
    const saving = p.saver.flush();
    save.resolve({ note: note("new text saved", "h2"), conflict: false });
    await saving;
    oldRead.resolve(note("old text", "h1"));
    await checking;

    expect(p.editor.value).toBe("new text saved");
    expect(p.baseHash).toBe("h2");
  });

  it("keeps a conflict copy when appending fails and deletes it after success", async () => {
    const p = panel();
    const element = () => ({ classList: { add() {}, toggle() {} }, appendChild() { return this; }, addEventListener() {}, setAttribute() {}, contains() { return false; }, style: { setProperty() {} }, dataset: {}, replaceChildren() {} });
    (globalThis as any).Node = function Node() {};
    (globalThis as any).HTMLElement = function HTMLElement() {};
    (globalThis as any).document = { body: element(), createElement: element, createTextNode: (text: string) => ({ textContent: text }) };
    p.paperId = "A";
    const conflict = { name: "notes.conflict", modifiedAt: "", text: "副本" };
    const deleteConflict = vi.spyOn(NotesService, "deleteConflict").mockResolvedValue(note("", "h"));
    p.appendMarkdown = vi.fn(async () => false);

    expect(await p.appendConflictCopy("A", conflict)).toBe(false);
    expect(deleteConflict).not.toHaveBeenCalled();

    p.appendMarkdown = vi.fn(async () => true);
    expect(await p.appendConflictCopy("A", conflict)).toBe(true);
    expect(deleteConflict).toHaveBeenCalledWith("A", "notes.conflict");
  });

  it("waits for loading before appending to the loaded note", async () => {
    const p = panel();
    (globalThis as { document?: unknown }).document = { body: { appendChild: (el: unknown) => el } };
    const load = deferred<NoteData>();
    vi.spyOn(NotesService, "get").mockReturnValue(load.promise);
    vi.spyOn(AnnotationsService, "list").mockResolvedValue([]);
    vi.spyOn(NotesService, "save").mockImplementation(async (_id, text) => ({ note: note(text, "saved"), conflict: false }));

    const opening = p.setPaper("A");
    const append = p.appendMarkdown("A", "摘录");
    expect(p.paperId).toBe("A");
    expect(p.editor.value).toBe("");
    load.resolve(note("已有笔记", "base"));
    await opening;
    expect(await append).toBe(true);
    expect(p.editor.value).toContain("已有笔记");
    expect(p.editor.value).toContain("摘录");
    expect(NotesService.save).toHaveBeenCalledWith("A", expect.stringContaining("摘录"), "base");
  });
});
