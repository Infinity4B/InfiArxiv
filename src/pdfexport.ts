// Exporting a translation as PDF: the original PDF with each translated
// paragraph covered and set in its place as real, selectable text, in a
// subset of a system Chinese font. A bilingual PDF interleaves the original
// pages with the translated ones.
import fontkit from "@pdf-lib/fontkit";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  type PDFFont,
  type PDFObject,
  type PDFPage,
  concatTransformationMatrix,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setCharacterSpacing,
} from "pdf-lib";
import { fitLeading } from "./fit";
import { inlineRuns } from "./inline";
import { linkParts, linksIn, markLinks, matchLinks, toRect, type LinkState, type PageLink, type Rect } from "./links";
import type { Block } from "./mygo";
import { leading, pageRooms, type Box, type Room } from "./room";

export interface ExportPage {
  /** pdf.js's viewport transform at scale 1, PDF space to top-left page space. */
  transform: number[];
  width: number;
  height: number;
  /** The page's links, with the words they lie on (pageLinks). */
  links?: PageLink[];
}

export interface ExportInput {
  original: Uint8Array;
  pages: ExportPage[];
  blocks: Block[];
  items: Map<number, string>;
  regular: Uint8Array;
  bold: Uint8Array;
  bilingual: boolean;
  title?: string;
  onProgress?: (done: number, total: number) => void;
}

export async function exportPDF(inp: ExportInput): Promise<{ translated: Uint8Array; bilingual?: Uint8Array }> {
  const doc = await PDFDocument.load(inp.original, { ignoreEncryption: true, updateMetadata: false });
  doc.registerFontkit(fontkit);
  const regular = new Face(await doc.embedFont(inp.regular, { subset: true }));
  const bold = new Face(await doc.embedFont(inp.bold, { subset: true }));
  const byPage = new Map<number, Block[]>();
  // Every block of a page, translated or not, bounds the others' rooms.
  const allByPage = new Map<number, Block[]>();
  for (const b of inp.blocks) {
    const all = allByPage.get(b.page) ?? [];
    all.push(b);
    allByPage.set(b.page, all);
    if (!inp.items.get(b.id)) continue;
    const list = byPage.get(b.page) ?? [];
    list.push(b);
    byPage.set(b.page, list);
  }
  const pages = doc.getPages();
  let done = 0;
  for (const [pageNo, blocks] of byPage) {
    const page = pages[pageNo - 1];
    const vp = inp.pages[pageNo - 1];
    if (!page || !vp) continue;
    isolate(page);
    // Draw in the page's visible space, y up from its bottom left, whatever
    // its crop box and rotation.
    const ctm = mul(invert(vp.transform), [1, 0, 0, -1, 0, vp.height]);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(ctm[0]!, ctm[1]!, ctm[2]!, ctm[3]!, ctm[4]!, ctm[5]!));
    const rooms = pageRooms(allByPage.get(pageNo) ?? blocks);
    const covers: Rect[] = [];
    const placed: { link: PageLink; rect: Rect }[] = [];
    for (const b of blocks) {
      const text = inp.items.get(b.id)!;
      const links = linksIn(b, vp.links ?? []);
      const marked = markLinks(text, matchLinks(text, links));
      const set = drawBlock(page, vp.height, b, rooms.get(b.id)!, marked, b.kind === "heading" ? bold : regular, bold);
      covers.push(set.cover);
      for (const l of set.links) placed.push({ link: links[l.link]!, rect: l.rect });
    }
    page.pushOperators(setCharacterSpacing(0), popGraphicsState());
    relink(page, vp.transform, covers, placed);
    inp.onProgress?.(++done, byPage.size);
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
  if (inp.title) out.setTitle(inp.title);
  return { translated, bilingual: await out.save() };
}

// ------------------------------------------------------------- links

