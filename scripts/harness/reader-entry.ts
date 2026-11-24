// Browser entry for the WebKit reader harness.
// Mounts the real PdfView + Overlay in the same call order as src/reader.ts,
// waits for the target page's canvas and translation blocks to finish rendering
// and fitting, then marks window.__HARNESS__.status = "done".
import "../../src/style.css";
import { applyAppearance, type Theme, type TranslationFont } from "../../src/appearance";
import { Overlay, TranslationDoc } from "../../src/overlay";
import { PdfView } from "../../src/pdfview";

interface BlockSnapshot {
  id: number;
  kind: string;
  stripped: boolean;
  overflow: boolean;
  magnify: boolean;
  fontSize: number;
  lineHeight: string;
  rect: { x: number; y: number; w: number; h: number };
  relRect: { x: number; y: number; w: number; h: number };
  text: string;
}

interface HarnessResult {
  page: number;
  numPages: number;
  scale: number;
  mode: string;
  font: string;
  theme: string;
  language: string;
  pageRect: { x: number; y: number; w: number; h: number } | null;
  hasCanvas: boolean;
  canvasSize: { w: number; h: number } | null;
  trLayerFound: boolean;
  expectedBlocksOnPage: number;
  blockCount: number;
  strippedCount: number;
  overflowCount: number;
  magnifyCount: number;
  blocks: BlockSnapshot[];
  errors: string[];
}

interface HarnessGlobal {
  status: "loading" | "done" | "error";
  error: string | null;
  errors: string[];
  view: PdfView | null;
  overlay: Overlay | null;
  doc: TranslationDoc | null;
  result: () => HarnessResult;
}

declare global {
  interface Window {
    __HARNESS__: HarnessGlobal;
  }
}

const params = new URLSearchParams(location.search);
const targetPage = Math.max(1, Number(params.get("page") ?? "1") || 1);
const mode = (params.get("mode") ?? "translated") as "translated" | "original" | "hover";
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

const harness: HarnessGlobal = {
  status: "loading",
  error: null,
  errors,
  view: null,
  overlay: null,
  doc: null,
  result: () => collectResult(),
};
window.__HARNESS__ = harness;

let resolvedLang = requestedLang;
let numPages = 0;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function collectResult(): HarnessResult {
  const view = harness.view;
  const doc = harness.doc;
  const pageDiv = view?.pageDiv(targetPage) ?? null;
  const pr = pageDiv?.getBoundingClientRect() ?? null;
  const canvas = pageDiv?.querySelector<HTMLCanvasElement>("canvas") ?? null;
  const layer = pageDiv?.querySelector<HTMLElement>(".tr-layer") ?? null;
  const blockEls = layer ? [...layer.querySelectorAll<HTMLElement>(".tr-block")] : [];
  const expectedBlocksOnPage = doc
    ? (doc.byPage.get(targetPage) ?? []).filter((b) => doc.items.has(b.id)).length
    : 0;

  const blocks: BlockSnapshot[] = blockEls.map((el) => {
    const id = Number(el.dataset.id);
    const b = doc?.blocks[id];
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      id,
      kind: b?.kind ?? "",
      stripped: el.classList.contains("stripped"),
      overflow: el.classList.contains("overflow"),
      magnify: el.classList.contains("magnify"),
      fontSize: round2(parseFloat(cs.fontSize) || 0),
      lineHeight: cs.lineHeight,
      rect: { x: round2(r.left), y: round2(r.top), w: round2(r.width), h: round2(r.height) },
      relRect: pr
        ? { x: round2(r.left - pr.left), y: round2(r.top - pr.top), w: round2(r.width), h: round2(r.height) }
        : { x: 0, y: 0, w: 0, h: 0 },
      text: (el.textContent ?? "").trim(),
    };
  });

  return {
    page: targetPage,
    numPages,
    scale: round2(view?.scale ?? 0),
    mode,
    font,
    theme,
    language: resolvedLang,
    pageRect: pr ? { x: round2(pr.left), y: round2(pr.top), w: round2(pr.width), h: round2(pr.height) } : null,
    hasCanvas: Boolean(canvas && canvas.width > 0 && canvas.height > 0),
    canvasSize: canvas ? { w: canvas.width, h: canvas.height } : null,
    trLayerFound: Boolean(layer),
    expectedBlocksOnPage,
    blockCount: blocks.length,
    strippedCount: blocks.filter((b) => b.stripped).length,
    overflowCount: blocks.filter((b) => b.overflow).length,
    magnifyCount: blocks.filter((b) => b.magnify).length,
    blocks,
    errors: [...errors],
  };
}

const raf = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function targetPendingCount(overlay: Overlay, doc: TranslationDoc | null): number {
  const pending = (overlay as unknown as { pending?: Set<number> }).pending;
  if (!pending || !doc) return 0;
  let count = 0;
  for (const b of doc.byPage.get(targetPage) ?? []) {
    if (pending.has(b.id)) count++;
  }
  return count;
}

