// Makes translated PDFs off the page's thread: pdf-lib and fontkit take a
// while on a long paper, and the reader stays smooth meanwhile. The PDFs
// come back base64-encoded, ready for the Go bridge.
import { exportPDF, toBase64, type ExportInput } from "./pdfexport";

export type WorkerInput = Omit<ExportInput, "onProgress">;
export type WorkerOutput = { ready: true } | { translated: string; bilingual: string } | { error: string };

self.onmessage = async (e: MessageEvent<WorkerInput>) => {
  let out: WorkerOutput;
  try {
    const pdf = await exportPDF(e.data);
    out = { translated: toBase64(pdf.translated), bilingual: pdf.bilingual ? toBase64(pdf.bilingual) : "" };
  } catch (err) {
    out = { error: err instanceof Error ? err.message : String(err) };
  }
  self.postMessage(out);
};

// Loaded: the page sends the input.
self.postMessage({ ready: true } satisfies WorkerOutput);
