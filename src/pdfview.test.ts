import { FloatBoundsStore } from "./floatbounds";
import { NavHistory } from "./navigation";
import type { TranslationDoc } from "./overlay";
import type { ViewState } from "./pdfview";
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
/** The viewers made, newest last, and the elements `h` made. */
const viewers: FakeViewer[] = [];
const elements: FakeEl[] = [];

/** The width of a page at scale 1, in the fake viewer. */
const PAGE_W = 600;

interface FakeEl {
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  scrollLeft: number;
  scrollTop: number;
  isConnected: boolean;
  listeners: Map<string, ((e: unknown) => void)[]>;
  pages: FakePageDiv[];
  queryCount: number;
  addEventListener(name: string, fn: (e: unknown) => void): void;
  dispatch(name: string, e: unknown): void;
}

interface FakePageDiv {
  dataset: { pageNumber: string };
  offsetTop: number;
  offsetHeight: number;
  offsetLeft: number;
  offsetWidth: number;
  isConnected: boolean;
}

/** What the fake viewer was asked: fit the width exactly ("fit"), or take
 * a scale stretched until a redraw ("stretch <scale> <drawingDelay>"). */
interface FakeViewer {
  log: string[];
  bus: { dispatch(name: string, e: unknown): void };
  currentScaleValue: string;
  currentScale: number;
  currentPageNumber: number;
  pagesCount: number;
  pageDivs: FakePageDiv[];
  pageViews: Record<number, Record<string, unknown>>;
  imagesRightClickMinSize?: number;
  maxCanvasPixels?: number;
  enableDetailCanvas?: boolean;
  updateCalls: number;
  renderViewCalls: number;
  renderingQueue: { renderView: (view: { renderingState?: number }) => boolean };
  imageCoords?: Map<number, ArrayLike<number> | null>;
}
const viewerDocs: unknown[] = [];
/** The find controllers made, newest last: what each was asked, as
 * "<type> <query>[ back]", or "close", and its bus. */
