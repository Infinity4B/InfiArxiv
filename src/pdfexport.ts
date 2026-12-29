// Exporting a translation as PDF: the original PDF with the words of each
// translated paragraph taken off its pages (strip.ts) and the translation
// set in their place as real, selectable text, in a subset of a system
// Chinese font. What else the page draws stays: a shaded box keeps its
// shading, and its rules. A bilingual PDF interleaves the original pages
// with the translated ones.
import fontkit from "@pdf-lib/fontkit";
import {
  LineJoinStyle,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  TextRenderingMode,
  type PDFContext,
  type PDFFont,
  type PDFObject,
  type PDFPage,
  clip,
  concatTransformationMatrix,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setCharacterSpacing,
  setLineJoin,
  setLineWidth,
  setStrokingColor,
  setTextRenderingMode,
  StandardFonts,
} from "pdf-lib";
import { parseHex, type RGB } from "./backdrop";
import { ANNOTATION_COLOR_META, normalizeColor, normalizeKind, type PageRect4 } from "./annotationslogic";
import { fitLeading } from "./fit";
import { mul, type Rect } from "./geom";
import { inlineRuns } from "./inline";
import { asLaidOut, footMark, isLineList, loose, splitBreakable, supDigits } from "./linebreak";
import { filterBleedLinks, linkParts, markLinks, matchParagraphLinks, toRect, type LinkState, type PageLink } from "./links";
import type { Block } from "./mygo";
import { paragraphBlocks } from "./pairing";
import { leading, pageRooms, type Box, type Room } from "./room";
import { stripText } from "./strip";

export interface ExportPage {
  /** pdf.js's viewport transform at scale 1, PDF space to top-left page space. */
  transform: number[];
  width: number;
  height: number;
  /** The page's links, with the words they lie on (pageLinks). */
  links?: PageLink[];
  /** Cross-page bleed pseudo-annotations dropped on this page, to strip in relink. */
  droppedLinks?: PageLink[];
}

export interface ExportAnnotation {
  id: string;
  kind: string;
  color: string;
  side: string;
  page: number;
  rects?: PageRect4[];
  text?: string;
  comment?: string;
}

export interface ExportInput {
  original: Uint8Array;
  pages: ExportPage[];
  blocks: Block[];
  items: Map<number, string>;
  regular: Uint8Array;
  bold: Uint8Array;
  /** A font for the symbols of formulas the others have no glyphs for,
   * with TrueType outlines: pdf-lib's subsets of CFF fonts are broken. */
  symbols?: Uint8Array;
  /** Optional outline stroke width as a fraction of font size for bold CJK
   * runs when the embedded bold face has weak visual contrast (e.g. Heiti). */
  boldStroke?: number;
  bilingual: boolean;
  title?: string;
  /** Optional original-side annotations to embed as standard PDF Highlight /
   * Underline annotations on original pages (default off). */
  annotations?: ExportAnnotation[];
  onProgress?: (done: number, total: number) => void;
  /** The colour of a page (numbered from 1) under boxes of it, in top-left
   * page units, as the page is drawn (backdrop.ts); null for white paper or
   * none to be sure of. For the blocks whose words cannot be taken off,
   * which are covered instead. Without it they are covered in white. */
  backdrop?: (page: number, boxes: Rect[]) => Promise<(RGB | null)[]>;
}

const WHITE: RGB = [255, 255, 255];
const box = (b: Block): Rect => ({ x: b.x, y: b.y, w: b.w, h: b.h });

export async function exportPDF(inp: ExportInput): Promise<{ translated: Uint8Array; bilingual?: Uint8Array }> {
  const doc = await PDFDocument.load(inp.original, { ignoreEncryption: true, updateMetadata: false });
  doc.registerFontkit(fontkit);
  const regular = new Face(await doc.embedFont(inp.regular, { subset: true }));
  const bold = new Face(await doc.embedFont(inp.bold, { subset: true }));
  // The symbols of formulas the Chinese fonts lack (⊂ ℝ ⊤ ⟨ ⟩ …).
  const symbols = inp.symbols?.length ? new Face(await doc.embedFont(inp.symbols, { subset: true })) : undefined;
  // Code (<code>…</code>) in Courier, one of the PDF's standard fonts, which
  // takes no room in the file; only where a translation has some.
  const hasCode = [...inp.items.values()].some((t) => t.includes("<code>"));
  const mono = hasCode ? { regular: new Face(await doc.embedFont(StandardFonts.Courier)), bold: new Face(await doc.embedFont(StandardFonts.CourierBold)) } : undefined;
  const byPage = new Map<number, Block[]>();
  // Every block of a page, translated or not, bounds the others' rooms.
  const allByPage = new Map<number, Block[]>();
  const byId: (Block | undefined)[] = [];
  const prev = new Map<number, number>();
  for (const b of inp.blocks) {
    byId[b.id] = b;
    if (b.next) prev.set(b.next, b.id);
    const all = allByPage.get(b.page) ?? [];
    all.push(b);
    allByPage.set(b.page, all);
    if (!inp.items.get(b.id)) continue;
    const list = byPage.get(b.page) ?? [];
    list.push(b);
    byPage.set(b.page, list);
  }
  const pages = doc.getPages();
  const pageFiltered = inp.pages.map((vp) => {
    const res = filterBleedLinks(vp.links ?? [], vp.width, vp.height);
    const dropped = [...(vp.droppedLinks ?? []), ...res.dropped];
    return { links: res.links, dropped };
  });
  // Snapshot original /Link annotations on every page before relink mutates
  // any page, so cross-page paragraph citations can clone dicts from their
  // source page regardless of iteration order.
  const origPageLinks = pages.map((p, i) => (inp.pages[i] ? linkAnnots(p, inp.pages[i]!.transform) : []));
  let done = 0;
  for (const [pageNo, blocks] of byPage) {
    const page = pages[pageNo - 1];
    const vp = inp.pages[pageNo - 1];
    if (!page || !vp) continue;
    const all = allByPage.get(pageNo) ?? blocks;
    const rooms = pageRooms(all);
    const laid = blocks.map((b) => {
      const text = asLaidOut(b.text, inp.items.get(b.id)!);
      const chainIds = paragraphBlocks(byId, prev, b.id);
      const chain = chainIds.map((id) => {
        const cb = byId[id]!;
        return { block: cb, links: pageFiltered[cb.page - 1]?.links ?? [] };
      });
      const idx = chainIds.indexOf(b.id);
      const { links, spans } = matchParagraphLinks(text, chain, idx, b.text);
      const marked = markLinks(text, spans);
      return { b, links, ...layBlock(b, rooms.get(b.id)!, marked, b.kind === "heading" ? bold : regular, bold, symbols, mono) };
    });
    // The original's words go from where the translations go: each
    // block's, and those in what a translation takes past its block that
    // are in no other block.
    let found: number[] | null;
    try {
      found = stripText(page, vp.transform, laid.map((l) => ({ area: l.cover, own: l.b, underlines: l.b.underlines })), all);
    } catch {
      found = null;
    }
    // Where none went (the page could not be read, or a block's words are
    // not text: outlines, an image), the block is covered instead, in the
    // colour of the page under it.
    const bare = laid.filter((_, i) => !found?.[i]);
    const colors = bare.length && inp.backdrop ? await inp.backdrop(pageNo, bare.map((l) => box(l.b))).catch(() => []) : [];
    const covered = new Map(bare.map((l, i) => [l, colors[i] ?? WHITE]));
    isolate(page);
    // Draw in the page's visible space, y up from its bottom left, whatever
    // its crop box and rotation.
    const ctm = mul(invert(vp.transform), [1, 0, 0, -1, 0, vp.height]);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(ctm[0]!, ctm[1]!, ctm[2]!, ctm[3]!, ctm[4]!, ctm[5]!));
    const covers: Rect[] = [];
    const placed: { link: PageLink; rect: Rect }[] = [];
    for (const l of laid) {
      const c = covered.get(l);
      if (c) page.drawRectangle({ x: l.cover.x, y: vp.height - l.cover.y - l.cover.h, width: l.cover.w, height: l.cover.h, color: rgb(c[0] / 255, c[1] / 255, c[2] / 255) });
      const set = drawBlock(page, vp.height, l.b, l, l.links, bold, inp.boldStroke);
      covers.push(l.cover);
      for (const k of set.links) if (k.link >= 0 && k.link < l.links.length) placed.push({ link: l.links[k.link]!, rect: k.rect });
    }
    page.pushOperators(setCharacterSpacing(0), popGraphicsState());
    relink(page, vp.transform, covers, placed, pageFiltered[pageNo - 1]?.dropped ?? [], origPageLinks, pageNo);
    inp.onProgress?.(++done, byPage.size);
  }
  // Clean bleed pseudo-annotations on pages with no translated blocks as well.
  for (let i = 0; i < pages.length; i++) {
    const pageNo = i + 1;
    if (byPage.has(pageNo)) continue;
    const vp = inp.pages[i];
    const dropped = pageFiltered[i]?.dropped;
    if (vp && dropped?.length) relink(pages[i]!, vp.transform, [], [], dropped, origPageLinks, pageNo);
  }
  if (inp.title) doc.setTitle(inp.title);
  const translated = await doc.save();
  if (!inp.bilingual) return { translated };

  // Original page, then its translation. Internal links go to the page of
  // their own kind: the original's to an original page, the translation's
  // to a translated one.
  const out = await PDFDocument.create();
  const orig = await PDFDocument.load(inp.original, { ignoreEncryption: true, updateMetadata: false });
  const tr = await PDFDocument.load(translated, { updateMetadata: false });
  pinDests(orig);
  pinDests(tr);
  const idx = orig.getPageIndices();
  const [a, b] = [await out.copyPages(orig, idx), await out.copyPages(tr, idx)];
  idx.forEach((i) => {
    out.addPage(a[i]!);
    out.addPage(b[i]!);
  });
  const outPages = out.getPages();
  outPages.forEach((p, k) => unpinDests(p, (j) => outPages[2 * j + (k % 2)]?.ref));
  if (inp.annotations?.length) {
    stampAnnotationsOnDoc(out, inp.pages, inp.annotations, (p) => 2 * (p - 1));
  }
  if (inp.title) out.setTitle(inp.title);
  return { translated, bilingual: await out.save() };
}

