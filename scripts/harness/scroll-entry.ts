// Browser entry for the offscreen WebKit scroll performance harness.
// Mounts PdfView + Overlay in the same wiring as src/reader.ts (two views +
// overlays in split mode, or one view + overlay in original/translated mode),
// instruments PdfView/Overlay prototype methods and CanvasRenderingContext2D.getImageData,
// scrolls frame-by-frame for N frames, and exposes frame latency percentiles
// and method timing breakdowns via window.__HARNESS__.result().
import "../../src/style.css";
import { applyAppearance, type Theme, type TranslationFont } from "../../src/appearance";
import { Overlay, TranslationDoc } from "../../src/overlay";
import { PdfView } from "../../src/pdfview";
import { SplitScrollSync } from "../../src/splitsync";

type ScrollMode = "split" | "original" | "translated";
type ScrollInput = "wheel" | "scroll";

interface MethodStat {
  name: string;
  calls: number;
  totalMs: number;
  maxMs: number;
  avgMs: number;
}

interface FrameStats {
  frames: number;
  totalMs: number;
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  longFrames33: number;
  longFrames50: number;
}

interface CanvasStats {
  count: number;
  baseCount: number;
  basePixels: number;
  detailCount: number;
  detailPixels: number;
  totalPixels: number;
  sampleSize: string;
}

interface ScrollHarnessResult {
  mode: ScrollMode;
  input: ScrollInput;
  step: number;
  framesRequested: number;
  framesMeasured: number;
  dpr: number;
  viewport: { width: number; height: number };
  numPages: number;
  scaleLeft: number;
  scaleRight: number | null;
  language: string;
  wheelPreventedFrames: number;
  scrollLeftEnd: number;
  scrollRightEnd: number | null;
  canvases: CanvasStats;
  frameStats: FrameStats;
  methods: MethodStat[];
  errors: string[];
}

interface HarnessGlobal {
  status: "loading" | "done" | "error";
  error: string | null;
  errors: string[];
  result: () => ScrollHarnessResult | null;
}

declare global {
  interface Window {
    __HARNESS__: HarnessGlobal;
  }
}

const params = new URLSearchParams(location.search);
const modeParam = params.get("mode") ?? "split";
const mode: ScrollMode = modeParam === "original" || modeParam === "translated" ? modeParam : "split";
const inputParam = params.get("input") ?? "wheel";
const inputKind: ScrollInput = inputParam === "scroll" ? "scroll" : "wheel";
const step = Math.max(1, Number(params.get("step") ?? "40") || 40);
const frames = Math.max(1, Number(params.get("frames") ?? "300") || 300);
const font = (params.get("font") === "heiti" ? "heiti" : "songti") as TranslationFont;
const theme = (params.get("theme") === "dark" ? "dark" : params.get("theme") === "system" ? "system" : "light") as Theme;
const requestedLang = params.get("lang") ?? "";
const requestedScale = Number(params.get("scale") ?? "0") || 0;

const errors: string[] = [];
window.addEventListener("error", (e) => {
  errors.push(`error: ${e.message}`);
});
window.addEventListener("unhandledrejection", (e) => {
  errors.push(`unhandledrejection: ${String(e.reason)}`);
});

let finalResult: ScrollHarnessResult | null = null;
const harness: HarnessGlobal = {
  status: "loading",
  error: null,
  errors,
  result: () => finalResult,
};
window.__HARNESS__ = harness;

interface RawStat {
  calls: number;
  totalMs: number;
  maxMs: number;
}

let profilingActive = false;
const stats = new Map<string, RawStat>();

function recordCall(name: string, elapsedMs: number) {
  if (!profilingActive) return;
  let entry = stats.get(name);
  if (!entry) {
    entry = { calls: 0, totalMs: 0, maxMs: 0 };
    stats.set(name, entry);
  }
  entry.calls++;
  entry.totalMs += elapsedMs;
  if (elapsedMs > entry.maxMs) entry.maxMs = elapsedMs;
}

function wrapPrototype(proto: object, prefix: string) {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || !desc.configurable) continue;
    if (typeof desc.value === "function") {
      const orig = desc.value as (...args: unknown[]) => unknown;
      const label = `${prefix}.${key}`;
      Object.defineProperty(proto, key, {
        ...desc,
        value: function (this: unknown, ...args: unknown[]) {
          if (!profilingActive) return orig.apply(this, args);
          const t0 = performance.now();
          try {
            return orig.apply(this, args);
          } finally {
            recordCall(label, performance.now() - t0);
          }
        },
      });
    } else if (typeof desc.get === "function") {
      const origGet = desc.get;
      const label = `${prefix}.get:${key}`;
      Object.defineProperty(proto, key, {
        ...desc,
        get: function (this: unknown) {
          if (!profilingActive) return origGet.call(this);
          const t0 = performance.now();
          try {
            return origGet.call(this);
          } finally {
            recordCall(label, performance.now() - t0);
          }
        },
      });
    }
  }
}