interface FakeFinder {
  log: string[];
  bus: { dispatch(name: string, e: unknown): void };
}
const finders: FakeFinder[] = [];
const linkDocs: unknown[] = [];
interface FakeHistory {
  pushCurrentPosition(): void;
  push(): void;
  pushPage(): void;
  back(): void;
  forward(): void;
}
interface FakeLinkService {
  history: FakeHistory | null;
  log: string[];
  goToPage(n: number): void;
  goToDestination(dest: string | unknown[]): Promise<void>;
}
const linkServices: FakeLinkService[] = [];
/** Next fake document's outline/destinations/pages, reset in beforeEach. */
let nextOutline: unknown = null;
let nextDests: Record<string, unknown[]> = {};
let nextPageIndex: Record<number, number> = {};

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  AnnotationMode: { ENABLE: 2 },
  // Each task opens its document when the test says so; destroying it
  // first fails it, as pdf.js does.
  getDocument: ({ data }: { data: Uint8Array }) => {
    const name = new TextDecoder().decode(data);
    const d = deferred<{ name: string; numPages: number }>();
    const outline = nextOutline;
    const dests = { ...nextDests };
    const pageIndex = { ...nextPageIndex };
    const doc = {
      name,
      numPages: 3,
      getOutline: vi.fn(async () => outline),
      getDestination: vi.fn(async (id: string) => dests[id] ?? null),
      cachedPageNumber: vi.fn(() => null),
      getPageIndex: vi.fn(async (ref: { num: number }) => {
        if (!(ref.num in pageIndex)) throw new Error("bad ref");
        return pageIndex[ref.num]!;
      }),
      getPage: vi.fn(async () => ({
        getViewport: () => ({
          width: 600,
          height: 800,
          convertToViewportPoint: (x: number, y: number) => [x, 800 - y],
        }),
      })),
    };
    const task: FakeTask = {
      name,
      promise: d.promise,
      open: () => d.resolve(doc),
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
    history: FakeHistory | null = null;
    log: string[] = [];
    constructor() {
      linkServices.push(this);
    }
    setViewer() {}
    setHistory(h: FakeHistory) {
      this.history = h;
    }
    setDocument(doc: unknown) {
      linkDocs.push(doc);
    }
    goToPage(n: number) {
      this.history?.pushCurrentPosition();
      this.log.push(`page ${n}`);
    }
    async goToDestination(dest: string | unknown[]) {
      this.history?.pushCurrentPosition();
      this.log.push(`dest ${typeof dest === "string" ? dest : JSON.stringify(dest)}`);
    }
  }
  class PDFViewer {
    log: string[] = [];
    bus: EventBus;
    currentPageNumber = 1;
    pagesCount = 0;
    pageDivs: FakePageDiv[] = [];
    pageViews: Record<number, Record<string, unknown>> = {};
    private value = "auto";
    private scale = 1;
    private container: FakeEl;
    imagesRightClickMinSize?: number;
    maxCanvasPixels?: number;
    enableDetailCanvas?: boolean;
    updateCalls = 0;
    renderViewCalls = 0;
    renderingQueue = {
      renderView: () => {
        this.renderViewCalls++;
        return true;
      },
    };
    imageCoords = new Map<number, ArrayLike<number> | null>();
    constructor(opts: { container: FakeEl; eventBus: EventBus; imagesRightClickMinSize?: number; maxCanvasPixels?: number; enableDetailCanvas?: boolean }) {
      this.container = opts.container;
      this.bus = opts.eventBus;
      this.imagesRightClickMinSize = opts.imagesRightClickMinSize;
      this.maxCanvasPixels = opts.maxCanvasPixels;
      this.enableDetailCanvas = opts.enableDetailCanvas;
      viewers.push(this as unknown as FakeViewer);
    }
    update() {
      this.updateCalls++;
    }
    setDocument(doc: unknown) {
      viewerDocs.push(doc);
    }
    get currentScaleValue() {
      return this.value;
    }
    set currentScaleValue(v: string) {
      this.value = v;
      if (v === "page-width") {
        this.scale = this.container.clientWidth / PAGE_W;
        this.log.push("fit");
      }
    }
    get currentScale() {
      return this.scale;
    }
    set currentScale(s: number) {
      this.scale = s;
      this.value = String(s);
    }
    updateScale({ scaleFactor, drawingDelay }: { scaleFactor: number; drawingDelay: number }) {
      this.scale = Math.round(this.scale * scaleFactor * 100) / 100;
      this.value = String(this.scale);
      this.log.push(`stretch ${this.scale} ${drawingDelay}`);
    }
    getPageView(i: number) {
      if (this.pageViews[i]) return this.pageViews[i];
      return {
        id: i + 1,
        div: this.pageDivs[i],
        width: PAGE_W * this.scale,
        scale: this.scale,
        imageCoordinates: this.imageCoords.get(i) ?? null,
      };
    }
  }
  class PDFFindController {
    log: string[] = [];
    bus: EventBus;
    constructor({ eventBus }: { eventBus: EventBus }) {
      this.bus = eventBus;
      finders.push(this);
      eventBus.on("find", (e) => {
        const f = e as { type: string; query: string; findPrevious: boolean; highlightAll: boolean };
        this.log.push(`${f.type || "new"} ${f.query}${f.findPrevious ? " back" : ""}`);
      });
      eventBus.on("findbarclose", () => this.log.push("close"));
    }
  }
  const FindState = { FOUND: 0, NOT_FOUND: 1, WRAPPED: 2, PENDING: 3 };
  return { EventBus, FindState, PDFFindController, PDFLinkService, PDFViewer };
});
vi.mock("./mygo", () => ({ LibraryService: { openExternal: async () => {} } }));
vi.mock("./pagetext", () => ({ visualBoundsOf: () => [], pageLinks: async () => [], pageLinksResult: async () => ({ links: [], dropped: [] }) }));
vi.mock("./ui", () => ({
  h: () => {
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const el: FakeEl & {
      clientLeft: number;
      clientTop: number;
      getBoundingClientRect(): { left: number; top: number };
      querySelectorAll(): FakePageDiv[];
      querySelector(sel: string): FakePageDiv | null;
    } = {
      listeners,
      pages: [],
      queryCount: 0,
      addEventListener(name: string, fn: (e: unknown) => void) {
        listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      },
      dispatch(name: string, e: unknown) {
        for (const fn of listeners.get(name) ?? []) fn(e);
      },
      clientWidth: 0,
      clientHeight: 0,
      scrollWidth: 0,
      scrollHeight: 0,
      clientLeft: 0,
      clientTop: 0,
      scrollLeft: 0,
      scrollTop: 0,
      isConnected: true,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      querySelectorAll() {
        el.queryCount++;
        return el.pages;
      },
      querySelector(sel: string) {
        el.queryCount++;
        const m = sel.match(/data-page-number="(\d+)"/);
        return m ? el.pages.find((p) => p.dataset.pageNumber === m[1]) ?? null : null;
      },
    };
    elements.push(el);
    return el;
  },
}));

/** The callbacks of the observers each view made, newest last. */
const resizeObservers: (() => void)[] = [];
const mutationObservers: (() => void)[] = [];
vi.stubGlobal("ResizeObserver", class {
  constructor(cb: () => void) {
    resizeObservers.push(cb);
  }
  observe() {}
});
vi.stubGlobal("MutationObserver", class {
  constructor(cb: () => void) {
    mutationObservers.push(cb);
  }
  observe() {}
});
vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0));
const bodyClasses = new Set<string>();
vi.stubGlobal("document", {
  baseURI: "app://localhost/",
  body: { classList: { contains: (c: string) => bodyClasses.has(c) } },
});

/** Each URL's fetch waits until the test lets it through; its body is its
 * name, which the fake getDocument reads back. */
