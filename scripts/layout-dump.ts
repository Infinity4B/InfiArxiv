// Prints the paragraphs found in a PDF for translation:
//   node scripts/layout-dump.ts paper.pdf [--json out.json] [--bold] [--italic] [--underline] [--scripts]
// --bold, --italic, --underline and --scripts print only the blocks with
// bold, italic or underlined spans, or sub- and superscripts ($_{…}$,
// $^{…}$), in full.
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
const marks = { "--bold": "<b>", "--italic": "<i>", "--underline": "<u>", "--scripts": /\$[_^]\{/ } as const;
const only = Object.entries(marks).filter(([flag]) => process.argv.includes(flag)).map(([, m]) => m);
const has = (text: string, m: string | RegExp) => (typeof m === "string" ? text.includes(m) : m.test(text));
for (const b of layout.blocks) {
  if (only.length && !only.some((m) => has(b.text, m))) continue;
  const text = only.length ? b.text : b.text.replaceAll("\n", " ↵ ").slice(0, 110);
  console.log(`#${b.id} p${b.page} ${b.kind.padEnd(9)} [${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}] s${b.size} L${b.lines}${b.next !== undefined ? ` →#${b.next}` : ""}${b.appendix ? " [app]" : ""}  ${text}`);
}
const chars = layout.blocks.reduce((n, b) => n + b.text.length, 0);
const links = layout.blocks.filter((b) => b.next !== undefined).length;
const apps = layout.blocks.filter((b) => b.appendix).length;
const refs = layout.blocks.filter((b) => b.kind === "reference").length;
const count = (m: string | RegExp) => layout.blocks.filter((b) => has(b.text, m)).length;
console.error(
  `${layout.blocks.length} blocks (${refs} refs, ${apps} appendix), ${chars} chars, ${doc.numPages} pages, ${links} continued, ` +
    `${count(marks["--bold"])} with bold, ${count(marks["--italic"])} with italics, ${count(marks["--underline"])} with underlines, ` +
    `${count(marks["--scripts"])} with scripts`,
);
