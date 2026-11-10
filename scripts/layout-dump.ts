// Prints the paragraphs found in a PDF for translation:
//   node scripts/layout-dump.ts paper.pdf [--json out.json]
import { readFileSync, writeFileSync } from "node:fs";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { analyze, type PageText } from "../src/layout.ts";

const file = process.argv[2]!;
const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
const pages: PageText[] = [];
for (let i = 1; i <= doc.numPages; i++) {
  const page = await doc.getPage(i);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  pages.push({ width: vp.width, height: vp.height, viewportTransform: vp.transform, items: tc.items.filter((x) => "str" in x) as never, styles: tc.styles as never });
}
const layout = analyze(pages);
const j = process.argv.indexOf("--json");
if (j > 0) writeFileSync(process.argv[j + 1]!, JSON.stringify(layout));
for (const b of layout.blocks) {
  console.log(`#${b.id} p${b.page} ${b.kind.padEnd(9)} [${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}] s${b.size} L${b.lines}${b.next !== undefined ? ` →#${b.next}` : ""}  ${b.text.slice(0, 110)}`);
}
const chars = layout.blocks.reduce((n, b) => n + b.text.length, 0);
const links = layout.blocks.filter((b) => b.next !== undefined).length;
console.error(`${layout.blocks.length} blocks, ${chars} chars, ${doc.numPages} pages, ${links} continued`);