/** applyAnnotationsToPDF stamps original-side annotations as standard PDF
 * Highlight / Underline markup annotations onto an existing PDF byte buffer. */
export async function applyAnnotationsToPDF(
  pdfBytes: Uint8Array,
  pages: readonly Pick<ExportPage, "transform">[],
  annotations: readonly ExportAnnotation[],
  bilingual = false,
): Promise<Uint8Array> {
  if (!bilingual) return pdfBytes;
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
  stampAnnotationsOnDoc(doc, pages, annotations, (p) => 2 * (p - 1));
  return doc.save();
}

function stampAnnotationsOnDoc(
  doc: PDFDocument,
  pages: readonly Pick<ExportPage, "transform">[],
  annotations: readonly ExportAnnotation[],
  pageIndexForPage: (pageNo: number) => number,
) {
  const docPages = doc.getPages();
  const ctx = doc.context;
  const round3 = (n: number) => Math.round(n * 1000) / 1000;

  for (const ann of annotations) {
    if (ann.side !== "original" || !ann.rects?.length) continue;
    const vp = pages[ann.page - 1];
    const pdfPage = docPages[pageIndexForPage(ann.page)];
    if (!vp || !pdfPage) continue;

    const inv = invert(vp.transform);
    const toPDF = (x: number, y: number): [number, number] => [
      round3(inv[0]! * x + inv[2]! * y + inv[4]!),
      round3(inv[1]! * x + inv[3]! * y + inv[5]!),
    ];

    const quads: number[] = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x0, y0, x1, y1] of ann.rects) {
      if (!(x1 > x0 && y1 > y0)) continue;
      // Top-left page space has y down, so top is y0 and bottom is y1.
      // PDF QuadPoints follow top-left, top-right, bottom-left, bottom-right.
      const tl = toPDF(x0, y0);
      const tr = toPDF(x1, y0);
      const bl = toPDF(x0, y1);
      const br = toPDF(x1, y1);
      quads.push(tl[0], tl[1], tr[0], tr[1], bl[0], bl[1], br[0], br[1]);
      for (const [px, py] of [tl, tr, bl, br]) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    }
    if (!quads.length) continue;

    const kind = normalizeKind(ann.kind);
    const subtype = kind === "underline" ? PDFName.of("Underline") : PDFName.of("Highlight");
    const color = ANNOTATION_COLOR_META[normalizeColor(ann.color)].pdfRgb;
    const dict = ctx.obj({
      Type: PDFName.of("Annot"),
      Subtype: subtype,
      Rect: [round3(minX), round3(minY), round3(maxX), round3(maxY)],
      QuadPoints: quads,
      C: [color[0], color[1], color[2]],
      CA: kind === "underline" ? 1 : 0.35,
      F: 4,
      T: PDFHexString.fromText("InfiArxiv"),
    });
    const contents = (ann.comment ?? "").trim() || (ann.text ?? "").trim();
    if (contents) {
      dict.set(PDFName.of("Contents"), PDFHexString.fromText(contents));
    }
    if (ann.id) {
      dict.set(N.NM, PDFHexString.fromText(ann.id));
    }

    let annots = pdfPage.node.Annots();
    if (!annots) {
      annots = ctx.obj([]) as PDFArray;
      pdfPage.node.set(PDFName.of("Annots"), annots);
    }
    annots.push(ctx.register(dict));
  }
}

// ------------------------------------------------------------- links

const LINK = PDFName.of("Link");
const N = {
  Subtype: PDFName.of("Subtype"), Rect: PDFName.of("Rect"),
  AP: PDFName.of("AP"), QuadPoints: PDFName.of("QuadPoints"), StructParent: PDFName.of("StructParent"), NM: PDFName.of("NM"),
  Dest: PDFName.of("Dest"), A: PDFName.of("A"), S: PDFName.of("S"), D: PDFName.of("D"), GoTo: PDFName.of("GoTo"),
  Names: PDFName.of("Names"), Dests: PDFName.of("Dests"), Kids: PDFName.of("Kids"),
};

/** linkAnnots returns a page's link annotations, by their place in its
 * Annots, with their rects in top-left page units. */
function linkAnnots(page: PDFPage, t: number[]): { i: number; dict: PDFDict; rect: Rect }[] {
  const annots = page.node.Annots();
  const out: { i: number; dict: PDFDict; rect: Rect }[] = [];
  for (let i = 0; i < (annots?.size() ?? 0); i++) {
    const dict = annots!.lookup(i);
    if (!(dict instanceof PDFDict) || dict.get(N.Subtype) !== LINK) continue;
    const r = dict.lookup(N.Rect);
    if (!(r instanceof PDFArray) || r.size() !== 4) continue;
    const nums = r.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
    if (nums.some(isNaN)) continue;
    out.push({ i, dict, rect: toRect(t, nums) });
  }
  return out;
}

const centreIn = (r: Rect, c: Rect) => {
  const x = r.x + r.w / 2;
  const y = r.y + r.h / 2;
  return x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h;
};
const same = (a: Rect, b: Rect) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h) < 0.05;

/** The room, in page units, a link's box leaves on either side of its
 * words: hyperref's \pdflinkmargin. */
const LINK_MARGIN = 1;

/** buildLinkDict constructs a standard PDF /Link annotation dictionary when a
 * cross-page or synthetic link has no matching original annotation dict to clone. */
function buildLinkDict(ctx: PDFContext, link: PageLink): PDFDict | null {
  let dict: PDFDict | null = null;
  if (link.url) {
    dict = ctx.obj({
      Type: PDFName.of("Annot"),
      Subtype: LINK,
      Border: [0, 0, 0],
      A: { Type: PDFName.of("Action"), S: PDFName.of("URI"), URI: PDFString.of(link.url) },
    });
  } else if (typeof link.dest === "string") {
    dict = ctx.obj({
      Type: PDFName.of("Annot"),
      Subtype: LINK,
      Border: [0, 0, 0],
      Dest: PDFString.of(link.dest),
    });
  }
  if (!dict) return null;
  if (link.box) {
    const b = link.box;
    dict.set(PDFName.of("C"), ctx.obj(b.color.map((c) => Math.round((c / 255) * 1000) / 1000)));
    dict.set(PDFName.of("Border"), ctx.obj([0, 0, b.width]));
    const style = b.style === "dashed" ? "D" : b.style === "underline" ? "U" : "S";
    dict.set(PDFName.of("BS"), ctx.obj({ W: b.width, S: PDFName.of(style), ...(b.dash?.length ? { D: b.dash } : {}) }));
  }
  return dict;
}

