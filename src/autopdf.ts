// Translated PDFs: made in the page with pdf-lib once a translation is
// done, and kept with the paper in the library folder, so they can be read
// without the app. One PDF is made at a time, in the background; a PDF the
// user is waiting for goes first.
//
// PDFs are set in the font translations are set in (appearance.ts). Those
// kept in another font, made before it was changed, stay as they are until
// the user exports one: the export makes them again in the font chosen. The
// background never remakes them, which for a whole library would be long
// and unasked for.
import * as pdfjs from "pdfjs-dist";
import { boldStrokeFor, stalePDF, translationFont } from "./appearance";
import { colorAt, type RGB } from "./backdrop";
import type { Rect } from "./geom";
import { TranslatorService, type LibraryPaper, type Translation } from "./mygo";
import { pixelSize } from "./pagepixels";
import { pageLinksResult } from "./pagetext";
// pdf-lib and fontkit are the worker's; the page loads them only when no
// worker starts (see inPage).
import type { ExportInput, ExportPage } from "./pdfexport";
import type { WorkerInput, WorkerMessage, WorkerOutput } from "./pdfworker";
// pdfview sets up pdf.js's worker.
import "./pdfview";
import { Signal, fontURL, languageNames, paperById, paperURL, upsertPaper } from "./state";
import { texPlain } from "./texmeta";
import { errorMessage, toast } from "./ui";

/** The IDs of the papers whose PDFs are being made. */
export const makingPDF = new Signal<Set<string>>(new Set());

interface Job {
  key: string;
  paperId: string;
  language: string;
  bilingual: boolean;
  /** Set when the user waits for the PDF. */
  urgent: boolean;
  /** When the translation was made: a failure is of that translation. */
  createdAt: string;
  promise: Promise<LibraryPaper | undefined>;
  resolve: (p: LibraryPaper | undefined) => void;
  reject: (err: unknown) => void;
}

const queue: Job[] = [];
let running: Job | null = null;
/** Translations whose PDFs failed in the background, not retried until the
 * app restarts; a translation made again is tried again. */
const failed = new Set<string>();

const keyOf = (paperId: string, language: string) => `${paperId}\n${language}`;

/** missing reports whether a finished translation lacks the PDFs asked for. */
export function missing(tr: Translation | undefined, bilingual = false): boolean {
  return !!tr && !tr.partial && (!tr.file || (bilingual && !tr.bilingual));
}

/** remakes reports whether an export of a finished translation makes its
 * PDFs again, as they are in another font or from an older export version. */
export function remakes(tr: Translation | undefined): boolean {
  return !!tr && !tr.partial && stalePDF(tr, translationFont.value);
}

/**
 * ensurePDF makes the PDFs of a paper's finished translation into language
 * unless they exist, and resolves with the paper, or undefined when there
 * is no finished translation. urgent puts the job before background ones
 * and reports its failure to the caller; it is the user's export, which
 * also makes again the PDFs kept in another font (remakes), the bilingual
 * one as well when there is one, so that both are in the same font.
 */
export function ensurePDF(
  paperId: string,
  language: string,
  opts: { bilingual?: boolean; urgent?: boolean } = {},
): Promise<LibraryPaper | undefined> {
  const bilingual = !!opts.bilingual;
  const urgent = !!opts.urgent;
  const key = keyOf(paperId, language);
  // A paper's PDFs are never made twice at once: wait, then look again.
  if (running?.key === key) return running.promise.catch(() => undefined).then(() => ensurePDF(paperId, language, opts));
  const queued = queue.find((j) => j.key === key);
  if (queued) {
    queued.bilingual ||= bilingual;
    if (urgent && !queued.urgent) {
      queued.urgent = true;
      queue.splice(queue.indexOf(queued), 1);
      enqueue(queued);
    }
    return queued.promise;
  }
  const p = paperById(paperId);
  const tr = p?.translations.find((t) => t.language === language);
  const remake = urgent && remakes(tr);
  if (!p || (!missing(tr, bilingual) && !remake)) return Promise.resolve(tr && !tr.partial ? p : undefined);
  if (!urgent && failed.has(`${key}\n${tr!.createdAt}`)) return Promise.resolve(undefined);
  let resolve!: Job["resolve"];
  let reject!: Job["reject"];
  const promise = new Promise<LibraryPaper | undefined>((res, rej) => ((resolve = res), (reject = rej)));
  const job: Job = { key, paperId, language, bilingual: bilingual || (remake && !!tr!.bilingual), urgent, createdAt: tr!.createdAt, promise, resolve, reject };
  enqueue(job);
  void pump();
  return promise;
}

