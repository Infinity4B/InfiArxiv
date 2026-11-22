// Makes translated PDFs off the page's thread: pdf-lib and fontkit take a
// while on a long paper, and the reader stays smooth meanwhile. The PDFs
// come back base64-encoded, ready for the Go bridge.
import type { RGB } from "./backdrop";
import type { Rect } from "./links";
import { exportPDF, toBase64, type ExportInput } from "./pdfexport";

export type WorkerInput = Omit<ExportInput, "onProgress" | "backdrop">;
/** What the worker sends: that it is ready, a page's colours it needs (the
 * page draws pages, the worker cannot), and the PDFs or an error. */
export type WorkerOutput =
  | { ready: true }
  | { backdrop: { id: number; page: number; boxes: Rect[] } }
  | { translated: string; bilingual: string }
  | { error: string };
/** What the page sends: the input, then each colour asked for. */
export type WorkerMessage = WorkerInput | { backdrop: { id: number; colors: (RGB | null)[] } };

const asked = new Map<number, (colors: (RGB | null)[]) => void>();
let lastAsk = 0;
const backdrop = (page: number, boxes: Rect[]) =>
  new Promise<(RGB | null)[]>((resolve) => {
    const id = ++lastAsk;
    asked.set(id, resolve);
    self.postMessage({ backdrop: { id, page, boxes } } satisfies WorkerOutput);
  });

self.onmessage = async (e: MessageEvent<WorkerMessage>) => {
  if ("backdrop" in e.data) {
    const { id, colors } = e.data.backdrop;
    asked.get(id)?.(colors);
    asked.delete(id);
    return;
  }
  let out: WorkerOutput;
  try {
    const pdf = await exportPDF({ ...e.data, backdrop });
    out = { translated: toBase64(pdf.translated), bilingual: pdf.bilingual ? toBase64(pdf.bilingual) : "" };
  } catch (err) {
    out = { error: err instanceof Error ? err.message : String(err) };
  }
  self.postMessage(out);
};

// Loaded: the page sends the input.
self.postMessage({ ready: true } satisfies WorkerOutput);
