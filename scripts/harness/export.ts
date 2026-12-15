// Runs src/pdfexport.ts inside this repository (single pdf-lib instance)
// against a paper directory containing paper.pdf, layout.json, and
// translation.<lang>.json.
//
// Usage:
//   npm run harness:export -- <paperDir> <out.pdf> [options]
// Options:
//   --lang <tag>         Translation language tag (auto-detected if omitted)
//   --fonts <dir>        Font directory (default: <paperDir>/fonts or App Support fonts)
//   --font songti|heiti  Font family (default: songti)
//   --bilingual <path>   Also write interleaved bilingual PDF to <path>
//   --title <str>        PDF title metadata
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

// Resolve extensionless relative imports used inside src/ (e.g. "./fit" -> "./fit.ts").
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", source: "", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { HEITI_BOLD_STROKE } = await import("../../src/appearance.ts");
const { pageLinksResult } = await import("../../src/pagetext.ts");
const { exportPDF } = await import("../../src/pdfexport.ts");

function usage(): never {
  console.error(
    "Usage: npm run harness:export -- <paperDir> <out.pdf> [--lang <tag>] [--fonts <dir>] [--font songti|heiti] [--bilingual <path>] [--title <str>]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const positional: string[] = [];
let lang = "";
let fontsDir = "";
let fontFamily = "songti";
let bilingualOut = "";
let title: string | undefined;

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "-h" || a === "--help") usage();
  else if (a === "--lang") lang = args[++i] ?? usage();
  else if (a === "--fonts") fontsDir = args[++i] ?? usage();
  else if (a === "--font") fontFamily = args[++i] ?? usage();
  else if (a === "--bilingual") bilingualOut = args[++i] ?? usage();
  else if (a === "--title") title = args[++i] ?? usage();
  else if (a.startsWith("-")) {
    console.error(`Unknown option: ${a}`);
    usage();
  } else {
    positional.push(a);
  }
}

if (positional.length < 2) usage();
const paperDir = resolve(positional[0]!);
const outPath = resolve(positional[1]!);

const pdfPath = join(paperDir, "paper.pdf");
const layoutPath = join(paperDir, "layout.json");
if (!existsSync(pdfPath)) throw new Error(`Missing ${pdfPath}`);
if (!existsSync(layoutPath)) throw new Error(`Missing ${layoutPath}`);

function findTranslationFile(dir: string, requestedLang: string): { path: string; language: string } {
  if (requestedLang) {
    const p = join(dir, `translation.${requestedLang}.json`);
    if (!existsSync(p)) throw new Error(`Missing ${p}`);
    return { path: p, language: requestedLang };
  }
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("translation.") && f.endsWith(".json"))
    .sort();
  if (!files.length) throw new Error(`No translation.*.json found in ${dir}`);
  const picked = files.includes("translation.zh-Hans.json") ? "translation.zh-Hans.json" : files[0]!;
  return {
    path: join(dir, picked),
    language: picked.slice("translation.".length, -".json".length),
  };
}

const trInfo = findTranslationFile(paperDir, lang);
const layout = JSON.parse(readFileSync(layoutPath, "utf8")) as {
  version: number;
  pages: { w: number; h: number }[];
  blocks: import("../../src/mygo.ts").Block[];
};
const tr = JSON.parse(readFileSync(trInfo.path, "utf8")) as {
  language?: string;
  items?: Record<string, string>;
};
const items = new Map<number, string>();
for (const [k, v] of Object.entries(tr.items ?? {})) {
  if (typeof v === "string" && v.length > 0) items.set(Number(k), v);
}

const prefix = fontFamily === "heiti" ? "heitisc" : "songtisc";
const defaultAppFonts = join(homedir(), "Library/Application Support/InfiArxiv/fonts");
const candidateDirs = fontsDir
  ? [resolve(fontsDir)]
  : [join(paperDir, "fonts"), defaultAppFonts];

const chosenFontDir = candidateDirs.find((d) => existsSync(join(d, `${prefix}-regular.ttf`)));
if (!chosenFontDir) {
  throw new Error(
    `Could not find ${prefix}-regular.ttf in: ${candidateDirs.join(", ")}`,
  );
}

const regularPath = join(chosenFontDir, `${prefix}-regular.ttf`);
const boldPath = existsSync(join(chosenFontDir, `${prefix}-bold.ttf`))
  ? join(chosenFontDir, `${prefix}-bold.ttf`)
  : regularPath;
const symbolsPath = join(chosenFontDir, "symbols0.ttf");

const original = new Uint8Array(readFileSync(pdfPath));
const regular = new Uint8Array(readFileSync(regularPath));
const bold = new Uint8Array(readFileSync(boldPath));
const symbols = existsSync(symbolsPath) ? new Uint8Array(readFileSync(symbolsPath)) : undefined;

const t0 = performance.now();
const repoRoot = resolve(import.meta.dirname, "../..");
const pdfjsAssets = join(repoRoot, "public/pdfjs");
const assetOpts = existsSync(pdfjsAssets)
  ? {
      cMapUrl: pathToFileURL(join(pdfjsAssets, "cmaps")).href + "/",
      cMapPacked: true,
      standardFontDataUrl: pathToFileURL(join(pdfjsAssets, "standard_fonts")).href + "/",
    }
  : {};

const task = pdfjs.getDocument({
  data: original.slice(),
  verbosity: 0,
  fontExtraProperties: true,
  ...assetOpts,
});

const pages: import("../../src/pdfexport.ts").ExportPage[] = [];
let totalLinks = 0;
try {
  const doc = await task.promise;
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const res = await pageLinksResult(page as never).catch(() => undefined);
    if (res) totalLinks += res.links.length;
    pages.push({
      transform: vp.transform,
      width: vp.width,
      height: vp.height,
      ...(res ? { links: res.links, ...(res.dropped.length ? { droppedLinks: res.dropped } : {}) } : {}),
    });
    page.cleanup();
  }
} finally {
  await task.destroy().catch(() => {});
}

const out = await exportPDF({
  original,
  pages,
  blocks: layout.blocks,
  items,
  regular,
  bold,
  symbols,
  ...(fontFamily === "heiti" ? { boldStroke: HEITI_BOLD_STROKE } : {}),
  bilingual: Boolean(bilingualOut),
  title,
});

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, out.translated);
if (bilingualOut && out.bilingual) {
  const biPath = resolve(bilingualOut);
  mkdirSync(dirname(biPath), { recursive: true });
  writeFileSync(biPath, out.bilingual);
}

const elapsedMs = Math.round(performance.now() - t0);
console.log(
  JSON.stringify(
    {
      paperDir,
      language: tr.language ?? trInfo.language,
      pages: pages.length,
      blocks: layout.blocks.length,
      translatedBlocks: items.size,
      links: totalLinks,
      fontsDir: chosenFontDir,
      fontFamily,
      symbols: Boolean(symbols),
      out: outPath,
      bytes: out.translated.byteLength,
      ...(bilingualOut && out.bilingual
        ? { bilingualOut: resolve(bilingualOut), bilingualBytes: out.bilingual.byteLength }
        : {}),
      elapsedMs,
    },
    null,
    2,
  ),
);