/** enqueue puts urgent jobs after the other urgent ones, before the rest. */
function enqueue(job: Job) {
  const i = job.urgent ? queue.findIndex((j) => !j.urgent) : -1;
  queue.splice(i < 0 ? queue.length : i, 0, job);
}

/** ensureAll queues the missing PDFs of each finished translation of p. */
export function ensureAll(p: LibraryPaper) {
  for (const tr of p.translations) if (missing(tr)) void ensurePDF(p.id, tr.language);
}

/** forget drops the queued jobs of a deleted paper. */
export function forget(paperId: string) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const j = queue[i]!;
    if (j.paperId === paperId) {
      queue.splice(i, 1);
      j.resolve(undefined);
    }
  }
}

const idle = () =>
  new Promise<void>((res) =>
    "requestIdleCallback" in window ? requestIdleCallback(() => res(), { timeout: 3000 }) : setTimeout(res, 300),
  );

async function pump() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  running = job;
  makingPDF.set(new Set([...makingPDF.value, job.paperId]));
  try {
    // Background work waits for a quiet moment, to leave reading smooth.
    if (!job.urgent) await idle();
    const paper = await make(job.paperId, job.language, job.bilingual);
    if (paper) upsertPaper(paper);
    job.resolve(paper);
  } catch (err) {
    if (job.urgent) job.reject(err);
    else {
      failed.add(`${job.key}\n${job.createdAt}`);
      job.resolve(undefined);
      // A translation redone meanwhile gets its PDF when it is done.
      if (!/译文已更新/.test(errorMessage(err))) toast(`译文 PDF 生成失败：${errorMessage(err)}`, "error", 8000);
    }
  } finally {
    running = null;
    const left = new Set(makingPDF.value);
    left.delete(job.paperId);
    makingPDF.set(left);
    void pump();
  }
}

async function bytes(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`读取失败（HTTP ${r.status}）`);
  return new Uint8Array(await r.arrayBuffer());
}

/** make writes the translation into a copy of the original PDF and saves it with the paper. */
async function make(paperId: string, language: string, bilingual: boolean): Promise<LibraryPaper | undefined> {
  const p = paperById(paperId);
  const tr = p?.translations.find((t) => t.language === language);
  if (!p || !tr || tr.partial) return undefined;
  const doc = await TranslatorService.paragraphs(p.id, language);
  // Only a finished translation becomes a PDF, never one without text.
  if (!doc.complete || !doc.items.length) return undefined;
  const items = new Map(doc.items.map((s) => [s.id, s.text] as [number, string]));
  // The font chosen now, which the PDFs are recorded with.
  const font = translationFont.value;
  const fonts = await TranslatorService.prepareFonts(font);
  const [original, regular, bold, symbols] = await Promise.all([
    bytes(paperURL(p.id, p.file)),
    bytes(fontURL(fonts.regular)),
    bytes(fontURL(fonts.bold)),
    // Without it, the symbols the Chinese fonts lack get stand-ins.
    fonts.symbols ? bytes(fontURL(fonts.symbols)).catch(() => undefined) : undefined,
  ]);
  // pdf.js measured the paragraphs; its page geometry places them, and it
  // reads the links and the words they lie on, by the widths of the fonts'
  // glyphs. It gets a copy, as it takes the bytes over.
  const assets = new URL("pdfjs/", document.baseURI).href;
  const task = pdfjs.getDocument({
    data: original.slice(),
    cMapUrl: assets + "cmaps/",
    standardFontDataUrl: assets + "standard_fonts/",
    wasmUrl: assets + "wasm/",
    iccUrl: assets + "iccs/",
    enableXfa: false,
    fontExtraProperties: true,
  });
  const pages: ExportPage[] = [];
  let out: { translated: string; bilingual: string };
  try {
    const pdf = await task.promise;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      // Without its links, a page's translations go unlinked.
      const res = await pageLinksResult(page).catch(() => undefined);
      pages.push({
        transform: vp.transform,
        width: vp.width,
        height: vp.height,
        ...(res ? { links: res.links, ...(res.dropped.length ? { droppedLinks: res.dropped } : {}) } : {}),
      });
      page.cleanup();
    }
    // pdf.js stays open while the PDFs are made, to draw the pages whose
    // blocks are covered rather than have their words taken off.
    const boldStroke = boldStrokeFor(fonts as { syntheticBold?: boolean }, font);
    out = await render(
      {
        original, pages, blocks: doc.blocks, items, regular, bold, symbols, bilingual,
        ...(boldStroke ? { boldStroke } : {}),
        title: `${texPlain(p.title)}（${languageNames[language] ?? language}）`,
      },
      (n, boxes) => backdrops(pdf, n, boxes),
    );
  } finally {
    await task.destroy().catch(() => {});
  }
  return TranslatorService.saveExport(p.id, language, tr.createdAt, font, out.translated, out.bilingual);
}