function blockStateSignature(pageDiv: HTMLElement | null): string {
  if (!pageDiv) return "";
  const els = [...pageDiv.querySelectorAll<HTMLElement>(".tr-block")];
  return els
    .map((el) => `${el.dataset.id}:${el.style.fontSize}:${el.classList.contains("fitting") ? 1 : 0}:${el.classList.contains("overflow") ? 1 : 0}:${el.classList.contains("stripped") ? 1 : 0}`)
    .join("|");
}

async function run() {
  applyAppearance({ appearance: { theme, translationFont: font, linkPreview: true } });

  const root = document.getElementById("harness-root")!;
  const stage = document.createElement("div");
  stage.className = "reader-stage";
  root.appendChild(stage);

  const view = new PdfView();
  const overlay = new Overlay((n) => view.pageDiv(n), view.links);
  harness.view = view;
  harness.overlay = overlay;
  stage.appendChild(view.el);

  let targetDrawCount = 0;
  let targetStrippedAt = 0;

  view.onPageRendered = (page, div, drawn) => {
    overlay.attach(page, div, drawn);
    if (page === targetPage && drawn) targetDrawCount++;
  };
  view.setStripper((page) => overlay.stripPlan(page));
  view.onPageStripped = (page, ids) => {
    overlay.setStripped(page, ids);
    if (page === targetPage) targetStrippedAt = performance.now();
  };
  view.onLayerRendered = (page, div) => overlay.syncCovered(page, div);
  overlay.onStripChange = (pages, immediate) => view.syncStripped(pages, immediate);
  view.onStretch = (ms) => overlay.hold(ms);

  const metaResp = await fetch(`/__paper/meta?lang=${encodeURIComponent(requestedLang)}`);
  if (!metaResp.ok) throw new Error(`Failed to fetch /__paper/meta: HTTP ${metaResp.status}`);
  const meta = (await metaResp.json()) as { hasLayout: boolean; hasTranslation: boolean; language: string };
  resolvedLang = meta.language || requestedLang;

  // IMPORTANT: overlay.setVisible(true) must be called BEFORE setDoc(doc) so
  // Overlay creates .tr-block elements and reports stripPlan when PdfView draws.
  if (mode !== "original" && meta.hasLayout && meta.hasTranslation) {
    overlay.setMarks(true);
    overlay.setHover(mode === "hover");
    overlay.setVisible(true);
    const doc = await TranslationDoc.load("harness", resolvedLang);
    harness.doc = doc;
    overlay.setDoc(doc);
  } else {
    overlay.setVisible(false);
  }

  const pdfDoc = await view.load("/__paper/paper.pdf", targetPage);
  if (!pdfDoc) throw new Error("PdfView.load returned null");
  numPages = pdfDoc.numPages;
  await view.ready;

  if (requestedScale > 0) {
    await view.setViewState({ scale: requestedScale, fit: false, page: targetPage, top: 0, x: 0.5 }, false);
  }

  // Ensure the target page sits at the top of the viewport for clean screenshots.
  const alignPage = () => {
    const div = view.pageDiv(targetPage);
    if (div) view.el.scrollTop = div.offsetTop;
  };
  alignPage();

  const expectedBlocks = harness.doc && mode !== "original"
    ? (harness.doc.byPage.get(targetPage) ?? []).filter((b) => harness.doc!.items.has(b.id)).length
    : 0;

  // Wait for canvas draw + overlay block creation + fitting + glyph stripping settle.
  const deadline = performance.now() + 25000;
  let stableSig = "";
  let stableSince = 0;

  await document.fonts.ready;

  while (performance.now() < deadline) {
    await raf();
    const div = view.pageDiv(targetPage);
    const canvas = div?.querySelector<HTMLCanvasElement>("canvas");
    const canvasReady = Boolean(canvas && canvas.width > 0 && canvas.height > 0 && targetDrawCount > 0);
    if (!canvasReady) {
      stableSig = "";
      stableSince = 0;
      await sleep(50);
      continue;
    }

    if (expectedBlocks > 0) {
      const blocks = div!.querySelectorAll(".tr-block");
      const fitting = div!.querySelector(".tr-block.fitting");
      const pendingLeft = targetPendingCount(overlay, harness.doc);
      if (blocks.length < expectedBlocks || fitting || pendingLeft > 0) {
        stableSig = "";
        stableSince = 0;
        await sleep(50);
        continue;
      }
    }

    const sig = `${targetDrawCount}:${targetStrippedAt}:${blockStateSignature(div)}`;
    const now = performance.now();
    if (sig !== stableSig) {
      stableSig = sig;
      stableSince = now;
    } else if (now - stableSince >= 300) {
      break;
    }
    await sleep(60);
  }

  alignPage();
  await raf();
  await raf();

  harness.status = "done";
  document.title = "DONE";
}

run().catch((err) => {
  harness.error = err instanceof Error ? err.stack || err.message : String(err);
  harness.status = "error";
  document.title = "ERROR";
  console.error(err);
});
