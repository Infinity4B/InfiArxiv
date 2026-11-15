import { beforeEach, describe, expect, it, vi } from "vitest";

// PdfView without a web view: pdf.js, its viewer and the page's DOM are
// stand-ins, enough to see which document reaches the viewer.

/** A promise settled from outside. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

interface FakeTask {
  name: string;
  promise: Promise<{ name: string; numPages: number }>;
  open: () => void;
  destroy: ReturnType<typeof vi.fn>;
}

const tasks: FakeTask[] = [];
const viewerDocs: unknown[] = [];
const linkDocs: unknown[] = [];

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  AnnotationMode: { ENABLE: 2 },
  // Each task opens its document when the test says so; destroying it
  // first fails it, as pdf.js does.
  getDocument: ({ data }: { data: Uint8Array }) => {
    const name = new TextDecoder().decode(data);
    const d = deferred<{ name: string; numPages: number }>();
    const task: FakeTask = {
      name,
      promise: d.promise,
      open: () => d.resolve({ name, numPages: 3 }),
      destroy: vi.fn(async () => d.reject(new Error("Worker was destroyed"))),
    };
    task.promise.catch(() => {});
    tasks.push(task);
    return task;
  },
}));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "" }));
vi.mock("pdfjs-dist/web/pdf_viewer.css", () => ({}));
vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => {
  class EventBus {
    private handlers = new Map<string, ((e: unknown) => void)[]>();
    on(name: string, fn: (e: unknown) => void) {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
    }
    dispatch(name: string, e: unknown) {
      for (const fn of this.handlers.get(name) ?? []) fn(e);
    }
  }
  class PDFLinkService {
    setViewer() {}
    setDocument(doc: unknown) {
      linkDocs.push(doc);
    }
  }
  class PDFViewer {
    currentScaleValue = "auto";
    currentPageNumber = 1;
    pagesCount = 0;
    setDocument(doc: unknown) {
      viewerDocs.push(doc);
    }
  }
  return { EventBus, PDFLinkService, PDFViewer };
});
vi.mock("./mygo", () => ({ LibraryService: { openExternal: async () => {} } }));
vi.mock("./pagetext", () => ({ pageLinks: async () => [] }));
vi.mock("./ui", () => ({
  h: () => ({ addEventListener() {}, clientWidth: 0 }),
}));

vi.stubGlobal("ResizeObserver", class { observe() {} });
vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0));
vi.stubGlobal("document", { baseURI: "app://localhost/" });

/** Each URL's fetch waits until the test lets it through; its body is its
 * name, which the fake getDocument reads back. */
const fetches = new Map<string, { resolve: () => void }>();
vi.stubGlobal("fetch", (url: string) => {
  const d = deferred<void>();
  fetches.set(url, { resolve: () => d.resolve() });
  return d.promise.then(() => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(url).buffer }));
});

const { PdfView } = await import("./pdfview");

/** Lets pending promise callbacks run. */
const flush = () => new Promise((r) => setTimeout(r, 0));
const nameOf = (doc: unknown) => (doc as { name: string } | null)?.name;
const task = (name: string) => tasks.find((t) => t.name === name)!;

beforeEach(() => {
  tasks.length = 0;
  viewerDocs.length = 0;
  linkDocs.length = 0;
  fetches.clear();
});

describe("PdfView.load", () => {
  it("drops a load whose fetch ends after a later load's", async () => {
    const view = new PdfView();
    const a = view.load("a");
    await flush();
    const b = view.load("b");
    await flush();
    fetches.get("b")!.resolve();
    await flush();
    task("b").open();
    expect(nameOf(await b)).toBe("b");
    fetches.get("a")!.resolve();
    expect(await a).toBeNull();
    await flush();
    // A never made a task, nor reached the viewer.
    expect(tasks.map((t) => t.name)).toEqual(["b"]);
    expect(viewerDocs.filter(Boolean).map((d) => (d as { name: string }).name)).toEqual(["b"]);
    expect(view.document && (view.document as unknown as { name: string }).name).toBe("b");
  });

  it("destroys the task of a load another came after, and never shows its document", async () => {
    const view = new PdfView();
    const a = view.load("a");
    await flush();
    fetches.get("a")!.resolve();
    await flush();
    expect(task("a")).toBeDefined();
    const b = view.load("b");
    await flush();
    expect(task("a").destroy).toHaveBeenCalled();
    // pdf.js may still hand over A's document, if it was on its way.
    task("a").open();
    expect(await a).toBeNull();
    fetches.get("b")!.resolve();
    await flush();
    task("b").open();
    expect(nameOf(await b)).toBe("b");
    expect(viewerDocs.filter(Boolean).map((d) => (d as { name: string }).name)).toEqual(["b"]);
    expect(linkDocs.filter(Boolean).map((d) => (d as { name: string }).name)).toEqual(["b"]);
  });

  it("drops a load that a close came after", async () => {
    const view = new PdfView();
    const a = view.load("a");
    await flush();
    fetches.get("a")!.resolve();
    await flush();
    await view.close();
    expect(task("a").destroy).toHaveBeenCalled();
    expect(await a).toBeNull();
    expect(viewerDocs.filter(Boolean)).toEqual([]);
    expect(view.document).toBeNull();
  });

  it("still reports a failure of the latest load", async () => {
    const view = new PdfView();
    const saved = globalThis.fetch;
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 404 }));
    await expect(view.load("missing")).rejects.toThrow("HTTP 404");
    vi.stubGlobal("fetch", saved);
  });
});
