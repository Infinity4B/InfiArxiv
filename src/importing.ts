// What the user is told after importing PDFs, and the drags that bring them.
import type { ImportResult } from "./mygo";

export interface ImportReport {
  message: string;
  kind: "success" | "info" | "error";
  /** How long the toast stays, in milliseconds. */
  ms: number;
}

/** listed names up to max items, then how many more there are. */
function listed(items: string[], sep: string, max = 3): string {
  const shown = items.slice(0, max).join(sep);
  return items.length > max ? `${shown} 等 ${items.length} 个` : shown;
}

/**
 * importReport words how an import went in one toast: the papers that came
 * in, the PDFs that failed and why, and the files skipped for not being
 * PDFs. Null when there was nothing to import, as when the dialog was
 * cancelled.
 */
export function importReport(r: ImportResult): ImportReport | null {
  const { imported, failed, skipped } = r;
  if (!imported.length && !failed.length && !skipped.length) return null;
  const lines: string[] = [];
  if (imported.length) lines.push(`已导入 ${imported.length} 篇`);
  if (failed.length) {
    const what = listed(failed.map((f) => `${f.name}（${f.error}）`), "；");
    lines.push(imported.length || failed.length > 1 ? `${failed.length} 个导入失败：${what}` : `导入失败：${what}`);
  }
  if (skipped.length) {
    const what = listed(skipped, "、");
    lines.push(imported.length || failed.length ? `已跳过 ${skipped.length} 个非 PDF 文件：${what}` : `只能导入 PDF，已跳过：${what}`);
  }
  if (failed.length) return { message: lines.join("\n"), kind: "error", ms: 8000 };
  if (skipped.length) return { message: lines.join("\n"), kind: "info", ms: 6000 };
  return { message: lines[0]!, kind: "success", ms: 3200 };
}

/** isFileDrag reports whether a drag carries files, as from Finder, by its
 * dataTransfer's types; a paper or text dragged in the page does not. */
export function isFileDrag(types: Iterable<string> | ArrayLike<string> | null | undefined): boolean {
  return !!types && Array.from(types).includes("Files");
}

/** isOutside reports whether a point, as of a dragleave, is outside a
 * viewport of width × height: the drag has left the window. */
export function isOutside(x: number, y: number, width: number, height: number): boolean {
  return x <= 0 || y <= 0 || x >= width || y >= height;
}