const LINK = PDFName.of("Link");
const N = {
  Subtype: PDFName.of("Subtype"), Rect: PDFName.of("Rect"), Border: PDFName.of("Border"), BS: PDFName.of("BS"),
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

/** relink takes the links off what the translations cover, whose words
 * are gone, and puts each link that goes on words of a translation there:
 * a copy of the original link, to the same place, without a border. */
function relink(page: PDFPage, t: number[], covers: Rect[], placed: { link: PageLink; rect: Rect }[]) {
  const annots = page.node.Annots();
  if (!annots) return;
  const ctx = page.doc.context;
  const links = linkAnnots(page, t);
  const copies = placed.flatMap(({ link, rect }) => {
    const orig = links.find((l) => same(l.rect, link.rect));
    if (!orig) return [];
    const d = orig.dict.clone(ctx);
    const inv = invert(t);
    const [x1, y1] = [inv[0]! * rect.x + inv[2]! * rect.y + inv[4]!, inv[1]! * rect.x + inv[3]! * rect.y + inv[5]!];
    const [x2, y2] = [inv[0]! * (rect.x + rect.w) + inv[2]! * (rect.y + rect.h) + inv[4]!, inv[1]! * (rect.x + rect.w) + inv[3]! * (rect.y + rect.h) + inv[5]!];
    d.set(N.Rect, ctx.obj([Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)].map((v) => Math.round(v * 1000) / 1000)));
    d.set(N.Border, ctx.obj([0, 0, 0]));
    for (const k of [N.BS, N.AP, N.QuadPoints, N.StructParent, N.NM]) d.delete(k);
    return [ctx.register(d)];
  });
  for (const l of [...links].reverse()) if (covers.some((c) => centreIn(l.rect, c))) annots.remove(l.i);
  for (const ref of copies) annots.push(ref);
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

function mul(m: number[], n: number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!,
    m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!,
    m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!,
    m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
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

/** Face measures and filters text for one embedded font. */
class Face {
  private widths = new Map<string, number>();
  private fk: FontkitFont | null;
  readonly font: PDFFont;
  constructor(font: PDFFont) {
    this.font = font;
    // The fontkit font behind pdf-lib's embedder, to ask for glyphs.
    this.fk = (font as unknown as { embedder?: { font?: FontkitFont } }).embedder?.font ?? null;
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
  /** clean replaces or drops characters the font has no glyph for. */
  clean(text: string): string {
    if (!this.fk) return text;
    let out = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (this.fk.hasGlyphForCodePoint(cp)) out += ch;
      else {
        const sub = substitutes[ch];
        if (sub && [...sub].every((c) => this.fk!.hasGlyphForCodePoint(c.codePointAt(0)!))) out += sub;
        else if (/\s/.test(ch)) out += " ";
      }
    }
    return out;
  }
}

const substitutes: Record<string, string> = {
  "−": "-", "∗": "*", "′": "'", "″": "''", "‖": "||", "⋯": "…", "·": "·", "∼": "~", "≈": "≈",
  "→": "->", "←": "<-", "⇒": "=>", "≤": "<=", "≥": ">=", "≠": "!=", "∈": "∈", "⊙": "(.)", "⊕": "(+)", "⊗": "(x)",
  "ℓ": "l", "ε": "ε", "ϵ": "ε", "ϕ": "φ", "ϑ": "θ", " ": " ", " ": " ", "​": "",
};

// ------------------------------------------------------------- the text

type Script = 0 | 1 | -1; // normal, superscript, subscript

interface Run {
  text: string;
  script: Script;
  /** Set in bold (<b>…</b> in the translation). */
  bold?: boolean;
  /** Set in italics (<i>…</i>). */
  italic?: boolean;
  /** In the link of this index (markLinks). */
  link?: number;
}

const greek: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  vartheta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ",
  Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};
const symbols: Record<string, string> = {
  cdot: "·", times: "×", div: "÷", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠",
  approx: "≈", sim: "~", simeq: "≃", equiv: "≡", propto: "∝", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆",
  supset: "⊃", cup: "∪", cap: "∩", infty: "∞", sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇",
  rightarrow: "→", to: "→", leftarrow: "←", gets: "←", Rightarrow: "⇒", Leftarrow: "⇐", leftrightarrow: "↔",
  mapsto: "↦", ldots: "…", cdots: "⋯", dots: "…", forall: "∀", exists: "∃", circ: "∘", odot: "⊙", oplus: "⊕",
  otimes: "⊗", top: "⊤", perp: "⊥", langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
  ell: "ℓ", prime: "′", star: "*", ast: "*", vert: "|", mid: "|", Vert: "‖", emptyset: "∅", neg: "¬",
  land: "∧", lor: "∨", wedge: "∧", vee: "∨", "%": "%", "#": "#", "&": "&", _: "_", "{": "{", "}": "}", $: "$",
  quad: " ", qquad: "  ", ",": " ", ";": " ", ":": " ", "!": "", " ": " ",
};
const named = new Set(["log", "exp", "max", "min", "arg", "sin", "cos", "tan", "lim", "det", "sup", "inf", "softmax", "argmax", "argmin", "Pr", "tanh", "sigmoid"]);
const dropped = new Set(["left", "right", "big", "Big", "bigg", "Bigg", "displaystyle", "textstyle", "limits", "nolimits"]);
const wrappers = new Set(["text", "textrm", "textbf", "textit", "mathrm", "mathbf", "mathit", "mathcal", "mathbb", "mathsf", "mathtt", "boldsymbol", "bm", "operatorname", "hat", "tilde", "bar", "vec", "overline", "underline", "widehat", "widetilde", "mathfrak"]);

/** latex turns a formula into runs of text, superscript and subscript:
 * enough for the inline math of translated prose, not a typesetter. */
export function latex(src: string): Run[] {
  let i = 0;
  const runs: Run[] = [];
  const push = (text: string, script: Script) => {
    if (!text) return;
    const last = runs[runs.length - 1];
    if (last && last.script === script) last.text += text;
    else runs.push({ text, script });
  };
  // group reads one argument: {…} or a single token, as plain text.
  const group = (): string => {
    while (src[i] === " ") i++;
    if (src[i] === "{") {
      i++;
      let depth = 1;
      const start = i;
      while (i < src.length && depth) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") depth--;
        i++;
      }
      return plain(src.slice(start, i - 1));
    }
    if (src[i] === "\\") {
      const m = /^\\([A-Za-z]+|.)/.exec(src.slice(i))!;
      i += m[0].length;
      return command(m[1]!);
    }
    return src[i++] ?? "";
  };
  const command = (name: string): string => {
    if (greek[name]) return greek[name]!;
    if (symbols[name] !== undefined) return symbols[name]!;
    if (named.has(name)) return name;
    if (dropped.has(name)) return "";
    if (wrappers.has(name)) return group();
    if (name === "frac" || name === "dfrac" || name === "tfrac") {
      const a = group();
      const b = group();
      const wrap = (s: string) => ([...s].length > 1 ? `(${s})` : s);
      return `${wrap(a)}/${wrap(b)}`;
    }
    if (name === "sqrt") {
      const a = group();
      return [...a].length > 1 ? `√(${a})` : `√${a}`;
    }
    return name;
  };
  const plain = (s: string) => latex(s).map((r) => r.text).join("");
  while (i < src.length) {
    const c = src[i]!;
    if (c === "^" || c === "_") {
      i++;
      push(group(), c === "^" ? 1 : -1);
    } else if (c === "\\") {
      const m = /^\\([A-Za-z]+|.)/.exec(src.slice(i))!;
      i += m[0].length;
      push(command(m[1]!), 0);
    } else if (c === "{" || c === "}") i++;
    else {
      push(c === "~" ? " " : c, 0);
      i++;
    }
  }
  return runs;
}