/** relink takes the links off what the translations cover (plus any cross-page
 * bleed pseudo-annotations dropped on the page), and puts each link that goes
 * on words of a translation there: a copy of the original link (from this page
 * or its source page in a cross-page paragraph, or a rebuilt /Link dict), to
 * the same place, on each line of the words, with its border (/Border or /BS,
 * and /C). */
function relink(
  page: PDFPage,
  t: number[],
  covers: Rect[],
  placed: { link: PageLink; rect: Rect }[],
  dropped: readonly PageLink[],
  origPageLinks: readonly { i: number; dict: PDFDict; rect: Rect }[][],
  pageNo: number,
) {
  let annots = page.node.Annots();
  if (!annots && !placed.length) return;
  const ctx = page.doc.context;
  const links = linkAnnots(page, t);
  const inv = invert(t);
  const copies = placed.flatMap(({ link, rect: line }) => {
    const srcPage = link.page ?? pageNo;
    const srcList = origPageLinks[srcPage - 1] ?? [];
    const orig = srcList.find((l) => same(l.rect, link.rect)) ?? (srcPage !== pageNo ? links.find((l) => same(l.rect, link.rect)) : undefined);
    const d = orig ? orig.dict.clone(ctx) : buildLinkDict(ctx, link);
    if (!d) return [];
    // Clear of the words on either side, as hyperref's boxes are, so that
    // a border never runs into a narrow mark: ¹.
    const rect = { ...line, x: line.x - LINK_MARGIN, w: line.w + 2 * LINK_MARGIN };
    const [x1, y1] = [inv[0]! * rect.x + inv[2]! * rect.y + inv[4]!, inv[1]! * rect.x + inv[3]! * rect.y + inv[5]!];
    const [x2, y2] = [inv[0]! * (rect.x + rect.w) + inv[2]! * (rect.y + rect.h) + inv[4]!, inv[1]! * (rect.x + rect.w) + inv[3]! * (rect.y + rect.h) + inv[5]!];
    d.set(N.Rect, ctx.obj([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)].map((v) => Math.round(v * 1000) / 1000)));
    // What drew it, or placed it, at the original's place is gone.
    for (const k of [N.AP, N.QuadPoints, N.StructParent, N.NM]) d.delete(k);
    return [ctx.register(d)];
  });
  if (annots) {
    for (const l of [...links].reverse()) {
      if (covers.some((c) => centreIn(l.rect, c)) || dropped.some((d) => same(l.rect, d.rect))) annots.remove(l.i);
    }
  }
  if (copies.length) {
    if (!annots) {
      annots = ctx.obj([]) as PDFArray;
      page.node.set(PDFName.of("Annots"), annots);
    }
    for (const ref of copies) annots.push(ref);
  }
}

/** destsOf reads a document's named destinations: the name tree in its
 * Names, and the older Dests dictionary. */
function destsOf(doc: PDFDocument): Map<string, PDFObject> {
  const out = new Map<string, PDFObject>();
  const walk = (node: PDFDict | undefined, depth = 0) => {
    if (!node || depth > 32) return;
    const names = node.lookupMaybe(N.Names, PDFArray);
    for (let i = 0; names && i + 1 < names.size(); i += 2) {
      const key = names.lookup(i);
      if (key instanceof PDFString || key instanceof PDFHexString) out.set(key.decodeText(), names.get(i + 1));
    }
    const kids = node.lookupMaybe(N.Kids, PDFArray);
    for (let i = 0; kids && i < kids.size(); i++) walk(kids.lookupMaybe(i, PDFDict), depth + 1);
  };
  walk(doc.catalog.lookupMaybe(N.Names, PDFDict)?.lookupMaybe(N.Dests, PDFDict));
  const old = doc.catalog.lookupMaybe(N.Dests, PDFDict);
  for (const [k, v] of old?.entries() ?? []) if (!out.has(k.decodeText())) out.set(k.decodeText(), v);
  return out;
}

/** pinDests makes the internal links of a document go to its pages by
 * their index, for unpinDests to turn into the pages of another document
 * they are copied into, which has neither the document's pages nor its
 * names. */
function pinDests(doc: PDFDocument) {
  const ctx = doc.context;
  const index = new Map<PDFRef, number>(doc.getPages().map((p, i) => [p.ref, i]));
  let names: Map<string, PDFObject> | undefined;
  const explicit = (d: PDFObject | undefined): PDFArray | undefined => {
    if (d instanceof PDFRef) d = ctx.lookup(d);
    if (d instanceof PDFName || d instanceof PDFString || d instanceof PDFHexString) {
      names ??= destsOf(doc);
      d = names.get(d.decodeText());
      if (d instanceof PDFRef) d = ctx.lookup(d);
    }
    if (d instanceof PDFDict) d = d.lookup(N.D);
    return d instanceof PDFArray ? d : undefined;
  };
  for (const page of doc.getPages()) {
    for (const { dict } of linkAnnots(page, [1, 0, 0, 1, 0, 0])) {
      const action = dict.lookupMaybe(N.A, PDFDict);
      const goTo = action?.get(N.S) === N.GoTo;
      const dest = explicit(dict.get(N.Dest) ?? (goTo ? action!.get(N.D) : undefined));
      const target = dest?.get(0);
      const i = target instanceof PDFRef ? index.get(target) : undefined;
      if (!dest || i === undefined) continue;
      dict.set(N.Dest, ctx.obj([i, ...dest.asArray().slice(1)]));
      if (goTo) dict.delete(N.A);
    }
  }
}

/** unpinDests turns the page indices pinDests left in a page's links into
 * pages, by pageAt. */
function unpinDests(page: PDFPage, pageAt: (i: number) => PDFRef | undefined) {
  for (const { dict } of linkAnnots(page, [1, 0, 0, 1, 0, 0])) {
    const dest = dict.lookupMaybe(N.Dest, PDFArray);
    const i = dest?.get(0);
    if (!(i instanceof PDFNumber)) continue;
    const ref = pageAt(i.asNumber());
    if (ref) dest!.set(0, ref);
    else dict.delete(N.Dest);
  }
}

/** isolate wraps the page's own content in q … Q, so that what it leaves in
 * the graphics state does not move what is drawn after it. */
function isolate(page: PDFPage) {
  const ctx = page.doc.context;
  page.node.normalize();
  const start = ctx.register(ctx.contentStream([pushGraphicsState()]));
  const end = ctx.register(ctx.contentStream([popGraphicsState()]));
  page.node.wrapContentStreams(start, end);
}

