// Prints the paragraphs found in a PDF for translation:
//   node scripts/layout-dump.ts paper.pdf [--json out.json] [--bold]
// --bold prints only the blocks with bold spans, in full.
import { readFileSync, writeFileSync } from "node:fs";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { analyze, type PageText } from "../src/layout.ts";
import { pageText } from "../src/pagetext.ts";

const file = process.argv[2]!;
const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0, fontExtraProperties: true }).promise;
const pages: PageText[] = [];
for (let i = 1; i <= doc.numPages; i++) pages.push(await pageText((await doc.getPage(i)) as never));
const layout = analyze(pages);
const j = process.argv.indexOf("--json");
if (j > 0) writeFileSync(process.argv[j + 1]!, JSON.stringify(layout));
const bold = process.argv.includes("--bold");
for (const b of layout.blocks) {
  if (bold && !b.text.includes("<b>")) continue;
  const text = bold ? b.text : b.text.slice(0, 110);
  console.log(`#${b.id} p${b.page} ${b.kind.padEnd(9)} [${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}] s${b.size} L${b.lines}${b.next !== undefined ? ` →#${b.next}` : ""}  ${text}`);
}
const chars = layout.blocks.reduce((n, b) => n + b.text.length, 0);
const links = layout.blocks.filter((b) => b.next !== undefined).length;
const marked = layout.blocks.filter((b) => b.text.includes("<b>")).length;
console.error(`${layout.blocks.length} blocks, ${chars} chars, ${doc.numPages} pages, ${links} continued, ${marked} with bold`);