function installProfiler() {
  wrapPrototype(PdfView.prototype, "PdfView");
  wrapPrototype(Overlay.prototype, "Overlay");
  wrapPrototype(SplitScrollSync.prototype, "SplitScrollSync");
  const ctxProto = CanvasRenderingContext2D.prototype;
  const origGetImageData = ctxProto.getImageData;
  ctxProto.getImageData = function (this: CanvasRenderingContext2D, ...args: Parameters<CanvasRenderingContext2D["getImageData"]>) {
    if (!profilingActive) return origGetImageData.apply(this, args);
    const t0 = performance.now();
    try {
      return origGetImageData.apply(this, args);
    } finally {
      recordCall("CanvasRenderingContext2D.getImageData", performance.now() - t0);
    }
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function measureCanvases(): CanvasStats {
  const canvases = [...document.querySelectorAll<HTMLCanvasElement>(".pdfViewer canvas")];
  let baseCount = 0;
  let basePixels = 0;
  let detailCount = 0;
  let detailPixels = 0;
  let sampleSize = "";
  for (const c of canvases) {
    const px = c.width * c.height;
    if (!px) continue;
    const isDet = c.classList.contains("detailView") || c.getAttribute("aria-hidden") === "true";
    if (isDet) {
      detailCount++;
      detailPixels += px;
    } else {
      baseCount++;
      basePixels += px;
      if (!sampleSize) sampleSize = `${c.width}x${c.height}`;
    }
  }
  return {
    count: baseCount + detailCount,
    baseCount,
    basePixels,
    detailCount,
    detailPixels,
    totalPixels: basePixels + detailPixels,
    sampleSize,
  };
}

const raf = () => new Promise<number>((r) => requestAnimationFrame(r));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function wireView(view: PdfView, overlay: Overlay) {
  view.onPageRendered = (page, div, drawn) => {
    overlay.attach(page, div, drawn);
  };
  view.setStripper((page) => overlay.stripPlan(page));
  view.onPageStripped = (page, ids) => overlay.setStripped(page, ids);
  view.onLayerRendered = (page, div) => overlay.syncCovered(page, div);
  overlay.onStripChange = (pages, immediate) => view.syncStripped(pages, immediate);
  view.onStretch = (ms) => overlay.hold(ms);
}

async function waitPageReady(view: PdfView, overlay: Overlay, doc: TranslationDoc | null, translated: boolean) {
  const expectedBlocks =
    doc && translated ? (doc.byPage.get(1) ?? []).filter((b) => doc.items.has(b.id)).length : 0;
  const deadline = performance.now() + 25000;
  let stableSince = 0;

  while (performance.now() < deadline) {
    await raf();
    const div = view.pageDiv(1);
    const canvas = div?.querySelector<HTMLCanvasElement>("canvas");
    const canvasReady = Boolean(canvas && canvas.width > 0 && canvas.height > 0);
    if (!canvasReady) {
      stableSince = 0;
      await sleep(50);
      continue;
    }
    if (expectedBlocks > 0) {
      const blocks = div!.querySelectorAll(".tr-block");
      const fitting = div!.querySelector(".tr-block.fitting");
      const pending = (overlay as unknown as { pending?: Set<number> }).pending;
      let pendingOnP1 = 0;
      if (pending && doc) {
        for (const b of doc.byPage.get(1) ?? []) {
          if (pending.has(b.id)) pendingOnP1++;
        }
      }
      if (blocks.length < expectedBlocks || fitting || pendingOnP1 > 0) {
        stableSince = 0;
        await sleep(50);
        continue;
      }
    }
    const now = performance.now();
    if (!stableSince) stableSince = now;
    else if (now - stableSince >= 250) break;
    await sleep(50);
  }
}

async function run() {
  installProfiler();
  applyAppearance({ appearance: { theme, translationFont: font, linkPreview: true } });

  const root = document.getElementById("harness-root")!;
  const stage = document.createElement("div");
  stage.className = mode === "split" ? "reader-stage split" : "reader-stage";
  root.appendChild(stage);

  const left = new PdfView();
  const ovLeft = new Overlay((n) => left.pageDiv(n), left.links);
  wireView(left, ovLeft);
  stage.appendChild(left.el);

  let right: PdfView | null = null;
  let ovRight: Overlay | null = null;

  if (mode === "split") {
    const divider = document.createElement("div");
    divider.className = "split-divider";
    stage.appendChild(divider);

    right = new PdfView();
    ovRight = new Overlay((n) => right!.pageDiv(n), right.links);
    wireView(right, ovRight);
    stage.appendChild(right.el);

    // Same split scroll sync wiring as src/reader.ts (#164).
    const scrollSync = new SplitScrollSync(left, right);
    scrollSync.setActive(true);
    for (const view of [left, right]) {
      view.onUserInput = () => scrollSync.setDriver(view);
      view.onWheelScroll = (dx, dy) => scrollSync.handleWheel(view, dx, dy);
      view.onUserZoom = () => scrollSync.followZoom(view);
      view.el.addEventListener("scroll", () => scrollSync.follow(view), { passive: true });
    }
    scrollSync.setDriver(left);
  }

  const metaResp = await fetch(`/__paper/meta?lang=${encodeURIComponent(requestedLang)}`);
  if (!metaResp.ok) throw new Error(`Failed to fetch /__paper/meta: HTTP ${metaResp.status}`);
  const meta = (await metaResp.json()) as { hasLayout: boolean; hasTranslation: boolean; language: string };
  const resolvedLang = meta.language || requestedLang;

  let doc: TranslationDoc | null = null;
  if (mode !== "original" && meta.hasLayout && meta.hasTranslation) {
    doc = await TranslationDoc.load("harness", resolvedLang);
  }

  // Match src/reader.ts: setMarks + setVisible BEFORE setDoc / load.
  ovLeft.setMarks(Boolean(doc));
  ovLeft.setVisible(mode === "translated" && Boolean(doc));
  if (doc && mode === "translated") ovLeft.setDoc(doc);

  if (ovRight) {
    ovRight.setMarks(Boolean(doc));
    ovRight.setVisible(mode === "split" && Boolean(doc));
    if (doc) ovRight.setDoc(doc);
  }

  const pdfDoc = await left.load("/__paper/paper.pdf", 1);
  if (!pdfDoc) throw new Error("left PdfView.load returned null");
  await left.ready;

  if (right) {
    const shared = await right.share(pdfDoc, 1);
    if (!shared) throw new Error("right PdfView.share returned null");
    await right.ready;
  }

  if (requestedScale > 0) {
    await left.setViewState({ scale: requestedScale, fit: false, page: 1, top: 0, x: 0.5 }, false);
    if (right) await right.setViewState({ scale: requestedScale, fit: false, page: 1, top: 0, x: 0.5 }, false);
  }

  await document.fonts.ready;
  await waitPageReady(left, ovLeft, doc, mode === "translated");
  if (right && ovRight) {
    await waitPageReady(right, ovRight, doc, true);
  }

  // Start cleanly at top of page 1.
  left.el.scrollTop = 0;
  left.el.scrollLeft = 0;
  if (right) {
    right.el.scrollTop = 0;
    right.el.scrollLeft = 0;
  }
  await raf();
  await raf();

  // Begin measured scroll run.
  stats.clear();
  profilingActive = true;

  const deltas: number[] = [];
  let wheelPreventedFrames = 0;
  const startAt = await raf();
  let prevAt = startAt;

  for (let i = 0; i < frames; i++) {
    if (inputKind === "wheel") {
      const ev = new WheelEvent("wheel", {
        deltaX: 0,
        deltaY: step,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
      });
      left.el.dispatchEvent(ev);
      if (ev.defaultPrevented) {
        wheelPreventedFrames++;
      } else {
        left.el.scrollTop += step;
      }
    } else {
      left.el.scrollTop += step;
    }

    const now = await raf();
    deltas.push(now - prevAt);
    prevAt = now;
  }

  profilingActive = false;
  const totalMs = prevAt - startAt;

  const sorted = [...deltas].sort((a, b) => a - b);
  const sum = deltas.reduce((acc, v) => acc + v, 0);

  const methods: MethodStat[] = [...stats.entries()]
    .map(([name, s]) => ({
      name,
      calls: s.calls,
      totalMs: round2(s.totalMs),
      maxMs: round2(s.maxMs),
      avgMs: round2(s.calls ? s.totalMs / s.calls : 0),
    }))
    .sort((a, b) => b.totalMs - a.totalMs);

  finalResult = {
    mode,
    input: inputKind,
    step,
    framesRequested: frames,
    framesMeasured: deltas.length,
    dpr: window.devicePixelRatio || 1,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    numPages: pdfDoc.numPages,
    scaleLeft: round2(left.scale),
    scaleRight: right ? round2(right.scale) : null,
    language: resolvedLang,
    wheelPreventedFrames,
    scrollLeftEnd: round2(left.el.scrollTop),
    scrollRightEnd: right ? round2(right.el.scrollTop) : null,
    canvases: measureCanvases(),
    frameStats: {
      frames: deltas.length,
      totalMs: round2(totalMs),
      avgMs: round2(deltas.length ? sum / deltas.length : 0),
      minMs: round2(sorted[0] ?? 0),
      p50Ms: round2(percentile(sorted, 50)),
      p90Ms: round2(percentile(sorted, 90)),
      p95Ms: round2(percentile(sorted, 95)),
      p99Ms: round2(percentile(sorted, 99)),
      maxMs: round2(sorted[sorted.length - 1] ?? 0),
      longFrames33: deltas.filter((d) => d > 33).length,
      longFrames50: deltas.filter((d) => d > 50).length,
    },
    methods,
    errors: [...errors],
  };

  harness.status = "done";
  document.title = "DONE";
}

run().catch((err) => {
  harness.error = err instanceof Error ? err.stack || err.message : String(err);
  harness.status = "error";
  document.title = "ERROR";
  console.error(err);
});