/** runsOf splits a translation into text and inline math, in bold where
 * it marks <b>…</b>, in italics where it marks <i>…</i>, and in a link
 * where markLinks marked one. */
export function runsOf(text: string): Run[] {
  const out: Run[] = [];
  const re = /\$([^$\n]{1,400}?)\$/g;
  const state: LinkState = {};
  const add = (r: Run) => {
    const prev = out[out.length - 1];
    if (prev && prev.script === r.script && !!prev.bold === !!r.bold && !!prev.italic === !!r.italic && prev.link === r.link) prev.text += r.text;
    else out.push({ ...r });
  };
  const words = (t: string, bold: boolean, italic: boolean) => {
    for (const p of linkParts(t, state)) add({ text: p.text, script: 0, bold, italic, ...(p.link !== undefined ? { link: p.link } : {}) });
  };
  for (const { text: part, bold, italic } of inlineRuns(text)) {
    let last = 0;
    for (let m = re.exec(part); m; m = re.exec(part)) {
      words(part.slice(last, m.index), bold, italic);
      for (const r of latex(m[1]!)) add({ ...r, bold, italic });
      last = m.index + m[0].length;
    }
    words(part.slice(last), bold, italic);
  }
  return out.filter((r) => r.text);
}

// ----------------------------------------------------------- line breaks

/** Metrics measures and filters text for one font: Face, or a stand-in in
 * tests. */
export interface Metrics {
  width(text: string): number;
  clean(text: string): string;
}

export interface Atom<F extends Metrics = Face> {
  text: string;
  script: Script;
  face: F;
  space: boolean;
  /** Set slanted, as italics. */
  italic?: boolean;
  /** Width at size 1. */
  w: number;
  /** In the link of this index (markLinks). */
  link?: number;
  /** No line may break before this atom: it is closing punctuation, follows
   * opening punctuation, or goes on a word across a change of script or
   * face (H, then the subscript 2). */
  glue?: boolean;
}