const fetches = new Map<string, { resolve: () => void }>();
vi.stubGlobal("fetch", (url: string) => {
  const d = deferred<void>();
  fetches.set(url, { resolve: () => d.resolve() });
  return d.promise.then(() => new Response(new TextEncoder().encode(url), { status: 200 }));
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
  linkServices.length = 0;
  nextOutline = null;
  nextDests = {};
  nextPageIndex = {};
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

  it("tells how far it has read a PDF, then that it is laying it out", async () => {
    const view = new PdfView();
    const saved = globalThis.fetch;
    const body = new TextEncoder().encode("streamed");
    // The body comes in two chunks, its size told.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(body.slice(0, 3));
        c.enqueue(body.slice(3));
        c.close();
      },
    });
    vi.stubGlobal("fetch", async () => new Response(stream, { status: 200, headers: { "Content-Length": String(body.length) } }));
    const seen: string[] = [];
    const loading = view.load("streamed", 1, (p) => seen.push(`${p.loaded}/${p.total}${p.parsing ? " parsing" : ""}`));
    await flush();
    vi.stubGlobal("fetch", saved);
    // The chunks reach pdf.js whole, in order.
    task("streamed").open();
    expect(nameOf(await loading)).toBe("streamed");
    expect(seen).toEqual(["0/8", "3/8", "8/8", "8/8 parsing"]);
  });

  it("still reports a failure of the latest load", async () => {
    const view = new PdfView();
    const saved = globalThis.fetch;
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 404 }));
    await expect(view.load("missing")).rejects.toThrow("HTTP 404");
    vi.stubGlobal("fetch", saved);
  });
});

describe("PdfView.share", () => {
  /** A view that has opened a document of its own. */
  async function owner(name: string) {
    const view = new PdfView();
    const loading = view.load(name);
    await flush();
    fetches.get(name)!.resolve();
    await flush();
    task(name).open();
    return { view, doc: (await loading)! };
  }

  it("shows another view's document without reading or parsing it again", async () => {
    const { doc } = await owner("shared");
    const other = new PdfView();
    expect(await other.share(doc)).toBe(doc);
    expect(other.document).toBe(doc);
    expect(tasks.map((t) => t.name)).toEqual(["shared"]);
    expect(fetches.size).toBe(1);
  });

  it("lets go of a shared document without destroying it", async () => {
    const { view, doc } = await owner("kept");
    const other = new PdfView();
    await other.share(doc);
    await other.close();
    expect(other.document).toBeNull();
    expect(task("kept").destroy).not.toHaveBeenCalled();
    expect(view.document).toBe(doc);
    // Its owner still destroys it as it closes.
    await view.close();
    expect(task("kept").destroy).toHaveBeenCalled();
  });

  it("drops a share that a close came after", async () => {
    const { doc } = await owner("late");
    const other = new PdfView();
    const sharing = other.share(doc);
    await other.close();
    expect(await sharing).toBeNull();
    expect(other.document).toBeNull();
  });

  it("does not show a document its owner has destroyed", async () => {
    const { doc } = await owner("gone");
    (doc as unknown as { loadingTask: { destroyed: boolean } }).loadingTask = { destroyed: true };
    const other = new PdfView();
    expect(await other.share(doc)).toBeNull();
    expect(other.document).toBeNull();
  });
});

describe("PdfView fitting the width as it resizes", () => {
  /** A view showing a document, fitted to a width of 600. */
  async function open() {
    const view = new PdfView();
    const el = elements[elements.length - 1]!;
    const viewer = viewers[viewers.length - 1]!;
    const resized = resizeObservers[resizeObservers.length - 1]!;
    const bodyChanged = mutationObservers[mutationObservers.length - 1]!;
    const loading = view.load("doc");
    await flush();
    fetches.get("doc")!.resolve();
    await flush();
    task("doc").open();
    await loading;
    el.clientWidth = 600;
    viewer.currentScaleValue = "page-width";
    viewer.log.length = 0;
    vi.useFakeTimers();
    /** Resizes the view to a width, as the observer sees it next frame. */
    const resize = (w: number) => {
      el.clientWidth = w;
      resized();
      vi.advanceTimersByTime(16);
    };
    return { view, viewer, resize, bodyChanged };
  }

  beforeEach(() => {
    bodyClasses.clear();
    return () => vi.useRealTimers();
  });

  it("waits for a panel drag to end, then fits once", async () => {
    const { view, viewer, resize, bodyChanged } = await open();
    bodyClasses.add("resizing");
    for (const w of [580, 540, 500, 480]) resize(w);
    vi.advanceTimersByTime(1000);
    expect(viewer.log).toEqual([]);
    expect(view.fitsWidth).toBe(true);
    bodyClasses.delete("resizing");
    bodyChanged();
    expect(viewer.log).toEqual(["fit"]);
    expect(viewer.currentScale).toBe(480 / PAGE_W);
    vi.advanceTimersByTime(1000);
    expect(viewer.log).toEqual(["fit"]);
  });

  it("fits at once a resize on its own, such as the sidebar's", async () => {
    const { viewer, resize } = await open();
    resize(840);
    vi.advanceTimersByTime(1000);
    expect(viewer.log).toEqual(["fit"]);
    expect(viewer.currentScale).toBe(840 / PAGE_W);
  });

  it("stretches the pages through a run of resizes, and fits exactly as it settles", async () => {
    const { view, viewer, resize } = await open();
    resize(660);
    resize(690);
    resize(720);
    expect(viewer.log).toEqual(["fit", "stretch 1.15 600", "stretch 1.2 600"]);
    // Still fitting the width, for a view that follows this one.
    expect(view.fitsWidth).toBe(true);
    vi.advanceTimersByTime(150);
    expect(viewer.log).toEqual(["fit", "stretch 1.15 600", "stretch 1.2 600", "fit"]);
    expect(viewer.currentScaleValue).toBe("page-width");
  });

  it("drops the fit a run would settle when the user zooms", async () => {
    const { view, viewer, resize } = await open();
    resize(660);
    resize(690);
    view.zoom(1.15);
    vi.advanceTimersByTime(1000);
    expect(viewer.log).toEqual(["fit", "stretch 1.15 600", "stretch 1.32 250"]);
    expect(view.fitsWidth).toBe(false);
  });

  it("leaves a zoomed view's scale alone", async () => {
    const { view, viewer, resize } = await open();
    view.scale = 2;
    resize(700);
    resize(800);
    vi.advanceTimersByTime(1000);
    expect(viewer.log).toEqual([]);
    expect(viewer.currentScale).toBe(2);
  });
});