function invert(m: number[]): number[] {
  const [a, b, c, d, e, f] = m as [number, number, number, number, number, number];
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

// ------------------------------------------------------------------ fonts

interface FontkitFont {
  hasGlyphForCodePoint(cp: number): boolean;
  glyphForCodePoint(cp: number): unknown;
  layout(text: string): { glyphs: unknown[] };
}

/** Face measures text and finds glyphs in one embedded font. */
class Face {
  private widths = new Map<string, number>();
  private fk: FontkitFont | null;
  /** The characters a standard font (Courier) can encode, which has no
   * fontkit font. */
  private chars: Set<number> | null = null;
  readonly font: PDFFont;
  constructor(font: PDFFont) {
    this.font = font;
    // The fontkit font behind pdf-lib's embedder, to ask for glyphs; a
    // standard font's embedder has an AFM font instead.
    const kit = (font as unknown as { embedder?: { font?: FontkitFont } }).embedder?.font;
    this.fk = typeof kit?.hasGlyphForCodePoint === "function" ? kit : null;
    if (!this.fk) this.chars = new Set(font.getCharacterSet());
    // Map characters to glyphs by the font's cmap alone. fontkit's shaping
    // applies the font's substitutions whatever features are asked for, and
    // Chinese fonts substitute punctuation (centred, Traditional Chinese
    // style, or the vertical forms).
    const fk = this.fk;
    if (fk) fk.layout = (text: string) => ({ glyphs: Array.from(text, (ch) => fk.glyphForCodePoint(ch.codePointAt(0)!)) });
  }
  /** width of text at size 1, without kerning. */
  width(text: string): number {
    let w = 0;
    for (const ch of text) {
      let cw = this.widths.get(ch);
      if (cw === undefined) {
        cw = this.font.widthOfTextAtSize(ch, 1);
        this.widths.set(ch, cw);
      }
      w += cw;
    }
    return w;
  }
  /** has tells whether the font has a glyph for the character ch. */
  has(ch: string): boolean {
    if (this.chars) return this.chars.has(ch.codePointAt(0)!);
    return !this.fk || this.fk.hasGlyphForCodePoint(ch.codePointAt(0)!);
  }
}

/**
 * Stand-ins for characters no face has a glyph for. The Chinese fonts lack
 * most of the symbols of formulas and the symbols face (Apple Symbols) has
 * nearly all of them, so these show mostly when there is no symbols face.
 * Each is short, to keep the formula's shape, and close in meaning: the
 * subset relations read as the order they are (⊆ as ≤, ⊂ as <), as do
 * ⪯ ⪰ ≺ ≻; ⟨ ⟩ become the Chinese angle brackets. A character with no
 * stand-in here falls back to its compatibility decomposition without
 * accents (ℝ and 𝔼 become R and E, 𝟙 becomes 1), and is dropped only when
 * that has no glyph either.
 */
const substitutes: Record<string, string> = {
  "−": "-", "⋅": "·", "∗": "*", "⋆": "*", "′": "'", "″": "''", "‖": "||", "∣": "|", "⋯": "…", "∼": "~", "≃": "~=", "≅": "~=",
  "→": "->", "←": "<-", "⇒": "=>", "⇐": "<=", "⇔": "<=>", "⟹": "=>", "⟸": "<=", "⟺": "<=>", "↦": "|->", "↔": "<->",
  "≤": "<=", "≥": ">=", "≠": "!=", "≪": "<<", "≫": ">>", "≔": ":=", "≕": "=:", "≜": "=", "≝": "=",
  "⊂": "<", "⊆": "≤", "⊊": "<", "⊃": ">", "⊇": "≥", "⊋": ">", "⪯": "≤", "⪰": "≥", "≼": "≤", "≽": "≥", "≺": "<", "≻": ">",
  "∉": "¬∈", "∌": "¬∋", "∅": "Ø", "⊤": "T", "⊥": "_|_", "∘": "o", "⟨": "〈", "⟩": "〉", "⌊": "[", "⌋": "]", "⌈": "[", "⌉": "]",
  "∀": "A", "∃": "E", "∇": "V", "∓": "-+", "⊙": "(.)", "⊕": "(+)", "⊗": "(x)", "⊖": "(-)", "ℓ": "l", "ℏ": "h",
  "ϵ": "ε", "ϕ": "φ", "ϑ": "θ", "ϱ": "ρ", "ϖ": "π", "˜": "~", "ˆ": "^", "¯": "-", "˙": ".", "​": "",
};

/** A link's marks (markLinks), never set in the PDF. */
const linkMark = /[\uE000-\uEFFF]/;
const linkMarks = /[\uE000-\uEFFF]/g;

/** The symbols of formulas: letterlike symbols, arrows, operators and
 * delimiters, and × ÷ ±. The Chinese fonts that have them draw them full
 * width, a wide space on each side ("Q ∈ ℝ"), so the symbols face sets
 * them where it has them. The punctuation Chinese sets full width, · … —
 * “ ”, stays in the text's face. */
const mathSymbol = /[×÷±\u2100-\u214F\u2190-\u21FF\u2200-\u23FF\u27C0-\u27FF\u2980-\u2AFF]/;

/**
 * inFaces splits text into stretches, each in the face that has its
 * glyphs: own, the text's face, then alt, if given (the text's own face,
 * for code set in Courier), or symbols, which goes first for the symbols of
 * formulas. A character none has goes to its stand-in (substitutes, or its
 * decomposition) where they have that, or is dropped. Spaces stay in own.
 */
export function inFaces<F extends Metrics>(text: string, own: F, symbols?: F, alt?: F): { text: string; face: F }[] {
  const out: { text: string; face: F }[] = [];
  const put = (t: string, face: F) => {
    const last = out[out.length - 1];
    if (last?.face === face) last.text += t;
    else out.push({ text: t, face });
  };
  const faceOf = (ch: string): F | undefined => {
    if (ch === " ") return own;
    if (symbols && mathSymbol.test(ch) && symbols.has(ch)) return symbols;
    return own.has(ch) ? own : alt?.has(ch) ? alt : symbols?.has(ch) ? symbols : undefined;
  };
  for (const ch of text) {
    if (linkMark.test(ch)) continue;
    const f = faceOf(ch);
    if (f) {
      put(ch, f);
      continue;
    }
    const stand = substitutes[ch] ?? ch.normalize("NFKD").replace(/\p{M}/gu, "");
    if (stand === ch) continue;
    const parts = [...stand].map((c) => [c, faceOf(c)] as const);
    if (parts.every(([, pf]) => pf)) for (const [c, pf] of parts) put(c, pf!);
  }
  return out;
}

// ------------------------------------------------------------- the text

type Script = 0 | 1 | -1; // normal, superscript, subscript

interface Run {
  text: string;
  script: Script;
  /** A script within the script: the i of K_{S_i}. Scripts nested deeper
   * stay at this level. */
  inner?: Script;
  /** Set in bold (<b>…</b> in the translation, \mathbf in a formula). */
  bold?: boolean;
  /** Set in italics (<i>…</i>). */
  italic?: boolean;
  /** Underlined (<u>…</u>). */
  underline?: boolean;
  /** Code (<code>…</code>), in a monospaced font. */
  code?: boolean;
  /** Its colour, "#rrggbb" (<c=#rrggbb>…</c>), if not the ink's. */
  color?: string;
  /** In the link of this index (markLinks). */
  link?: number;
}

const greek: Record<string, string> = Object.assign(Object.create(null), {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  vartheta: "ϑ", iota: "ι", kappa: "κ", varkappa: "ϰ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", omicron: "ο", pi: "π",
  varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ",
  chi: "χ", psi: "ψ", omega: "ω", digamma: "ϝ", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  varGamma: "Γ", varDelta: "Δ", varTheta: "Θ", varLambda: "Λ", varXi: "Ξ", varPi: "Π", varSigma: "Σ",
  varUpsilon: "Υ", varPhi: "Φ", varPsi: "Ψ", varOmega: "Ω",
});
const symbols: Record<string, string> = Object.assign(Object.create(null), {
  // Relations.
  le: "≤", leq: "≤", ge: "≥", geq: "≥", leqslant: "⩽", geqslant: "⩾", leqq: "≦", geqq: "≧", ll: "≪", gg: "≫",
  lll: "⋘", ggg: "⋙", ne: "≠", neq: "≠", approx: "≈", approxeq: "≊", sim: "∼", simeq: "≃", cong: "≅",
  equiv: "≡", propto: "∝", varpropto: "∝", asymp: "≍", doteq: "≐", triangleq: "≜", coloneqq: "≔", coloneq: "≔",
  Coloneqq: "⩴", eqqcolon: "≕", eqcolon: "≕", defeq: "≝", prec: "≺", succ: "≻", preceq: "⪯", succeq: "⪰",
  preccurlyeq: "≼", succcurlyeq: "≽", precsim: "≾", succsim: "≿", lesssim: "≲", gtrsim: "≳", lessapprox: "⪅",
  gtrapprox: "⪆", lessgtr: "≶", gtrless: "≷", nless: "≮", ngtr: "≯", nleq: "≰", ngeq: "≱", nsim: "≁",
  in: "∈", ni: "∋", owns: "∋", notin: "∉", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇",
  subsetneq: "⊊", supsetneq: "⊋", nsubseteq: "⊈", nsupseteq: "⊉", sqsubset: "⊏", sqsupset: "⊐",
  sqsubseteq: "⊑", sqsupseteq: "⊒", perp: "⊥", parallel: "∥", nparallel: "∦", mid: "|", nmid: "∤",
  vdash: "⊢", dashv: "⊣", models: "⊨", vDash: "⊨", Vdash: "⊩", bowtie: "⋈", lhd: "⊲", rhd: "⊳",
  unlhd: "⊴", unrhd: "⊵", triangleleft: "◁", triangleright: "▷", smile: "⌣", frown: "⌢",
  // Operators.
  pm: "±", mp: "∓", times: "×", div: "÷", cdot: "⋅", ast: "∗", star: "⋆", circ: "∘", bullet: "•",
  oplus: "⊕", ominus: "⊖", otimes: "⊗", oslash: "⊘", odot: "⊙", cup: "∪", cap: "∩", sqcup: "⊔",
  sqcap: "⊓", uplus: "⊎", setminus: "∖", smallsetminus: "∖", backslash: "\\", wedge: "∧", land: "∧",
  vee: "∨", lor: "∨", dagger: "†", ddagger: "‡", dag: "†", ddag: "‡", amalg: "⨿", wr: "≀", diamond: "⋄",
  bigcirc: "◯", ltimes: "⋉", rtimes: "⋊", cdotp: "⋅", centerdot: "⋅",
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮", bigcup: "⋃", bigcap: "⋂",
  bigoplus: "⨁", bigotimes: "⨂", bigodot: "⨀", biguplus: "⨄", bigsqcup: "⨆", bigvee: "⋁", bigwedge: "⋀",
  // Arrows.
  to: "→", rightarrow: "→", leftarrow: "←", gets: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐",
  Leftrightarrow: "⇔", implies: "⟹", impliedby: "⟸", iff: "⟺", longrightarrow: "⟶", longleftarrow: "⟵",
  longleftrightarrow: "⟷", Longrightarrow: "⟹", Longleftarrow: "⟸", Longleftrightarrow: "⟺", mapsto: "↦",
  longmapsto: "⟼", hookrightarrow: "↪", hookleftarrow: "↩", uparrow: "↑", downarrow: "↓", updownarrow: "↕",
  Uparrow: "⇑", Downarrow: "⇓", nearrow: "↗", searrow: "↘", swarrow: "↙", nwarrow: "↖", leadsto: "⇝",
  rightharpoonup: "⇀", leftharpoonup: "↼", rightleftharpoons: "⇌", twoheadrightarrow: "↠", rightrightarrows: "⇉",
  // Letters and signs.
  infty: "∞", partial: "∂", nabla: "∇", forall: "∀", exists: "∃", nexists: "∄", emptyset: "∅", varnothing: "∅",
  neg: "¬", lnot: "¬", top: "⊤", bot: "⊥", ell: "ℓ", hbar: "ℏ", hslash: "ℏ", imath: "ı", jmath: "ȷ", Re: "ℜ",
  Im: "ℑ", wp: "℘", aleph: "ℵ", beth: "ℶ", angle: "∠", measuredangle: "∡", triangle: "△", square: "□", Box: "□",
  Diamond: "◇", blacksquare: "■", checkmark: "✓", prime: "′", backprime: "‵", sharp: "♯", flat: "♭",
  natural: "♮", clubsuit: "♣", diamondsuit: "♢", heartsuit: "♡", spadesuit: "♠", surd: "√", degree: "°",
  S: "§", P: "¶", copyright: "©", pounds: "£", colon: ":",
  ldots: "…", dots: "…", dotsc: "…", dotso: "…", cdots: "⋯", dotsb: "⋯", dotsm: "⋯", dotsi: "⋯", vdots: "⋮", ddots: "⋱",
  // Delimiters.
  vert: "|", lvert: "|", rvert: "|", Vert: "‖", lVert: "‖", rVert: "‖", "|": "‖", langle: "⟨", rangle: "⟩",
  lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", lbrace: "{", rbrace: "}", lbrack: "[", rbrack: "]",
  // Escapes and spaces.
  "%": "%", "#": "#", "&": "&", _: "_", "{": "{", "}": "}", $: "$", "\\": " ",
  quad: " ", qquad: "  ", ",": " ", ";": " ", ":": " ", ">": " ", " ": " ", "!": "", "/": "", "-": "",
  thinspace: " ", medspace: " ", thickspace: " ", enspace: " ", enskip: " ", negthinspace: "", negmedspace: "",
});
/** Operators set as their names. */
const named = new Set([
  "log", "ln", "lg", "exp", "max", "min", "arg", "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh",
  "coth", "arcsin", "arccos", "arctan", "lim", "liminf", "limsup", "det", "dim", "ker", "deg", "gcd", "hom", "sup",
  "inf", "Pr", "softmax", "argmax", "argmin", "sigmoid", "tr", "Tr", "diag", "rank", "sgn", "sign", "poly",
  "polylog", "Var", "Cov", "KL", "ReLU", "erf",
]);
named.forEach((n) => (symbols[n] = n));
symbols.bmod = "mod";
/** \not before these. */
const negated: Record<string, string> = Object.assign(Object.create(null), {
  in: "∉", ni: "∌", "=": "≠", "<": "≮", ">": "≯", le: "≰", leq: "≰", ge: "≱", geq: "≱", subset: "⊄", supset: "⊅",
  subseteq: "⊈", supseteq: "⊉", equiv: "≢", sim: "≁", approx: "≉", mid: "∤", parallel: "∦", exists: "∄",
});
/** Commands without a mark of their own: sizes and styles of the text
 * after them. \left and \right leave their delimiter. */
const dropped = new Set([
  "left", "right", "middle", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "biggl", "biggr",
  "Biggl", "Biggr", "bigm", "Bigm", "displaystyle", "textstyle", "scriptstyle", "scriptscriptstyle", "limits",
  "nolimits", "displaylimits", "nonumber", "notag", "allowbreak", "nobreak", "relax", "strut", "mathstrut", "rm",
  "bf", "it", "sf", "tt", "cal", "boldmath", "unboldmath", "mathord", "mathbin", "mathrel", "mathpunct", "mathopen",
  "mathclose", "mathinner", "small", "footnotesize", "scriptsize", "tiny", "normalsize", "large", "Large",
]);
/** Commands whose argument is not set: \hspace{1em} stands for a space. */
const consumed: Record<string, string> = Object.assign(Object.create(null), { label: "", hspace: " ", vspace: "", phantom: "", hphantom: "", vphantom: "", color: "", begin: "", end: "", tag: "" });
/** Commands that set their argument as it is. */
const wrappers = new Set([
  "text", "textrm", "textnormal", "textup", "textsf", "texttt", "textit", "textsl", "textsc", "emph", "mbox", "hbox",
  "mathrm", "mathit", "mathsf", "mathtt", "mathcal", "mathscr", "mathfrak", "mathnormal", "mathop", "operatorname",
  "underline", "underbrace", "overbrace", "boxed", "fbox", "substack", "smash", "cancel", "ensuremath",
]);
/** Commands with a starred form: \operatorname*{argmax}. */
const starred = new Set(["operatorname", "hspace", "vspace", "tag"]);
const bolds = new Set(["textbf", "mathbf", "boldsymbol", "bm", "pmb", "mathbfit"]);
const doubleStruck = new Set(["mathbb", "Bbb", "mathds", "mathbbm"]);
/** Accents, by the mark set after a base they do not compose with, and
 * the combining mark that composes them (ŷ). */
const accents: Record<string, [string, string?]> = Object.assign(Object.create(null), {
  hat: ["ˆ", "̂"], widehat: ["ˆ", "̂"], tilde: ["˜", "̃"], widetilde: ["˜", "̃"],
  bar: ["¯", "̄"], overline: ["¯", "̄"], vec: ["→"], overrightarrow: ["→"], overleftarrow: ["←"],
  dot: ["˙", "̇"], ddot: ["¨", "̈"], check: ["ˇ", "̌"], widecheck: ["ˇ", "̌"],
  breve: ["˘", "̆"], acute: ["´", "́"], grave: ["`", "̀"], mathring: ["˚", "̊"],
});
const struck: Record<string, string> = { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" };
/** toStruck turns letters and digits into their double-struck forms. */
const toStruck = (s: string) =>
  s.replace(/[A-Za-z0-9]/g, (c) => {
    const n = c.charCodeAt(0);
    if (struck[c]) return struck[c]!;
    if (n <= 57) return String.fromCodePoint(0x1d7d8 + n - 48);
    return String.fromCodePoint(n <= 90 ? 0x1d538 + n - 65 : 0x1d552 + n - 97);
  });

/**
 * latex turns a formula into runs of text, superscript and subscript, and
 * a script within a script: enough for the inline math of translated
 * prose, not a typesetter. A command it does not know sets nothing, as
 * spelling its name out would put a word in the formula that is not there;
 * a {…} after it is set as a group, which shows the argument of the
 * commands that take one (\mathscr{A} as A).
 */
export function latex(src: string): Run[] {
  let i = 0;
  type Path = Script[];
  const add = (to: Run[], r: Run) => {
    if (!r.text) return;
    const last = to[to.length - 1];
    if (last && last.script === r.script && last.inner === r.inner && !!last.bold === !!r.bold) last.text += r.text;
    else to.push({ ...r });
  };
  const run = (text: string, path: Path): Run => {
    const r: Run = { text, script: path[0] ?? 0 };
    if (path.length > 1) r.inner = path[1];
    return r;
  };
  const one = (text: string, path: Path): Run[] => (text ? [run(text, path)] : []);
  const textOf = (rs: Run[]) => rs.map((r) => r.text).join("");
  const skipSpaces = () => {
    while (src[i] === " ") i++;
  };
  // seq reads up to the end of the group it is in, or of the formula.
  const seq = (path: Path): Run[] => {
    const rs: Run[] = [];
    while (i < src.length && src[i] !== "}") {
      const c = src[i]!;
      if (c === "^" || c === "_") {
        i++;
        arg([...path, c === "^" ? 1 : -1]).forEach((r) => add(rs, r));
      } else if (c === "\\") command(path).forEach((r) => add(rs, r));
      else if (c === "{") group(path).forEach((r) => add(rs, r));
      else {
        add(rs, run(c === "~" ? " " : c, path));
        i++;
      }
    }
    return rs;
  };
  const group = (path: Path): Run[] => {
    i++;
    const rs = seq(path);
    if (src[i] === "}") i++;
    return rs;
  };
  // arg reads one argument: {…}, a command or a character.
  const arg = (path: Path): Run[] => {
    skipSpaces();
    if (i >= src.length || src[i] === "}") return [];
    if (src[i] === "{") return group(path);
    if (src[i] === "\\") return command(path);
    const ch = String.fromCodePoint(src.codePointAt(i)!);
    i += ch.length;
    return one(ch, path);
  };
  // optional reads [ … ] if there is one, as plain text.
  const optional = (): string => {
    skipSpaces();
    const end = src[i] === "[" ? src.indexOf("]", i) : -1;
    if (end < 0) return "";
    const text = textOf(latex(src.slice(i + 1, end)));
    i = end + 1;
    return text;
  };
  const command = (path: Path): Run[] => {
    const m = /^\\([A-Za-z]+|.)?/.exec(src.slice(i))!;
    i += m[0].length;
    const name = m[1] ?? "";
    if (starred.has(name) && src[i] === "*") i++;
    if (greek[name]) return one(greek[name]!, path);
    if (symbols[name] !== undefined) return one(symbols[name]!, path);
    if (dropped.has(name)) {
      if (src[i] === "." && (name === "left" || name === "right" || name === "middle")) i++;
      return [];
    }
    if (consumed[name] !== undefined) {
      arg(path);
      return one(consumed[name]!, path);
    }
    if (wrappers.has(name)) return arg(path);
    if (bolds.has(name)) return arg(path).map((r) => ({ ...r, bold: true }));
    if (doubleStruck.has(name)) return arg(path).map((r) => ({ ...r, text: toStruck(r.text) }));
    if (name === "textcolor" || name === "colorbox") {
      arg(path);
      return arg(path);
    }
    const accent = accents[name];
    if (accent) {
      const base = arg(path);
      const text = textOf(base);
      const composed = accent[1] && base.length === 1 ? (text + accent[1]).normalize("NFC") : "";
      if ([...composed].length === 1) return one(composed, path);
      const wrapped = [...text].length > 1 ? [...one("(", path), ...base, ...one(")", path)] : base;
      return [...wrapped, ...one(accent[0], [...path, 1])];
    }
    if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") {
      const wrap = (rs: Run[]) => ([...textOf(rs)].length > 1 ? [...one("(", path), ...rs, ...one(")", path)] : rs);
      const a = wrap(arg(path));
      const b = wrap(arg(path));
      return [...a, ...one("/", path), ...b];
    }
    if (name === "binom" || name === "dbinom" || name === "tbinom") {
      const a = arg(path);
      const b = arg(path);
      return [...one("C(", path), ...a, ...one(",", path), ...b, ...one(")", path)];
    }
    if (name === "sqrt") {
      // The index of a root before it, raised: ³√x.
      const index = one(optional(), [...path, 1]);
      const a = arg(path);
      const body = [...textOf(a)].length > 1 ? [...one("√(", path), ...a, ...one(")", path)] : [...one("√", path), ...a];
      return [...index, ...body];
    }
    if (name === "overset" || name === "stackrel" || name === "underset") {
      const over = arg([...path, name === "underset" ? -1 : 1]);
      return [...arg(path), ...over];
    }
    if (name === "pmod") return [...one(" (mod ", path), ...arg(path), ...one(")", path)];
    if (name === "not") {
      skipSpaces();
      const n = /^\\([A-Za-z]+)|^./.exec(src.slice(i));
      const neg = n ? negated[n[1] ?? n[0]] : undefined;
      if (n && neg) {
        i += n[0].length;
        return one(neg, path);
      }
      return [];
    }
    return [];
  };
  const runs: Run[] = [];
  while (i < src.length) {
    seq([]).forEach((r) => add(runs, r));
    if (src[i] === "}") i++; // a brace closing nothing
  }
  return runs;
}

/** runsOf splits a translation into text and inline math, in bold where
 * it marks <b>…</b>, in italics where it marks <i>…</i>, underlined where
 * it marks <u>…</u>, as code where it marks <code>…</code> (which has no
 * math), in a colour where it marks <c=#rrggbb>…</c>, and in a link where
 * markLinks marked one. */
export function runsOf(text: string): Run[] {
  const out: Run[] = [];
  const re = /\$([^$\n]{1,400}?)\$/g;
  const state: LinkState = {};
  const add = (r: Run) => {
    const prev = out[out.length - 1];
    if (
      prev && prev.script === r.script && prev.inner === r.inner && !!prev.bold === !!r.bold && !!prev.italic === !!r.italic &&
      !!prev.underline === !!r.underline && !!prev.code === !!r.code && prev.color === r.color && prev.link === r.link
    ) prev.text += r.text;
    else out.push({ ...r });
  };
  for (const { text: part, bold, italic, underline, code, color } of inlineRuns(text)) {
    const under = { ...(underline ? { underline } : {}), ...(code ? { code } : {}), ...(color ? { color } : {}) };
    const words = (t: string) => {
      for (const p of linkParts(t, state)) add({ text: p.text, script: 0, bold, italic, ...under, ...(p.link !== undefined ? { link: p.link } : {}) });
    };
    if (code) {
      words(part);
      continue;
    }
    let last = 0;
    for (let m = re.exec(part); m; m = re.exec(part)) {
      words(part.slice(last, m.index));
      // A formula is in the link it starts in; the marks in it move on
      // where the next words are.
      const link = state.link !== undefined ? { link: state.link } : {};
      linkParts(m[1]!, state);
      for (const r of latex(m[1]!.replace(linkMarks, ""))) add({ ...r, bold: bold || !!r.bold, italic, ...under, ...link });
      last = m.index + m[0].length;
    }
    words(part.slice(last));
  }
  return out.filter((r) => r.text);
}

// ----------------------------------------------------------- line breaks

/** Metrics measures text and finds glyphs in one font: Face, or a
 * stand-in in tests. */
export interface Metrics {
  width(text: string): number;
  has(ch: string): boolean;
}

interface Atom<F extends Metrics = Face> {
  text: string;
  script: Script;
  /** The script within the script (Run). */
  inner?: Script;
  face: F;
  space: boolean;
  /** Set slanted, as italics. */
  italic?: boolean;
  /** Underlined. */
  underline?: boolean;
  /** Its colour, "#rrggbb", if not the ink's. */
  color?: string;
  /** Width at size 1. */
  w: number;
  /** In the link of this index (markLinks). */
  link?: number;
  /** No line may break before this atom: it is closing punctuation, follows
   * opening punctuation or a leading superscript marker, or goes on a word
   * across a change of script or face (H, then the subscript 2). */
  glue?: boolean;
  /** A line break of the text: the line ends here. */
  hard?: boolean;
  /** It goes on a URL or an e-mail after a /, . or @, where a line may
   * break: not glued to the atom before it. */
  allowBreak?: boolean;
}

const cjk = /[⺀-鿿豈-﫿　-〿＀-￯]/;
const noStart = /^[，。、；：？！）」』”’》〉】%,.;:!?)\]}·…—～]/;
const noEnd = /[（「『“‘《〈【(\[{]$/;
/** The size of a script, and of a script within it. */
const scale = (s: Script, inner?: Script) => (s === 0 ? 1 : inner ? 0.55 : 0.7);
/** How far a script is raised, at size 1: a script within a script from
 * that script's baseline. */
const rise = (s: Script, inner?: Script) => (s === 1 ? 0.36 : s === -1 ? -0.14 : 0) + (inner === 1 ? 0.22 : inner === -1 ? -0.1 : 0);

/** atomsOf breaks runs into what a line may break between, in face, or
 * in bold for bold runs, in mono (Courier) for code, falling back to the
 * text's face where Courier has no glyph, slanted for italic ones,
 * underlined for underlined ones and in their colours. What their font has
 * no glyph for is set in symbols, when it has the glyph: each atom is in
 * the face that draws it, which measures it. It keeps the Chinese rules
 * for line breaks, no closing punctuation at the start of a line and no
 * opening one at its end, by gluing atoms to the one before them, whatever
 * their script and face; it glues a marker to the item it opens, and lets
 * URLs and e-mails break after a /, . or @ (splitBreakable). A line break
 * in the text (a line list's, layout.ts) is an atom of its own, hard. */
export function atomsOf<F extends Metrics>(runs: Run[], face: F, bold: F, symbols?: F, mono?: { regular: F; bold: F }): Atom<F>[] {
  const atoms: Atom<F>[] = [];
  for (const r of runs) {
    const text = r.bold ? bold : face;
    const own = r.code && mono ? (r.bold ? mono.bold : mono.regular) : text;
    const alt = own === text ? undefined : text;
    r.text.split("\n").forEach((line, n) => {
      if (n) atoms.push({ text: "\n", script: 0, face: own, space: false, hard: true, w: 0 });
      if (!line) return;
      for (const { text, face: f } of inFaces(line.replace(/\s+/g, " "), own, symbols, alt)) {
        for (const [t] of text.matchAll(/ +|[⺀-鿿豈-﫿　-〿＀-￯]|[^ ⺀-鿿豈-﫿　-〿＀-￯]+/g)) {
          for (const { text: c, allowBreak } of t.startsWith(" ") || cjk.test(t) ? [{ text: t }] : splitBreakable(t)) {
            atoms.push({
              text: c, script: r.script, ...(r.inner ? { inner: r.inner } : {}), face: f, space: t.startsWith(" "), italic: !!r.italic,
              ...(r.underline ? { underline: true } : {}), ...(r.color ? { color: r.color } : {}), ...(allowBreak ? { allowBreak } : {}),
              w: f.width(c) * scale(r.script, r.inner), ...(r.link !== undefined ? { link: r.link } : {}),
            });
          }
        }
      }
    });
  }
  let prev = -1; // the last atom of the line that is not a space
  atoms.forEach((a, i) => {
    if (a.hard) return void (prev = -1);
    if (a.space) return;
    const p = atoms[prev];
    if (p) {
      const next = prev === i - 1;
      const before = atoms[prev - 1];
      const first = !before || !!before.hard;
      const sup = p.script === 1 || supDigits.test(p.text);
      // A marker holds on to the item it opens, at the start of a line or
      // after a space: ³滑铁卢大学, $^{3}$ 滑铁卢大学, ∗共同第一作者, but a ∗ b
      // in a line may break.
      const mark = (first || before.space || noEnd.test(before.text)) && (sup || footMark.test(p.text)) && (next || sup || first);
      // With the spaces between them, which would let the line break there.
      if (noStart.test(a.text) || noEnd.test(p.text) || mark) for (let k = prev + 1; k <= i; k++) atoms[k]!.glue = true;
      // A sub- or superscript holds on to what it is set on: 问题¹.
      else if (next && (a.script !== 0 || supDigits.test(a.text))) a.glue = true;
      // Within one run, a word is one atom already, but for the cuts in
      // URLs and e-mails.
      else if (next && !a.allowBreak && !cjk.test(p.text.slice(-1)) && !cjk.test(a.text[0]!)) a.glue = true;
    }
    prev = i;
  });
  return atoms;
}

interface Line<F extends Metrics = Face> {
  atoms: Atom<F>[];
  w: number;
}

/** breakLines fills lines up to max wide, breaking only before atoms that
 * are not glued to the one before them, and at the text's own line breaks.
 * A glued chain wider than a line is broken where it has to be. */
export function breakLines<F extends Metrics>(atoms: Atom<F>[], max: number): Line<F>[] {
  const lines: Line<F>[] = [];
  let cur: Line<F> = { atoms: [], w: 0 };
  const flush = () => {
    while (cur.atoms.length && cur.atoms[cur.atoms.length - 1]!.space) cur.w -= cur.atoms.pop()!.w;
    if (cur.atoms.length) lines.push(cur);
    cur = { atoms: [], w: 0 };
  };
  const put = (a: Atom<F>) => {
    if (a.space && !cur.atoms.length) return;
    cur.atoms.push(a);
    cur.w += a.w;
  };
  for (let i = 0; i < atoms.length; ) {
    if (atoms[i]!.hard) {
      flush();
      i++;
      continue;
    }
    // The chain: this atom and those glued to it.
    let j = i + 1;
    while (atoms[j]?.glue) j++;
    const chain = atoms.slice(i, j);
    i = j;
    const w = chain.reduce((s, a) => s + a.w, 0);
    if (cur.w + w > max && cur.atoms.length) flush();
    if (w <= max) chain.forEach(put);
    // Wider than a line: break inside it, as if nothing were glued.
    else for (const a of chain) {
      if (cur.w + a.w > max && cur.atoms.length) flush();
      put(a);
    }
  }
  flush();
  return lines;
}

// ------------------------------------------------------------ drawing

const PAD = 0.5;
const MIN_SCALE = 0.5;
/** The slant of italics: Chinese fonts have none, so the glyphs are
 * sheared, as WebKit does in the translation view. */
const SLANT = degrees(12);
const ink = rgb(0.08, 0.08, 0.08);
/** The words of a link the original draws no box around (hyperref's
 * colorlinks, which colour the words instead), in the blue the reader sets
 * them in (.tr-link); a link with a box is in ink, its box drawn by the
 * copy of the original link (relink). */
const linkInk = rgb(0x1d / 255, 0x4f / 255, 0x91 / 255);
/** Where a line's baseline is, below its top, in ems of the text, in the
 * line's height: lineH, at size. */
const baseline = (lineH: number, size: number) => (lineH - size) / 2 + size * 0.86;
/** An underline's centre below the baseline, and its thickness, in ems:
 * as LaTeX sets them (\underline, ulem), about 0.2em down and 0.04em
 * thick; and as the reader does (.tr-block u). */
const UNDER_OFFSET = 0.2;
const UNDER_WIDTH = 0.05;

interface SetBlock<F extends Metrics = Face> {
  size: number;
  lines: Line<F>[];
  /** The line height, in page units. */
  lineH: number;
  /** The height of the lines. */
  h: number;
  /** It is too tall for its room even at the smallest size. */
  over: boolean;
}

/** setBlock finds the largest size, up to the original's, at which atoms
 * fit a block's room, as the reader does (fitLeading), in the block's line
 * height or, if that is too tall at full size, its tighter one. */
export function setBlock<F extends Metrics>(atoms: Atom<F>[], b: Box, room: Room): SetBlock<F> {
  const lead = leading(b);
  const maxW = Math.max(1, room.w - 2 * PAD);
  const layout = (s: number, tight: boolean) => {
    const size = b.size * s;
    const lineH = size * (tight ? lead.tight : lead.normal);
    const lines = breakLines(atoms.map((a) => ({ ...a, w: a.w * size })), maxW);
    return { size, lines, lineH, h: lines.length * lineH };
  };
  const { scale, tight, over } = fitLeading((s, t) => ({ tall: layout(s, t).h > room.h + 0.5, wide: false }), MIN_SCALE, 7);
  return { ...layout(scale, tight), over };
}

/** linkRects finds where the links of set lines are: a rect for each
 * stretch of a link on a line, from the top of the line to its bottom, in
 * top-left page units. x0 is where the lines start, tc the spacing added
 * after each character of a line (see drawBlock), and dx how far a line
 * is set in from x0 (lineOffsets). */
export function linkRects<F extends Metrics>(
  set: SetBlock<F>, x0: number, y0: number, tc: (line: number) => number, dx: (line: number) => number = () => 0,
): { link: number; rect: Rect }[] {
  const out: { link: number; rect: Rect }[] = [];
  set.lines.forEach((line, n) => {
    const c = tc(n);
    let x = x0 + dx(n);
    let prev: number | undefined;
    for (const a of line.atoms) {
      const len = [...a.text].length;
      const w = a.w + c * Math.max(0, len - 1);
      const last = out[out.length - 1];
      if (a.link !== undefined && a.link === prev && last) last.rect.w = x + w - last.rect.x;
      else if (a.link !== undefined) out.push({ link: a.link, rect: { x, y: y0 + n * set.lineH, w, h: set.lineH } });
      prev = a.link;
      x += a.w + c * len;
    }
  });
  return out;
}

/** underlineRects finds where the underlines of set lines go: a thin rect
 * for each stretch of underlined atoms on a line, from the start of its
 * first glyph to the end of its last, under the baseline (UNDER_OFFSET,
 * UNDER_WIDTH), in top-left page units. A space at a stretch's edge is
 * left out. x0, y0, tc and dx are as linkRects takes them. */
export function underlineRects<F extends Metrics>(
  set: SetBlock<F>, x0: number, y0: number, tc: (line: number) => number, dx: (line: number) => number = () => 0,
): Rect[] {
  const out: Rect[] = [];
  const { size, lineH } = set;
  set.lines.forEach((line, n) => {
    const c = tc(n);
    const y = y0 + n * lineH + baseline(lineH, size) + (UNDER_OFFSET - UNDER_WIDTH / 2) * size;
    let x = x0 + dx(n);
    let cur: Rect | undefined;
    for (const a of line.atoms) {
      const len = [...a.text].length;
      if (a.underline && !a.space) {
        const end = x + a.w + c * Math.max(0, len - 1);
        if (cur) cur.w = end - cur.x;
        else out.push((cur = { x, y, w: end - x, h: UNDER_WIDTH * size }));
      } else if (!a.underline) cur = undefined;
      x += a.w + c * len;
    }
  });
  return out;
}

/** A block's translation set in its room (layBlock). */
interface Laid {
  set: SetBlock<Face>;
  /** What the translation takes of the page: the original paragraph and
   * what the translation takes past it, in top-left page units. */
  cover: Rect;
  room: Room;
}

/** layBlock sets a block's translation in face, its bold spans in bold, in
 * its room, and tells what of the page it takes: no more of its room than
 * it needs, which may hold what is not a block, and what overflowing text
 * takes below that. A table's cell never takes more than its room, even
 * overflowing: below it is the next row (drawBlock cuts it off there). */
function layBlock(b: Block, room: Room, text: string, face: Face, bold: Face, symbols?: Face, mono?: { regular: Face; bold: Face }): Laid {
  const set = setBlock(atomsOf(runsOf(text), face, bold, symbols, mono), b, room);
  const { lines, h, over } = set;
  const boxH = Math.max(b.h, over && b.kind !== "cell" ? h + 2 * PAD : Math.min(h + 2 * PAD, room.h));
  const boxW = Math.max(b.w, Math.min(room.w, Math.max(0, ...lines.map((l) => l.w)) + 2 * PAD));
  return { set, cover: { x: b.x, y: b.y, w: boxW, h: boxH }, room };
}

/** lineOffsets is how far drawBlock sets each line in from the left of its
 * room, max wide: none flush left, and for a table's cell set centred or
 * flush right in its box (Block.align), as the reader does (.tr-block.cell),
 * half or all of what the line leaves. */
export function lineOffsets<F extends Metrics>(lines: readonly Line<F>[], max: number, align?: string): number[] {
  const k = align === "center" ? 0.5 : align === "right" ? 1 : 0;
  return lines.map((line) => k * Math.max(0, max - line.w));
}

/** lineSpacing is the spacing drawBlock adds after each character of each
 * line, to justify it: none on the last line, nor on a loose one, which
 * the reader sets flush left too (loose), nor in a block set flush left
 * (flush: headings, captions, line lists and table cells). */
export function lineSpacing<F extends Metrics>(lines: readonly Line<F>[], max: number, size: number, flush: boolean): number[] {
  return lines.map((line, n) => {
    const chars = line.atoms.reduce((k, a) => k + [...a.text].length, 0);
    if (flush || n === lines.length - 1 || chars < 2 || line.w >= max || loose(line.w, max, size)) return 0;
    return (max - line.w) / (chars - 1);
  });
}

/** inks keeps one pdf-lib colour for each colour of the text, so that
 * drawBlock's atoms of one colour go out together. */
const inks = new Map<string, ReturnType<typeof rgb>>();
const inkOf = (hex: string) => {
  let c = inks.get(hex);
  if (!c) {
    const v = parseHex(hex);
    if (!v) return ink;
    inks.set(hex, (c = rgb(v[0] / 255, v[1] / 255, v[2] / 255)));
  }
  return c;
};

/** drawBlock draws a block's translation as layBlock set it, its italic
 * spans slanted, its underlined ones underlined, its coloured ones in
 * their colours (in the original's, as printed: a PDF is not read at
 * night), and the words of links the original draws no box around in
 * blue (linkInk), and tells where the
 * links marked in it are. A table's cell too long for its box even at the
 * smallest size is cut off at its box, as the reader cuts it (.overflow),
 * not to run over the row below it. */
function drawBlock(
  page: PDFPage,
  pageH: number,
  b: Block,
  { set, room, cover }: Laid,
  links: readonly PageLink[],
  boldFace?: Face,
  boldStroke = 0,
): { links: { link: number; rect: Rect }[] } {
  const clipped = b.kind === "cell" && set.over;
  if (clipped) page.pushOperators(pushGraphicsState(), rectangle(cover.x, pageH - cover.y - cover.h, cover.w, cover.h), clip(), endPath());
  // Flush left, as in the reader (.tr-block.heading, .caption, .lines,
  // .cell), or a cell centred or flush right.
  const flush = b.kind === "heading" || b.kind === "caption" || b.kind === "cell" || isLineList(b.text);
  const maxW = Math.max(1, room.w - 2 * PAD);
  const { size, lines, lineH } = set;
  // Justify full lines of prose by spacing their characters.
  const spacing = lineSpacing(lines, maxW, size, flush);
  const offsets = lineOffsets(lines, maxW, b.kind === "cell" ? b.align : undefined);
  lines.forEach((line, n) => {
    const tc = spacing[n]!;
    const base = pageH - (b.y + PAD + n * lineH + baseline(lineH, size));
    let x = b.x + PAD + offsets[n]!;
    page.pushOperators(setCharacterSpacing(tc));
    // Atoms of one script, face, slant and colour go out as one string.
    const colorOf = (a: Atom) => {
      const base = a.color ? inkOf(a.color) : ink;
      if (a.link === undefined) return base;
      const l = links[a.link];
      if (!l || l.box || l.color === "") return base;
      return l.color ? inkOf(l.color) : linkInk;
    };
    let i = 0;
    while (i < line.atoms.length) {
      const { script, inner, face: f, italic } = line.atoms[i]!;
      const color = colorOf(line.atoms[i]!);
      let s = "";
      let w = 0;
      const alike = (a: Atom) => a.script === script && a.inner === inner && a.face === f && !!a.italic === !!italic && colorOf(a) === color;
      while (i < line.atoms.length && alike(line.atoms[i]!)) {
        s += line.atoms[i]!.text;
        w += line.atoms[i]!.w;
        i++;
      }
      const fs = size * scale(script, inner);
      const dy = size * rise(script, inner);
      // pdf-lib's ySkew shears x by y, leaning the glyphs to the right.
      if (s.trim()) {
        const stroke = boldStroke > 0 && boldFace !== undefined && f === boldFace;
        if (stroke) {
          page.pushOperators(
            pushGraphicsState(),
            setTextRenderingMode(TextRenderingMode.FillAndOutline),
            setLineWidth(fs * boldStroke),
            setLineJoin(LineJoinStyle.Round),
            setStrokingColor(color),
          );
          page.drawText(s, { x, y: base + dy, size: fs, font: f.font, color, ...(italic ? { ySkew: SLANT } : {}) });
          page.pushOperators(setTextRenderingMode(TextRenderingMode.Fill), popGraphicsState());
        } else {
          page.drawText(s, { x, y: base + dy, size: fs, font: f.font, color, ...(italic ? { ySkew: SLANT } : {}) });
        }
      }
      x += w + tc * [...s].length;
    }
  });
  for (const u of underlineRects(set, b.x + PAD, b.y + PAD, (n) => spacing[n]!, (n) => offsets[n]!)) {
    page.drawRectangle({ x: u.x, y: pageH - u.y - u.h, width: u.w, height: u.h, color: ink });
  }
  if (clipped) page.pushOperators(popGraphicsState());
  return { links: linkRects(set, b.x + PAD, b.y + PAD, (n) => spacing[n]!, (n) => offsets[n]!) };
}

/** toBase64 encodes bytes for the Go bridge, which takes []byte as base64. */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