/** backdrops reads the colours of a page (numbered from 1) under boxes of
 * it, in top-left page units, from the page as pdf.js draws it, as the
 * reader does (backdrop.ts): a shaded box, not white paper, under a block
 * the export covers. Null for white paper or none to be sure of. */
async function backdrops(pdf: pdfjs.PDFDocumentProxy, n: number, boxes: Rect[]): Promise<(RGB | null)[]> {
  const page = await pdf.getPage(n);
  let canvas: HTMLCanvasElement | undefined;
  try {
    const unit = page.getViewport({ scale: 1 });
    const size = pixelSize(unit.width, unit.height);
    if (!size) return boxes.map(() => null);
    const vp = page.getViewport({ scale: size.k });
    canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return boxes.map(() => null);
    await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const k = size.k;
    return boxes.map((b) => colorAt(img, { x: b.x * k, y: b.y * k, w: b.w * k, h: b.h * k }));
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
    page.cleanup();
  }
}

type Backdrops = NonNullable<ExportInput["backdrop"]>;

/** render makes the PDFs in a worker, or in the page when no worker starts.
 * backdrop reads the colours the export asks for. */
function render(inp: WorkerInput, backdrop: Backdrops): Promise<{ translated: string; bilingual: string }> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./pdfworker.ts", import.meta.url), { type: "module" });
  } catch {
    return inPage(inp, backdrop);
  }
  return new Promise((resolve, reject) => {
    let started = false;
    worker.onmessage = (e: MessageEvent<WorkerOutput>) => {
      const out = e.data;
      if ("ready" in out) {
        // The input's buffers go over to the worker, which owns them from here.
        started = true;
        const buffers = [inp.original.buffer, inp.regular.buffer, inp.bold.buffer, ...(inp.symbols ? [inp.symbols.buffer] : [])];
        worker.postMessage(inp satisfies WorkerMessage, buffers);
        return;
      }
      if ("backdrop" in out) {
        const { id, page, boxes } = out.backdrop;
        const reply = (colors: (RGB | null)[]) => worker.postMessage({ backdrop: { id, colors } } satisfies WorkerMessage);
        backdrop(page, boxes).then(reply, () => reply([]));
        return;
      }
      worker.terminate();
      if ("error" in out) reject(new Error(out.error));
      else resolve(out);
    };
    // A worker that fails to load never gets the input, which the page
    // still has.
    worker.onerror = (e) => {
      worker.terminate();
      if (started) reject(new Error(e.message || "生成 PDF 时出错"));
      else inPage(inp, backdrop).then(resolve, reject);
    };
    worker.onmessageerror = () => {
      worker.terminate();
      reject(new Error("生成 PDF 时消息传输失败"));
    };
  });
}

async function inPage(inp: WorkerInput, backdrop: Backdrops) {
  const { exportPDF, toBase64 } = await import("./pdfexport");
  const out = await exportPDF({ ...inp, backdrop });
  return { translated: toBase64(out.translated), bilingual: out.bilingual ? toBase64(out.bilingual) : "" };
}