describe("PdfView.find", () => {
  /** A view with a document open, and its find controller. */
  async function opened() {
    const view = new PdfView();
    const finder = finders[finders.length - 1]!;
    const load = view.load("doc");
    await flush();
    fetches.get("doc")!.resolve();
    await flush();
    task("doc").open();
    await load;
    return { view, finder };
  }

  it("searches a new query afresh, and the same again for the next match", async () => {
    const { view, finder } = await opened();
    view.find("attention");
    view.find("attention");
    view.find("attention", true);
    view.find("transformer", true);
    expect(finder.log).toEqual(["new attention", "again attention", "again attention back", "new transformer back"]);
  });

  it("ends the search, and starts the next one afresh", async () => {
    const { view, finder } = await opened();
    view.find("attention");
    view.endFind();
    view.endFind();
    view.find("attention");
    expect(finder.log).toEqual(["new attention", "close", "new attention"]);
  });

  it("tells how far the search got, until it ends", async () => {
    const { view, finder } = await opened();
    const told: unknown[] = [];
    view.onFind = (p) => told.push(p);
    view.find("x");
    finder.bus.dispatch("updatefindcontrolstate", { state: 3, matchesCount: { current: 0, total: 0 } });
    finder.bus.dispatch("updatefindmatchescount", { matchesCount: { current: 0, total: 4 } });
    finder.bus.dispatch("updatefindcontrolstate", { state: 0, matchesCount: { current: 1, total: 9 } });
    view.endFind();
    finder.bus.dispatch("updatefindcontrolstate", { state: 0, matchesCount: { current: 0, total: 0 } });
    expect(told).toEqual([
      { current: 0, total: 0, pending: true },
      { current: 0, total: 4, pending: true },
      { current: 1, total: 9, pending: false },
    ]);
  });
});

describe("PdfView navigation and outline", () => {
  async function opened() {
    const view = new PdfView();
    const ls = linkServices[linkServices.length - 1]!;
    const load = view.load("nav");
    await flush();
    fetches.get("nav")!.resolve();
    await flush();
    task("nav").open();
    await load;
    return { view, ls };
  }

  it("tells onJump before page, destination and translation link jumps, and forwards GoBack/GoForward", async () => {
    const { view, ls } = await opened();
    const jumped: unknown[] = [];
    const hist: string[] = [];
    view.onJump = (from) => jumped.push(from);
    view.onHistory = (dir) => hist.push(dir);

    view.goToPage(2);
    await view.goToDest("section.3");
    view.links.follow({ rect: { x: 0, y: 0, w: 10, h: 10 }, dest: "cite.1", text: "[1]", label: "1", pre: "", post: "" });

    expect(ls.log).toEqual(["page 2", "dest section.3", "dest cite.1"]);
    expect(jumped).toHaveLength(3);

    ls.history?.back();
    ls.history?.forward();
    expect(hist).toEqual(["back", "forward"]);
  });

  it("reads, resolves and caches the document outline, and clears it on close", async () => {
    nextOutline = [
      { title: "1 Intro", dest: "sec.1", items: [{ title: "1.1 Goal", dest: [1, { name: "XYZ" }, 0, 600, null] }] },
      { title: "References", dest: [{ num: 7, gen: 0 }, { name: "FitH" }, 400] },
    ];
    nextDests = { "sec.1": [0, { name: "XYZ" }, 72, 720, null] };
    nextPageIndex = { 7: 2 };

    const { view } = await opened();
    const doc = view.document as unknown as { getOutline: ReturnType<typeof vi.fn> };
    const entries = await view.outline();
    expect(entries.map((e) => [e.title, e.depth, e.at])).toEqual([
      ["1 Intro", 0, { page: 1, y: 0.1 }],
      ["1.1 Goal", 1, { page: 2, y: 0.25 }],
      ["References", 0, { page: 3, y: 0.5 }],
    ]);
    // Cached for the same document.
    expect(await view.outline()).toBe(entries);
    expect(doc.getOutline).toHaveBeenCalledTimes(1);

    await view.close();
    expect(await view.outline()).toEqual([]);
  });

  it("resolves named and explicit destinations to page coordinates for link preview", async () => {
    nextDests = {
      "cite.vaswani": [{ num: 9, gen: 0 }, { name: "XYZ" }, 54, 620, null],
      "sec.fitH": [1, { name: "FitH" }, 700],
    };
    nextPageIndex = { 9: 2 };

    const { view } = await opened();
    expect(await view.resolveDest("cite.vaswani")).toEqual({ page: 3, x: 54, y: 180, pageW: 600, pageH: 800 });
    expect(await view.resolveDest("sec.fitH")).toEqual({ page: 2, x: null, y: 100, pageW: 600, pageH: 800 });
    expect(await view.resolveDest("missing")).toBeNull();
  });
});