const cjk = /[⺀-鿿豈-﫿　-〿＀-￯]/;
const noStart = /^[，。、；：？！）」』”’》〉】%,.;:!?)\]}·…—～]/;
const noEnd = /[（「『“‘《〈【(\[{]$/;
const scale = (s: Script) => (s === 0 ? 1 : 0.7);

/** atomsOf breaks runs into what a line may break between, in face, or
 * in bold for bold runs, and slanted for italic ones. It keeps the Chinese rules for line breaks, no
 * closing punctuation at the start of a line and no opening one at its end,
 * by gluing atoms to the one before them, whatever their script and face. */
export function atomsOf<F extends Metrics>(runs: Run[], face: F, bold: F): Atom<F>[] {
  const atoms: Atom<F>[] = [];
  for (const r of runs) {
    const f = r.bold ? bold : face;
    const text = f.clean(r.text.replace(/\s+/g, " "));
    for (const m of text.matchAll(/ +|[⺀-鿿豈-﫿　-〿＀-￯]|[^ ⺀-鿿豈-﫿　-〿＀-￯]+/g)) {
      const t = m[0];
      atoms.push({ text: t, script: r.script, face: f, space: t.startsWith(" "), italic: !!r.italic, w: f.width(t) * scale(r.script), ...(r.link !== undefined ? { link: r.link } : {}) });
    }
  }
  let prev = -1; // the last atom that is not a space
  atoms.forEach((a, i) => {
    if (a.space) return;
    const p = atoms[prev];
    if (p) {
      // With the spaces between them, which would let the line break there.
      if (noStart.test(a.text) || noEnd.test(p.text)) for (let k = prev + 1; k <= i; k++) atoms[k]!.glue = true;
      // Within one run, a word is one atom already.
      else if (prev === i - 1 && !cjk.test(p.text.slice(-1)) && !cjk.test(a.text[0]!)) a.glue = true;
    }
    prev = i;
  });
  return atoms;
}

export interface Line<F extends Metrics = Face> {
  atoms: Atom<F>[];
  w: number;
}

/** breakLines fills lines up to max wide, breaking only before atoms that
 * are not glued to the one before them. A glued chain wider than a line is
 * broken where it has to be. */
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

export interface SetBlock<F extends Metrics = Face> {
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
 * after each character of a line (see drawBlock). */
export function linkRects<F extends Metrics>(set: SetBlock<F>, x0: number, y0: number, tc: (line: number) => number): { link: number; rect: Rect }[] {
  const out: { link: number; rect: Rect }[] = [];
  set.lines.forEach((line, n) => {
    const c = tc(n);
    let x = x0;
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

/** drawBlock sets a block's translation in face, its bold spans in bold,
 * its italic ones slanted, in its room, and tells what it covers and where
 * the links marked in it are. */
function drawBlock(page: PDFPage, pageH: number, b: Block, room: Room, text: string, face: Face, bold: Face): { cover: Rect; links: { link: number; rect: Rect }[] } {
  const heading = b.kind === "heading";
  const maxW = Math.max(1, room.w - 2 * PAD);
  const set = setBlock(atomsOf(runsOf(text), face, bold), b, room);
  const { size, lines, lineH, h, over } = set;
  // Cover the original paragraph and what the translation takes past it:
  // no more of its room than it needs, which may hold what is not a block,
  // and what overflowing text takes below that.
  const boxH = Math.max(b.h, over ? h + 2 * PAD : Math.min(h + 2 * PAD, room.h));
  const boxW = Math.max(b.w, Math.min(room.w, Math.max(0, ...lines.map((l) => l.w)) + 2 * PAD));
  page.drawRectangle({ x: b.x, y: pageH - b.y - boxH, width: boxW, height: boxH, color: rgb(1, 1, 1) });
  // Justify full lines of prose by spacing their characters.
  const spacing = lines.map((line, n) => {
    const chars = line.atoms.reduce((k, a) => k + [...a.text].length, 0);
    const extra = maxW - line.w;
    return !heading && n < lines.length - 1 && chars > 1 && extra > 0 && extra < size * 3 ? extra / (chars - 1) : 0;
  });
  lines.forEach((line, n) => {
    const tc = spacing[n]!;
    const base = pageH - (b.y + PAD + n * lineH + (lineH - size) / 2 + size * 0.86);
    let x = b.x + PAD;
    page.pushOperators(setCharacterSpacing(tc));
    // Atoms of one script, face and slant go out as one string.
    let i = 0;
    while (i < line.atoms.length) {
      const { script, face: f, italic } = line.atoms[i]!;
      let s = "";
      let w = 0;
      while (i < line.atoms.length && line.atoms[i]!.script === script && line.atoms[i]!.face === f && !!line.atoms[i]!.italic === !!italic) {
        s += line.atoms[i]!.text;
        w += line.atoms[i]!.w;
        i++;
      }
      const fs = size * scale(script);
      const dy = script === 1 ? size * 0.36 : script === -1 ? -size * 0.14 : 0;
      // pdf-lib's ySkew shears x by y, leaning the glyphs to the right.
      if (s.trim()) page.drawText(s, { x, y: base + dy, size: fs, font: f.font, color: ink, ...(italic ? { ySkew: SLANT } : {}) });
      x += w + tc * [...s].length;
    }
  });
  return { cover: { x: b.x, y: b.y, w: boxW, h: boxH }, links: linkRects(set, b.x + PAD, b.y + PAD, (n) => spacing[n]!) };
}

/** toBase64 encodes bytes for the Go bridge, which takes []byte as base64. */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
