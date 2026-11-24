// Compares two layout.json dumps (from scripts/layout-dump.ts --json) and
// prints summary deltas plus per-page block additions, removals, and edits.
//
// Usage:
//   node scripts/harness/layout-diff.ts <label> <base.json> <head.json> [baseLabel] [headLabel]
import { readFileSync } from "node:fs";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Block {
  id: number;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  lines: number;
  kind: string;
  align?: string;
  text: string;
  next?: number;
  underlines?: Rect[];
  appendix?: boolean;
}

interface Layout {
  version: number;
  pages: { w: number; h: number }[];
  blocks: Block[];
}

const [, , label = "paper", basePath, headPath, baseLabel = "base", headLabel = "head"] = process.argv;
if (!basePath || !headPath) {
  console.error("Usage: node scripts/harness/layout-diff.ts <label> <base.json> <head.json> [baseLabel] [headLabel]");
  process.exit(2);
}

const base = JSON.parse(readFileSync(basePath, "utf8")) as Layout;
const head = JSON.parse(readFileSync(headPath, "utf8")) as Layout;

function stats(l: Layout) {
  const b = l.blocks;
  const count = (m: string | RegExp) =>
    b.filter((x) => (typeof m === "string" ? x.text.includes(m) : m.test(x.text))).length;
  return {
    version: l.version,
    pages: l.pages.length,
    blocks: b.length,
    chars: b.reduce((n, x) => n + x.text.length, 0),
    refs: b.filter((x) => x.kind === "reference").length,
    appendix: b.filter((x) => x.appendix).length,
    continued: b.filter((x) => x.next !== undefined).length,
    bold: count("<b>"),
    italic: count("<i>"),
    underline: count("<u>"),
    scripts: count(/\$[_^]\{/),
  };
}

function delta(a: number, b: number): string {
  const d = b - a;
  if (d === 0) return `${a}`;
  return `${a}->${b} (${d > 0 ? `+${d}` : d})`;
}

function preview(text: string, max = 90): string {
  const s = text.replaceAll("\n", " ↵ ");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function fmtBlock(b: Block): string {
  return `#${b.id} p${b.page} ${b.kind.padEnd(9)} [${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}] s${b.size} L${b.lines}${b.next !== undefined ? ` ->#${b.next}` : ""}${b.appendix ? " [app]" : ""}  ${preview(b.text)}`;
}

function iou(a: Block, b: Block): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

function blockSignature(b: Block): string {
  return JSON.stringify([
    b.page,
    b.kind,
    Math.round(b.x * 10),
    Math.round(b.y * 10),
    Math.round(b.w * 10),
    Math.round(b.h * 10),
    b.size,
    b.lines,
    b.align ?? "",
    Boolean(b.appendix),
    b.underlines?.length ?? 0,
    b.text,
  ]);
}

function diffFields(a: Block, b: Block, baseById: Map<number, Block>, headById: Map<number, Block>): string[] {
  const diffs: string[] = [];
  if (a.kind !== b.kind) diffs.push(`kind:${a.kind}->${b.kind}`);
  if (
    Math.abs(a.x - b.x) > 0.5 ||
    Math.abs(a.y - b.y) > 0.5 ||
    Math.abs(a.w - b.w) > 0.5 ||
    Math.abs(a.h - b.h) > 0.5
  ) {
    diffs.push(
      `box:[${a.x.toFixed(0)},${a.y.toFixed(0)} ${a.w.toFixed(0)}x${a.h.toFixed(0)}]->[${b.x.toFixed(0)},${b.y.toFixed(0)} ${b.w.toFixed(0)}x${b.h.toFixed(0)}]`,
    );
  }
  if (a.size !== b.size) diffs.push(`size:${a.size}->${b.size}`);
  if (a.lines !== b.lines) diffs.push(`lines:${a.lines}->${b.lines}`);
  if ((a.align ?? "") !== (b.align ?? "")) diffs.push(`align:${a.align ?? "-"}->${b.align ?? "-"}`);
  if (Boolean(a.appendix) !== Boolean(b.appendix)) diffs.push(`appendix:${Boolean(a.appendix)}->${Boolean(b.appendix)}`);
  if ((a.underlines?.length ?? 0) !== (b.underlines?.length ?? 0)) {
    diffs.push(`underlines:${a.underlines?.length ?? 0}->${b.underlines?.length ?? 0}`);
  }
  const aNext = a.next !== undefined ? baseById.get(a.next)?.text.slice(0, 30) : undefined;
  const bNext = b.next !== undefined ? headById.get(b.next)?.text.slice(0, 30) : undefined;
  if (aNext !== bNext) {
    diffs.push(`next:${a.next ?? "none"}->${b.next ?? "none"}`);
  }
  if (a.text !== b.text) {
    diffs.push(`text:"${preview(a.text, 55)}" -> "${preview(b.text, 55)}"`);
  }
  return diffs;
}

const sb = stats(base);
const sh = stats(head);

console.log(`\n=== ${label} (${baseLabel} vs ${headLabel}) ===`);
console.log(
  `  version=${delta(sb.version, sh.version)} pages=${delta(sb.pages, sh.pages)} blocks=${delta(sb.blocks, sh.blocks)} ` +
    `chars=${delta(sb.chars, sh.chars)} refs=${delta(sb.refs, sh.refs)} appendix=${delta(sb.appendix, sh.appendix)} ` +
    `continued=${delta(sb.continued, sh.continued)}`,
);
console.log(
  `  marks: bold=${delta(sb.bold, sh.bold)} italic=${delta(sb.italic, sh.italic)} ` +
    `underline=${delta(sb.underline, sh.underline)} scripts=${delta(sb.scripts, sh.scripts)}`,
);

const baseById = new Map(base.blocks.map((b) => [b.id, b]));
const headById = new Map(head.blocks.map((b) => [b.id, b]));

const pages = new Set<number>([...base.blocks.map((b) => b.page), ...head.blocks.map((b) => b.page)]);
const sortedPages = [...pages].sort((a, b) => a - b);

let unchanged = 0;
let changed = 0;
let added = 0;
let removed = 0;

for (const page of sortedPages) {
  const bs = base.blocks.filter((b) => b.page === page);
  const hs = head.blocks.filter((b) => b.page === page);
  const usedBase = new Set<number>();
  const usedHead = new Set<number>();

  // Pass 1: exact structural/text matches on the same page.
  const headBySig = new Map<string, number[]>();
  for (let j = 0; j < hs.length; j++) {
    const sig = blockSignature(hs[j]!);
    const arr = headBySig.get(sig) ?? [];
    arr.push(j);
    headBySig.set(sig, arr);
  }
  const exactPairs: [Block, Block][] = [];
  for (let i = 0; i < bs.length; i++) {
    const sig = blockSignature(bs[i]!);
    const list = headBySig.get(sig);
    if (list && list.length > 0) {
      const j = list.shift()!;
      usedBase.add(i);
      usedHead.add(j);
      exactPairs.push([bs[i]!, hs[j]!]);
    }
  }

  const pageLines: string[] = [];
  for (const [a, b] of exactPairs) {
    const d = diffFields(a, b, baseById, headById);
    if (d.length === 0) {
      unchanged++;
    } else {
      changed++;
      pageLines.push(`  ~ #${a.id}->#${b.id} p${page} ${d.join("; ")}`);
    }
  }

  // Pass 2: greedy spatial IoU matching among remaining blocks on this page.
  const candidates: { i: number; j: number; score: number }[] = [];
  for (let i = 0; i < bs.length; i++) {
    if (usedBase.has(i)) continue;
    for (let j = 0; j < hs.length; j++) {
      if (usedHead.has(j)) continue;
      const score = iou(bs[i]!, hs[j]!);
      if (score >= 0.25) candidates.push({ i, j, score });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  for (const c of candidates) {
    if (usedBase.has(c.i) || usedHead.has(c.j)) continue;
    usedBase.add(c.i);
    usedHead.add(c.j);
    const a = bs[c.i]!;
    const b = hs[c.j]!;
    const d = diffFields(a, b, baseById, headById);
    if (d.length === 0) {
      unchanged++;
    } else {
      changed++;
      pageLines.push(`  ~ #${a.id}->#${b.id} p${page} ${d.join("; ")}`);
    }
  }

  // Remaining unmatched blocks are removals and additions.
  for (let i = 0; i < bs.length; i++) {
    if (usedBase.has(i)) continue;
    removed++;
    pageLines.push(`  - ${fmtBlock(bs[i]!)}`);
  }
  for (let j = 0; j < hs.length; j++) {
    if (usedHead.has(j)) continue;
    added++;
    pageLines.push(`  + ${fmtBlock(hs[j]!)}`);
  }

  if (pageLines.length > 0) {
    for (const line of pageLines) console.log(line);
  }
}

if (changed === 0 && added === 0 && removed === 0) {
  console.log(`  identical (${unchanged} blocks unchanged)`);
} else {
  console.log(`  summary: ${unchanged} unchanged, ${changed} changed, +${added} added, -${removed} removed`);
}