describe("PdfView.imageCoords", () => {
  it("asks pdf.js to record image coordinates and returns them by 1-based page", () => {
    const view = new PdfView();
    const viewer = viewers[viewers.length - 1]!;
    expect(viewer.imagesRightClickMinSize).toBe(Number.MAX_SAFE_INTEGER);
    expect(view.imageCoords(1)).toBeNull();
    const coords = new Float32Array([0.1, 0.2, 0.1, 0.5, 0.6, 0.2]);
    viewer.imageCoords!.set(0, coords);
    expect(view.imageCoords(1)).toBe(coords);
    expect(view.imageCoords(2)).toBeNull();
  });
});

describe("PdfView wheel scroll, cached layout, and sync setViewState (#164)", () => {
  async function openedReady(bounds?: FloatBoundsStore) {
    const view = new PdfView(bounds);
    // h() creates viewerEl first, then container el.
    const viewerEl = elements[elements.length - 2]!;
    const el = elements[elements.length - 1]!;
    const viewer = viewers[viewers.length - 1]!;
    const resized = resizeObservers[resizeObservers.length - 1]!;
    el.clientWidth = 600;
    el.clientHeight = 900;
    el.scrollWidth = 600;
    el.scrollHeight = 2500;
    const pages: FakePageDiv[] = [0, 1, 2].map((i) => ({
      dataset: { pageNumber: String(i + 1) },
      offsetTop: 12 + i * 814,
      offsetHeight: 800,
      offsetLeft: 0,
      offsetWidth: 600,
      isConnected: true,
    }));
    viewerEl.pages = pages;
    viewer.pagesCount = pages.length;
    viewer.pageDivs = pages;
    const load = view.load("syncdoc");
    await flush();
    fetches.get("syncdoc")!.resolve();
    await flush();
    task("syncdoc").open();
    await load;
    viewer.bus.dispatch("pagesinit", {});
    return { view, el, viewerEl, viewer, resized, pages };
  }

  async function floatView() {
    const cap = { x: 50, w: 500, y: 280, h: 20, text: "Figure 2: Diagram", kind: "caption" };
    const store = new FloatBoundsStore(() => ({ byPage: new Map([[2, [cap]]]) }) as TranslationDoc);
    const dest = [1, { name: "XYZ" }, 50, 700, null];
    nextDests["figure.2"] = dest;
    const ready = await openedReady(store);
    const doc = ready.view.document!;
    const getOperatorList = vi.fn(async () => ({ fnArray: [], argsArray: [] }));
    const pdf = await doc.getPage(2);
    Object.assign(pdf, { getOperatorList });
    vi.spyOn(doc, "getPage").mockResolvedValue(pdf);
    const link = { dest, id: "a", label: "2", text: "2", pre: "Figure ", post: "", rect: cap };
    return { ...ready, store, doc, getOperatorList, link, ls: linkServices.at(-1)! };
  }

  it("centres original annotations and translated links on the preview's cached region and restores history", async () => {
    const { view, el, store, doc, link, ls, getOperatorList } = await floatView();
    const target = await store.resolveTarget(doc, view, link.dest);
    await store.resolveFloatBox(doc, link, target!);
    const history = new NavHistory<ViewState>();
    view.onJump = from => history.push(from);
    el.scrollTop = 112;
    const anchor = { classList: { contains: () => false }, dataset: { annotationId: "a" },
      closest: () => ({ dataset: { pageNumber: "1" } }) };
    view.links.of = async () => [link];
    view.links.dropped = async () => [];
    vi.stubGlobal("window", { getSelection: () => ({ isCollapsed: true }) });
    el.dispatch("click", { target: { closest: (s: string) => s.includes("annotationLayer") ? anchor : null } });
    await ls.goToDestination(link.dest);
    expect(el.scrollTop).toBe(576);
    await view.setViewState(history.back(view.viewState)!, false);
    expect(el.scrollTop).toBeCloseTo(112);
    await view.setViewState(history.forward(view.viewState)!, false);
    expect(el.scrollTop).toBeCloseTo(576);
    el.scrollTop = 18;
    view.links.follow(link);
    await flush();
    expect(el.scrollTop).toBe(576);
    expect(getOperatorList).toHaveBeenCalledTimes(1);
    expect(ls.log).toEqual([]);
  });

  it("binds a heterogeneous page before measuring the destination", async () => {
    const { view, el, viewer, pages } = await floatView();
    const div = pages[1]!;
    viewer.pageViews[1] = { id: 2, div, setPdfPage: () => { div.offsetHeight = 1200; } };
    await view.goToDest("figure.2");
    expect(el.scrollTop).toBe(676);
  });

  it("forwards excluded links synchronously without page analysis", async () => {
    const { view, ls, getOperatorList, doc } = await floatView();
    for (const dest of ["section.3", "cite.1", "equation.1", "algorithm.1", "lstlisting.1", "Hfootnote.2"]) {
      void view.goToDest(dest);
      expect(ls.log.at(-1)).toBe("dest " + dest);
    }
    expect(doc.getDestination).not.toHaveBeenCalled();
    expect(getOperatorList).not.toHaveBeenCalled();
  });

  it.each(["page", "dest", "input", "zoom", "state", "close"])("drops a pending solve on %s", async action => {
    const { view, el, ls, getOperatorList } = await floatView();
    const pending = deferred<{ fnArray: never[]; argsArray: never[] }>();
    getOperatorList.mockReturnValue(pending.promise);
    const jump = view.goToDest("figure.2");
    await flush();
    expect(getOperatorList).toHaveBeenCalledOnce();
    if (action === "page") view.goToPage(2);
    if (action === "dest") await view.goToDest("cite.1");
    if (action === "input") el.dispatch("pointerdown", {});
    if (action === "zoom") view.scale = 2;
    if (action === "state") await view.setViewState(view.viewState);
    if (action === "close") await view.close();
    el.scrollTop = 40;
    pending.resolve({ fnArray: [], argsArray: [] });
    await jump;
    expect(el.scrollTop).toBe(40);
    expect(ls.log).not.toContain("dest figure.2");
  });

  it.each(["error", "timeout", "missing"])("falls back exactly once on %s", async action => {
    const { view, ls, el, getOperatorList } = await floatView();
    vi.useFakeTimers();
    try {
      if (action === "error") getOperatorList.mockRejectedValue(new Error("bad PDF"));
      if (action === "timeout") getOperatorList.mockReturnValue(new Promise(() => {}));
      const dest = action === "missing" ? "table.9" : "figure.2";
      const jump = view.goToDest(dest);
      await vi.advanceTimersByTimeAsync(501);
      await jump;
      expect(ls.log).toEqual(["dest " + dest]);
      expect(el.scrollTop).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delegates plain wheel to onWheelScroll with pixel deltas and preserves ⌘/ctrl pinch zoom", async () => {
    const { view, el } = await openedReady();
    const calls: { dx: number; dy: number }[] = [];
    view.onWheelScroll = (dx, dy) => {
      calls.push({ dx, dy });
      return true;
    };

    let prevented = false;
    el.dispatch("wheel", {
      deltaX: 2,
      deltaY: 3,
      deltaMode: 1, // lines -> *20px
      ctrlKey: false,
      metaKey: false,
      clientX: 100,
      clientY: 100,
      defaultPrevented: false,
      preventDefault: () => (prevented = true),
    });
    expect(calls).toEqual([{ dx: 40, dy: 60 }]);
    expect(prevented).toBe(true);

    // ⌘-wheel zooms via PinchInput and never invokes onWheelScroll.
    calls.length = 0;
    prevented = false;
    el.dispatch("wheel", {
      deltaX: 0,
      deltaY: -10,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: true,
      clientX: 100,
      clientY: 100,
      defaultPrevented: false,
      preventDefault: () => (prevented = true),
    });
    expect(calls).toEqual([]);
    expect(prevented).toBe(true);
  });

  it("caches page offsets across viewState reads and invalidates on scale or resize", async () => {
    const { view, el, viewerEl, viewer, resized, pages } = await openedReady();
    viewerEl.queryCount = 0;

    el.scrollTop = 900;
    expect(view.viewState.page).toBe(2);
    el.scrollTop = 1700;
    expect(view.viewState.page).toBe(3);
    // Uses viewer.getPageView + cache: zero DOM querySelectorAll calls.
    expect(viewerEl.queryCount).toBe(0);

    // Mutate underlying page heights and invalidate via scalechanging.
    for (let i = 0; i < pages.length; i++) {
      pages[i]!.offsetTop = 12 + i * 1614;
      pages[i]!.offsetHeight = 1600;
    }
    el.scrollHeight = 4900;
    viewer.bus.dispatch("scalechanging", { scale: 2 });
    el.scrollTop = 1700;
    expect(view.viewState.page).toBe(2);

    // Invalidate via ResizeObserver too.
    pages[0]!.offsetHeight = 500;
    pages[1]!.offsetTop = 526;
    pages[1]!.offsetHeight = 500;
    pages[2]!.offsetTop = 1040;
    pages[2]!.offsetHeight = 500;
    resized();
    el.scrollTop = 1100;
    expect(view.viewState.page).toBe(3);
  });

  it("writes scrollTop synchronously in setViewState when pages are ready and scale is unchanged", async () => {
    const { view, el } = await openedReady();
    expect(view.isReady).toBe(true);

    // No await: scrollTop must already reflect the new state immediately after call.
    void view.setViewState({ scale: view.scale, fit: true, page: 2, top: 0.25, x: 0.5 });
    expect(el.scrollTop).toBe(12 + 814 + 0.25 * 800);
  });
});

describe("PdfView scroll performance controls (#166)", () => {
  interface MockPageView {
    id: number;
    div: FakePageDiv;
    width: number;
    scale: number;
    viewport: { width: number; height: number; scale: number };
    renderingState: number;
    detailView: {
      id: number;
      canvas: { width: number; height: number; style: Record<string, string> };
      pdfPage: null;
      renderTask: null;
      _drawCanvas: (opts: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) => Promise<void>;
    } | null;
    textLayer: { render: (opts?: Record<string, unknown>) => Promise<void> };
    annotationLayer: { render: (opts?: Record<string, unknown>) => Promise<void> };
    textRenderSpy: ReturnType<typeof vi.fn<(opts?: Record<string, unknown>) => Promise<void>>>;
    annotRenderSpy: ReturnType<typeof vi.fn<(opts?: Record<string, unknown>) => Promise<void>>>;
    updateAreaSpy: ReturnType<typeof vi.fn<(area: unknown) => void>>;
    draw: () => Promise<void>;
    _drawCanvas: (opts: unknown, onCancel: () => void, onFinish: (rt: unknown) => void) => Promise<void>;
    updateVisibleArea: (area: unknown) => void;
    reset: ReturnType<typeof vi.fn<() => void>>;
    drawCalls: number;
    resetCalls: number;
    resolveDraw?: () => void;
  }

  function makePageView(id: number, div: FakePageDiv): MockPageView {
    const textRenderSpy = vi.fn(async () => {});
    const annotRenderSpy = vi.fn(async () => {});
    const updateAreaSpy = vi.fn();
    const pv: MockPageView = {
      id,
      div,
      width: div.offsetWidth,
      scale: 1,
      viewport: { width: div.offsetWidth, height: div.offsetHeight, scale: 1 },
      renderingState: 0,
      detailView: null,
      textLayer: { render: textRenderSpy },
      annotationLayer: { render: annotRenderSpy },
      textRenderSpy,
      annotRenderSpy,
      updateAreaSpy,
      drawCalls: 0,
      resetCalls: 0,
      _drawCanvas: (_opts, _onCancel, onFinish) => {
        pv.drawCalls++;
        pv.renderingState = 1;
        return new Promise<void>((resolve) => {
          pv.resolveDraw = () => {
            pv.renderingState = 3;
            onFinish({});
            resolve();
          };
        });
      },
      draw: async () => {
        await pv._drawCanvas({}, () => {}, () => {});
        await pv.textLayer.render({ viewport: pv.viewport });
        await pv.annotationLayer.render({ viewport: pv.viewport });
      },
      updateVisibleArea: updateAreaSpy,
      reset: vi.fn(() => {
        pv.resetCalls++;
        pv.renderingState = 0;
      }),
    };
    return pv;
  }

  async function openedWithPages(name: string, count = 6) {
    const view = new PdfView();
    const viewerEl = elements[elements.length - 2]!;
    const el = elements[elements.length - 1]!;
    const viewer = viewers[viewers.length - 1]!;
    el.clientWidth = 600;
    el.clientHeight = 800;
    el.scrollWidth = 600;
    el.scrollHeight = 12 + count * 814;
    const divs: FakePageDiv[] = Array.from({ length: count }, (_, i) => ({
      dataset: { pageNumber: String(i + 1) },
      offsetTop: 12 + i * 814,
      offsetHeight: 800,
      offsetLeft: 0,
      offsetWidth: 600,
      isConnected: true,
    }));
    const pvs = divs.map((div, i) => makePageView(i + 1, div));
    viewerEl.pages = divs;
    viewer.pagesCount = count;
    viewer.pageDivs = divs;
    for (let i = 0; i < count; i++) viewer.pageViews[i] = pvs[i] as unknown as Record<string, unknown>;

    const load = view.load(name);
    await flush();
    fetches.get(name)!.resolve();
    await flush();
    task(name).open();
    await load;
    viewer.bus.dispatch("pagesinit", {});
    return { view, el, viewer, pvs };
  }

  it("passes maxCanvasPixels and enableDetailCanvas to PDFViewer", () => {
    new PdfView();
    const viewer = viewers[viewers.length - 1]!;
    expect(viewer.maxCanvasPixels).toBe(6_000_000);
    expect(viewer.enableDetailCanvas).toBe(true);
  });

  it("defers detailView and text/annotation layers during wheel scroll and flushes after settle", async () => {
    const { view, el, viewer, pvs } = await openedWithPages("deferdoc", 4);
    vi.useFakeTimers();
    try {
      const pv = pvs[1]!;
      const layerRendered: number[] = [];
      view.onLayerRendered = (page) => layerRendered.push(page);

      // Single programmatic scroll does NOT enter active scroll mode: detailView updates immediately.
      el.dispatch("scroll", {});
      pv.updateVisibleArea({ minX: 0, maxX: 600, minY: 0, maxY: 400 });
      expect(pv.updateAreaSpy).toHaveBeenCalledTimes(1);

      // Wheel scrolling enters active scroll mode immediately.
      el.dispatch("wheel", {
        deltaX: 0,
        deltaY: 40,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 100,
        clientY: 100,
        defaultPrevented: false,
        preventDefault: () => {},
      });

      // Non-null visibleArea is deferred, while null (off-screen cleanup) still passes through.
      pv.updateVisibleArea({ minX: 0, maxX: 600, minY: 40, maxY: 440 });
      expect(pv.updateAreaSpy).toHaveBeenCalledTimes(1);
      pv.updateVisibleArea(null);
      expect(pv.updateAreaSpy).toHaveBeenCalledTimes(2);

      // Drawing during active scroll defers textLayer and annotationLayer rendering.
      const drawPromise = pv.draw();
      pv.resolveDraw!();
      await drawPromise;
      expect(pv.textRenderSpy).not.toHaveBeenCalled();
      expect(pv.annotRenderSpy).not.toHaveBeenCalled();

      // After scrolling settles, layers build, events dispatch, and viewer.update refreshes detail views.
      el.scrollTop = 826; // page 2 visible
      viewer.updateCalls = 0;
      await vi.advanceTimersByTimeAsync(150);
      expect(viewer.updateCalls).toBeGreaterThanOrEqual(1);
      expect(pv.textRenderSpy).toHaveBeenCalledTimes(1);
      expect(pv.annotRenderSpy).toHaveBeenCalledTimes(1);
      expect(layerRendered).toEqual([2, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts rendered pages outside the visible page +/- 1 margin on updateviewarea", async () => {
    const { el, viewer, pvs } = await openedWithPages("evictdoc", 6);
    // Simulate pages 1..5 rendered.
    for (let i = 0; i < 5; i++) {
      const p = pvs[i]!.draw();
      pvs[i]!.resolveDraw!();
      await p;
    }
    // Scroll to page 5 (offsetTop = 12 + 4 * 814 = 3268), keeping pages 4..6.
    el.scrollTop = 3268;
    viewer.currentPageNumber = 5;
    viewer.bus.dispatch("updateviewarea", {});
    expect(pvs[0]!.resetCalls).toBe(1);
    expect(pvs[1]!.resetCalls).toBe(1);
    expect(pvs[2]!.resetCalls).toBe(1);
    expect(pvs[3]!.resetCalls).toBe(0);
    expect(pvs[4]!.resetCalls).toBe(0);
  });

  it("staggers concurrent canvas draws across two scrolling views", async () => {
    const a = await openedWithPages("stagA", 3);
    const b = await openedWithPages("stagB", 3);
    vi.useFakeTimers();
    try {

      // Put both views into active scrolling.
      const wheelEv = {
        deltaX: 0,
        deltaY: 40,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 100,
        clientY: 100,
        defaultPrevented: false,
        preventDefault: () => {},
      };
      a.el.dispatch("wheel", wheelEv);
      b.el.dispatch("wheel", wheelEv);

      // View A starts drawing page 1.
      const drawA = a.pvs[0]!.draw();
      expect(a.pvs[0]!.drawCalls).toBe(1);

      // While A's canvas draw is in flight, view B's renderView is staggered instead of drawing in the same frame.
      b.viewer.updateCalls = 0;
      b.viewer.renderViewCalls = 0;
      const res = b.viewer.renderingQueue.renderView({ renderingState: 0 });
      expect(res).toBe(true);
      expect(b.viewer.renderViewCalls).toBe(0);

      // Once A finishes drawing, B's viewer.update() wakes up on the next rAF.
      a.pvs[0]!.resolveDraw!();
      await drawA;
      await vi.advanceTimersByTimeAsync(16);
      expect(b.viewer.updateCalls).toBeGreaterThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("snaps detailView canvas dimensions and styles to integer CSS pixels", async () => {
    const { pvs } = await openedWithPages("snapdoc", 2);
    const pv = pvs[0]!;
    pv.div.offsetWidth = 1400;
    pv.div.offsetHeight = 1808;
    let capturedOpts: { canvas: { width: number; height: number; style: Record<string, string> }; transform: number[] } | null = null;
    pv.detailView = {
      id: 1,
      canvas: { width: 3055, height: 1881, style: {} },
      pdfPage: null,
      renderTask: null,
      _drawCanvas: async (opts) => {
        capturedOpts = opts as typeof capturedOpts;
      },
    };
    pv.updateVisibleArea({ minX: 52.237, maxX: 1400, minY: 0, maxY: 940.5 });
    const canvas = pv.detailView.canvas;
    const transform = [2, 0, 0, 2, -52.237 * 2, 0];
    await pv.detailView._drawCanvas({ canvas, transform, viewport: { width: 1400, height: 1811.76 } }, () => {}, () => {});
    expect(capturedOpts).not.toBeNull();
    // Snap left=52, top=0, width=1400-52=1348, height=941 -> 2696x1882 device px, integer origin.
    expect(canvas.width).toBe(2696);
    expect(canvas.height).toBe(1882);
    expect(transform[4]).toBe(-104);
    expect(transform[5]).toBe(-0);
    expect(canvas.style.left).toBe(`${(52 * 100) / 1400}%`);
    expect(canvas.style.width).toBe(`${(1348 * 100) / 1400}%`);
    expect(canvas.style.height).toBe(`${(941 * 100) / 1808}%`);
  });
});
