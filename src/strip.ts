// Taking the original's words off a page before its translation is set
// there: the glyphs of the page's text-showing operators, and of those of
// the forms it draws, that lie where a translation goes. Everything else the
// page draws (a box's shading and rules, figures, the words left in the
// original) stays as it was, byte for byte; the words after those taken off
// stay where they were.
//
// A glyph goes by its centre, so that a string across the edge of a block
// loses only its glyphs inside it: a footnote mark or a formula next to a
// paragraph keeps its own. Glyphs go by what they move the text by, as a
// number in a TJ array, which keeps the next glyphs in place and leaves no
// text to select or find; in a font whose widths are unknown, which would
// make that number a guess, they stay, drawn invisibly (3 Tr), and move the
// text as before by themselves.
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  type PDFContext,
  type PDFObject,
  type PDFPage,
} from "pdf-lib";
import { matchesUnderline, type Rule } from "./layout";
import type { Rect } from "./links";

// ------------------------------------------------------------- the lexer

class Name {
  constructor(readonly name: string) {}
}
/** An operand of an operator: a string is its bytes. */
export type Operand = number | boolean | null | Name | Uint8Array | Operand[] | Map<string, Operand>;

/** An operator with its operands, and where it is in the stream: from its
 * first operand to its end. */
export interface Op {
  op: string;
  args: Operand[];
  start: number;
  end: number;
}

const isWS = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const DELIMS = new Set([..."()<>[]{}/%"].map((c) => c.charCodeAt(0)));
const isDelim = (c: number) => DELIMS.has(c);
const latin1 = (s: Uint8Array, a: number, b: number) => {
  let out = "";
  for (let i = a; i < b; i++) out += String.fromCharCode(s[i]!);
  return out;
};

type Token = { v: Operand } | { kw: string } | { close: "]" | ">>" } | null;

/** parseOps reads a content stream into its operators. It throws on what is
 * not one: an unterminated string, array or dictionary, a stray ] or >>. */
export function parseOps(s: Uint8Array): Op[] {
  const n = s.length;
  let i = 0;
  const skip = () => {
    for (;;) {
      while (i < n && isWS(s[i]!)) i++;
      if (i < n && s[i] === 0x25) while (i < n && s[i] !== 0x0a && s[i] !== 0x0d) i++;
      else return;
    }
  };
  const literal = (): Uint8Array => {
    // At the byte after (.
    const out: number[] = [];
    let depth = 1;
    for (;;) {
      if (i >= n) throw new Error("unterminated string");
      const c = s[i++]!;
      if (c === 0x5c) {
        const e = s[i++];
        if (e === undefined) throw new Error("unterminated string");
        const simple: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
        if (simple[e] !== undefined) out.push(simple[e]);
        else if (e >= 0x30 && e <= 0x37) {
          let v = e - 0x30;
          for (let k = 0; k < 2 && i < n && s[i]! >= 0x30 && s[i]! <= 0x37; k++) v = v * 8 + (s[i++]! - 0x30);
          out.push(v & 0xff);
        } else if (e === 0x0d) {
          if (s[i] === 0x0a) i++;
        } else if (e !== 0x0a) out.push(e);
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) return Uint8Array.from(out);
      out.push(c);
    }
  };
  const hex = (): Uint8Array => {
    // At the byte after <.
    const digits: number[] = [];
    for (;;) {
      if (i >= n) throw new Error("unterminated hex string");
      const c = s[i++]!;
      if (c === 0x3e) break;
      if (isWS(c)) continue;
      const d = parseInt(String.fromCharCode(c), 16);
      if (isNaN(d)) throw new Error("bad hex string");
      digits.push(d);
    }
    if (digits.length % 2) digits.push(0);
    const out = new Uint8Array(digits.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = (digits[2 * k]! << 4) | digits[2 * k + 1]!;
    return out;
  };
  const regular = () => {
    const a = i;
    while (i < n && !isWS(s[i]!) && !isDelim(s[i]!)) i++;
    return latin1(s, a, i);
  };
  const next = (): Token => {
    skip();
    if (i >= n) return null;
    const c = s[i]!;
    if (c === 0x28) {
      i++;
      return { v: literal() };
    }
    if (c === 0x3c) {
      if (s[i + 1] === 0x3c) {
        i += 2;
        const d = new Map<string, Operand>();
        for (;;) {
          const k = next();
          if (k && "close" in k && k.close === ">>") return { v: d };
          if (!k || !("v" in k) || !(k.v instanceof Name)) throw new Error("bad dictionary");
          const v = next();
          if (!v || !("v" in v)) throw new Error("bad dictionary");
          d.set(k.v.name, v.v);
        }
      }
      i++;
      return { v: hex() };
    }
    if (c === 0x3e) {
      if (s[i + 1] !== 0x3e) throw new Error("stray >");
      i += 2;
      return { close: ">>" };
    }
    if (c === 0x5b) {
      i++;
      const arr: Operand[] = [];
      for (;;) {
        const t = next();
        if (t && "close" in t && t.close === "]") return { v: arr };
        if (!t || !("v" in t)) throw new Error("bad array");
        arr.push(t.v);
      }
    }
    if (c === 0x5d) {
      i++;
      return { close: "]" };
    }
    if (c === 0x2f) {
      i++;
      return { v: new Name(regular().replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))) };
    }
    if (c === 0x7b || c === 0x7d) {
      i++;
      return { kw: String.fromCharCode(c) };
    }
    const word = regular();
    if (!word) throw new Error("unexpected byte");
    // A number; a run of signs, as some writers leave, counts as one.
    const m = /^([+-]*)(\d+\.?\d*|\.\d+)$/.exec(word);
    if (m) return { v: (m[1]!.includes("-") ? -1 : 1) * parseFloat(m[2]!) };
    if (word === "true" || word === "false") return { v: word === "true" };
    if (word === "null") return { v: null };
    return { kw: word };
  };

  const ops: Op[] = [];
  let args: Operand[] = [];
  let start = -1;
  for (;;) {
    skip();
    const at = i;
    const t = next();
    if (!t) break;
    if ("close" in t) throw new Error(`stray ${t.close}`);
    if (start < 0) start = at;
    if ("v" in t) {
      args.push(t.v);
      continue;
    }
    if (t.kw === "BI") {
      // An inline image: its entries, ID, its data up to EI.
      for (;;) {
        const k = next();
        if (!k) throw new Error("unterminated inline image");
        if ("kw" in k && k.kw === "ID") break;
      }
      i++;
      let j = i;
      while (j + 1 < n && !(s[j] === 0x45 && s[j + 1] === 0x49 && isWS(s[j - 1]!) && (j + 2 >= n || isWS(s[j + 2]!) || isDelim(s[j + 2]!)))) j++;
      if (j + 1 >= n) throw new Error("unterminated inline image");
      i = j + 2;
    }
    ops.push({ op: t.kw, args, start, end: i });
    args = [];
    start = -1;
  }
  return ops;
}

// ----------------------------------------------------------- the geometry

type M = [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];
/** times is m then n, the PDF's m × n. */
function times(m: M, n: M): M {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}
const apply = (m: readonly number[], x: number, y: number): [number, number] => [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!];
const shift = (tx: number, ty: number, m: M): M => times([1, 0, 0, 1, tx, ty], m);
function boxOf(m: readonly number[], x0: number, y0: number, x1: number, y1: number): Rule {
  const [ax, ay] = apply(m, x0, y0);
  const [bx, by] = apply(m, x1, y0);
  const [cx, cy] = apply(m, x0, y1);
  const [dx, dy] = apply(m, x1, y1);
  return {
    x0: Math.min(ax, bx, cx, dx),
    x1: Math.max(ax, bx, cx, dx),
    y0: Math.min(ay, by, cy, dy),
    y1: Math.max(ay, by, cy, dy),
  };
}
const intersectClip = (c: Rule | null, b: Rule): Rule =>
  c ? { x0: Math.max(c.x0, b.x0), x1: Math.min(c.x1, b.x1), y0: Math.max(c.y0, b.y0), y1: Math.min(c.y1, b.y1) } : b;

// --------------------------------------------------------------- the fonts

interface Code {
  bytes: Uint8Array;
  /** Its width at size 1, in text space; undefined if the font does not
   * tell. */
  w: number | undefined;
  /** A single byte 32, which word spacing widens. */
  space: boolean;
}

interface Font {
  codes(s: Uint8Array): Code[];
  vertical: boolean;
}

const num = (o: PDFObject | undefined): number | undefined => (o instanceof PDFNumber ? o.asNumber() : undefined);
const NAMES = {
  Subtype: PDFName.of("Subtype"), Type3: PDFName.of("Type3"), Type0: PDFName.of("Type0"), Widths: PDFName.of("Widths"),
  FirstChar: PDFName.of("FirstChar"), FontMatrix: PDFName.of("FontMatrix"), FontDescriptor: PDFName.of("FontDescriptor"),
  MissingWidth: PDFName.of("MissingWidth"), Encoding: PDFName.of("Encoding"), DescendantFonts: PDFName.of("DescendantFonts"),
  W: PDFName.of("W"), DW: PDFName.of("DW"), WMode: PDFName.of("WMode"), Font: PDFName.of("Font"), XObject: PDFName.of("XObject"),
  ExtGState: PDFName.of("ExtGState"), Form: PDFName.of("Form"), Matrix: PDFName.of("Matrix"), BBox: PDFName.of("BBox"), LW: PDFName.of("LW"), Resources: PDFName.of("Resources"),
  Contents: PDFName.of("Contents"), Length: PDFName.of("Length"), Filter: PDFName.of("Filter"), DecodeParms: PDFName.of("DecodeParms"),
};

/** simpleFont reads a font of one byte a code: Type1, TrueType, Type3. */
function simpleFont(d: PDFDict): Font {
  const widths = d.lookupMaybe(NAMES.Widths, PDFArray);
  const first = num(d.lookup(NAMES.FirstChar)) ?? 0;
  // Type 3 glyphs are in the units of the font's matrix, the others in thousandths.
  const k = d.get(NAMES.Subtype) === NAMES.Type3 ? (num(d.lookupMaybe(NAMES.FontMatrix, PDFArray)?.lookup(0)) ?? 0.001) : 0.001;
  const missing = num(d.lookupMaybe(NAMES.FontDescriptor, PDFDict)?.lookup(NAMES.MissingWidth)) ?? 0;
  const ws = widths?.asArray().map((_, j) => num(widths.lookup(j)) ?? missing);
  return {
    vertical: false,
    codes: (s) =>
      Array.from(s, (c) => ({
        bytes: Uint8Array.of(c),
        w: ws ? (ws[c - first] ?? missing) * k : undefined,
        space: c === 32,
      })),
  };
}

/** A CMap as an embedded stream gives it: the lengths of its codes, and
 * their CIDs. */
interface CMap {
  ranges: { len: number; lo: number[]; hi: number[] }[];
  cids: { lo: number; hi: number; len: number; cid: number }[];
  vertical: boolean;
}

function readCMap(bytes: Uint8Array): CMap {
  const text = latin1(bytes, 0, bytes.length);
  const hexes = (body: string) => [...body.matchAll(/<([0-9a-fA-F\s]*)>|(\d+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\s/g, "") : Number(m[2])));
  const toBytes = (h: string) => Array.from({ length: h.length / 2 }, (_, j) => parseInt(h.slice(2 * j, 2 * j + 2), 16));
  const cm: CMap = { ranges: [], cids: [], vertical: /\/WMode\s+1/.test(text) };
  for (const m of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    const v = hexes(m[1]!);
    for (let j = 0; j + 1 < v.length; j += 2) {
      const [lo, hi] = [v[j], v[j + 1]];
      if (typeof lo === "string" && typeof hi === "string") cm.ranges.push({ len: lo.length / 2, lo: toBytes(lo), hi: toBytes(hi) });
    }
  }
  for (const m of text.matchAll(/begincidrange([\s\S]*?)endcidrange/g)) {
    const v = hexes(m[1]!);
    for (let j = 0; j + 2 < v.length; j += 3) {
      const [lo, hi, cid] = [v[j], v[j + 1], v[j + 2]];
      if (typeof lo === "string" && typeof hi === "string" && typeof cid === "number") {
        cm.cids.push({ lo: parseInt(lo, 16), hi: parseInt(hi, 16), len: lo.length / 2, cid });
      }
    }
  }
  for (const m of text.matchAll(/begincidchar([\s\S]*?)endcidchar/g)) {
    const v = hexes(m[1]!);
    for (let j = 0; j + 1 < v.length; j += 2) {
      const [c, cid] = [v[j], v[j + 1]];
      if (typeof c === "string" && typeof cid === "number") cm.cids.push({ lo: parseInt(c, 16), hi: parseInt(c, 16), len: c.length / 2, cid });
    }
  }
  if (!cm.ranges.length) throw new Error("CMap without code space");
  return cm;
}

/** compositeFont reads a Type 0 font: codes of one or more bytes, by its
 * CMap, each a CID with its width in the descendant font's W. */
function compositeFont(d: PDFDict, ctx: PDFContext): Font {
  const enc = d.lookup(NAMES.Encoding);
  const desc = d.lookupMaybe(NAMES.DescendantFonts, PDFArray)?.lookupMaybe(0, PDFDict);
  const dw = num(desc?.lookup(NAMES.DW)) ?? 1000;
  const widths = new Map<number, number>();
  const w = desc?.lookupMaybe(NAMES.W, PDFArray);
  for (let j = 0; w && j < w.size(); ) {
    const first = num(w.lookup(j));
    const next = w.lookup(j + 1);
    if (first === undefined) break;
    if (next instanceof PDFArray) {
      next.asArray().forEach((_, k) => widths.set(first + k, num(next.lookup(k)) ?? dw));
      j += 2;
    } else {
      const last = num(next);
      const wv = num(w.lookup(j + 2));
      if (last === undefined || wv === undefined) break;
      // A range of one width: kept as its ends, not each CID.
      for (let c = first; c <= Math.min(last, first + 0xffff); c++) widths.set(c, wv);
      j += 3;
    }
  }
  const widthOf = (cid: number | undefined) => (cid === undefined ? undefined : (widths.get(cid) ?? dw) / 1000);
  const value = (b: Uint8Array) => b.reduce((v, x) => v * 256 + x, 0);
  if (enc instanceof PDFName) {
    const name = enc.decodeText();
    const vertical = name.endsWith("-V");
    if (/^Identity-[HV]$/.test(name)) {
      return {
        vertical,
        codes: (s) => {
          const out: Code[] = [];
          for (let j = 0; j < s.length; j += 2) {
            const b = s.subarray(j, Math.min(j + 2, s.length));
            out.push({ bytes: b, w: widthOf(value(b)), space: false });
          }
          return out;
        },
      };
    }
    // A CMap of its own name, whose codes and CIDs are not known here: the
    // string as one code, never split.
    return { vertical, codes: (s) => [{ bytes: s, w: undefined, space: false }] };
  }
  const stream = enc instanceof PDFRef ? ctx.lookup(enc) : enc;
  if (!(stream instanceof PDFRawStream)) throw new Error("no encoding");
  const cm = readCMap(decodePDFRawStream(stream).decode());
  const vertical = cm.vertical || num(stream.dict.lookup(NAMES.WMode)) === 1;
  return {
    vertical,
    codes: (s) => {
      const out: Code[] = [];
      for (let j = 0; j < s.length; ) {
        let len = 1;
        for (let l = 1; l <= 4 && j + l <= s.length; l++) {
          const fits = cm.ranges.some((r) => r.len === l && r.lo.every((lo, k) => s[j + k]! >= lo && s[j + k]! <= r.hi[k]!));
          if (fits) {
            len = l;
            break;
          }
        }
        const b = s.subarray(j, j + len);
        const v = value(b);
        const hit = cm.cids.find((c) => c.len === len && v >= c.lo && v <= c.hi);
        out.push({ bytes: b, w: widthOf(hit ? hit.cid + v - hit.lo : undefined), space: false });
        j += len;
      }
      return out;
    },
  };
}

// ---------------------------------------------------------- the interpreter

/** Where a translation goes: what of the page it takes (area), the block it
 * translates (own), and any original PDF underline rules attributed to it,
 * all in top-left page units. */
export interface Zone {
  area: Rect;
  own: Rect;
  underlines?: readonly Rect[];
}

interface State {
  ctm: M;
  lw: number;
  clip: Rule | null;
  font: Font | null;
  size: number;
  tc: number;
  tw: number;
  th: number;
  tl: number;
  rise: number;
  tr: number;
}

interface Glyph {
  bytes: Uint8Array;
  /** What it moves the text by, at the text's scale, before the
   * horizontal scaling: width × size + Tc (+ Tw). */
  adv: number;
  gone: boolean;
}
type Part = { glyph: Glyph } | { num: number };

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** The slack, in page units, around a block for the centre of a glyph: what
 * rounding leaves between the boxes of the layout and the glyphs. */
const SLACK = 0.5;
/** Where a glyph's centre is, as a share of the size above its baseline:
 * about half way up a lowercase letter. */
const MID = 0.3;
/** The width taken for a glyph whose font does not tell, as a share of the size. */
const GUESS_W = 0.5;
/** How deep forms are followed into forms. */
const MAX_DEPTH = 12;

const inside = (r: Rect, x: number, y: number) => x >= r.x - SLACK && x <= r.x + r.w + SLACK && y >= r.y - SLACK && y <= r.y + r.h + SLACK;

/** fmt writes a number for a content stream: no exponent, no more digits
 * than show. */
function fmt(v: number): string {
  const s = (Math.round(v * 10000) / 10000).toFixed(4).replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
}
const hexOf = (b: number[]) => "<" + b.map((x) => x.toString(16).padStart(2, "0")).join("") + ">";

/** rewrite is a text-showing operator without the glyphs gone, as TJ
 * arrays: their place left as numbers that move the text by as much
 * (exact), or, when that is not known, the glyphs drawn invisibly. */
function rewrite(parts: Part[], size: number, tr: number, exact: boolean): string {
  if (exact) {
    const items: string[] = [];
    let bytes: number[] = [];
    let pending = 0;
    const flushBytes = () => {
      if (bytes.length) items.push(hexOf(bytes));
      bytes = [];
    };
    const flushNum = () => {
      if (Math.abs(pending) > 1e-4) items.push(fmt(pending));
      pending = 0;
    };
    for (const p of parts) {
      if ("num" in p) {
        flushBytes();
        pending += p.num;
      } else if (p.glyph.gone) {
        flushBytes();
        pending -= (p.glyph.adv * 1000) / size;
      } else {
        flushNum();
        bytes.push(...p.glyph.bytes);
      }
    }
    flushBytes();
    flushNum();
    return items.length ? `[${items.join(" ")}] TJ` : "";
  }
  const out: string[] = [];
  let group: string[] = [];
  let bytes: number[] = [];
  let gone: boolean | undefined;
  const flush = () => {
    if (bytes.length) group.push(hexOf(bytes));
    bytes = [];
    if (group.length) out.push(gone ? `3 Tr [${group.join(" ")}] TJ ${fmt(tr)} Tr` : `[${group.join(" ")}] TJ`);
    group = [];
  };
  for (const p of parts) {
    if ("num" in p) {
      if (bytes.length) group.push(hexOf(bytes));
      bytes = [];
      group.push(fmt(p.num));
      continue;
    }
    if (gone !== undefined && p.glyph.gone !== gone) flush();
    gone = p.glyph.gone;
    bytes.push(...p.glyph.bytes);
  }
  flush();
  return out.join(" ");
}

/** decode reads a stream's bytes, decoded. */
function decode(s: PDFObject | undefined): Uint8Array {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  const unencoded = (s as { getUnencodedContents?: () => Uint8Array } | undefined)?.getUnencodedContents;
  if (s instanceof PDFStream && unencoded) return unencoded.call(s);
  if (s instanceof PDFStream) return s.getContents();
  throw new Error("not a stream");
}

/** splice puts edits, in order and apart, into bytes. */
function splice(bytes: Uint8Array, edits: Edit[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const e of edits) {
    // Apart from what is next to it: "Td(a)'" becomes "Td T* … TJ".
    parts.push(bytes.subarray(at, e.start), enc.encode(` ${e.text} `));
    at = e.end;
  }
  parts.push(bytes.subarray(at));
  const out = new Uint8Array(parts.reduce((k, p) => k + p.length, 0));
  let k = 0;
  for (const p of parts) {
    out.set(p, k);
    k += p.length;
  }
  return out;
}

class Stripper {
  private fonts = new Map<PDFObject, Font | null>();
  private underlines: Rect[];
  /** For each zone, the glyphs taken off it that were drawn, in its own block. */
  readonly found: number[];
  constructor(
    private ctx: PDFContext,
    private t: number[],
    private zones: Zone[],
    private others: Rect[],
  ) {
    this.found = zones.map(() => 0);
    this.underlines = zones.flatMap((z) => z.underlines ?? []);
  }

  private fontOf(ref: PDFObject | undefined): Font | null {
    if (!ref) return null;
    if (this.fonts.has(ref)) return this.fonts.get(ref)!;
    let f: Font | null = null;
    const d = ref instanceof PDFRef ? this.ctx.lookup(ref) : ref;
    try {
      if (d instanceof PDFDict) f = d.get(NAMES.Subtype) === NAMES.Type0 ? compositeFont(d, this.ctx) : simpleFont(d);
    } catch {
      f = null;
    }
    this.fonts.set(ref, f);
    return f;
  }

  /** zoneOf is the zone a glyph centred at (x, y) in page units goes from:
   * one whose area it is in, and in its own block or else in no other
   * block; -1 if none. */
  private zoneOf(x: number, y: number): number {
    for (let z = 0; z < this.zones.length; z++) {
      const { area, own } = this.zones[z]!;
      if (!inside(area, x, y)) continue;
      if (inside(own, x, y)) return z;
      if (!this.others.some((o) => inside(o, x, y))) return z;
    }
    return -1;
  }

  /** walk reads a content stream with the resources it draws with, from the
   * state st, and tells the edits that take its glyphs off. */
  walk(bytes: Uint8Array, res: PDFDict | undefined, start: State, depth: number, forms: Set<PDFObject>): Edit[] {
    const ops = parseOps(bytes);
    const edits: Edit[] = [];
    const stack: State[] = [];
    let st: State = { ...start };
    let tm: M = ID;
    let tlm: M = ID;
    const fonts = res?.lookupMaybe(NAMES.Font, PDFDict);
    const states = res?.lookupMaybe(NAMES.ExtGState, PDFDict);
    const xobjects = res?.lookupMaybe(NAMES.XObject, PDFDict);
    const n = (a: Operand | undefined) => (typeof a === "number" ? a : 0);
    const nextLine = () => {
      tlm = shift(0, -st.tl, tlm);
      tm = tlm;
    };

    interface Subpath {
      ops: Op[];
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      curved: boolean;
    }
    let subpaths: Subpath[] = [];
    let pendingClip = false;
    const resetPath = () => {
      subpaths = [];
      pendingClip = false;
    };
    const addPt = (sub: Subpath, x: number, y: number) => {
      sub.x0 = Math.min(sub.x0, x);
      sub.y0 = Math.min(sub.y0, y);
      sub.x1 = Math.max(sub.x1, x);
      sub.y1 = Math.max(sub.y1, y);
    };
    const startSub = (op: Op, x0: number, y0: number, x1 = x0, y1 = y0) => {
      subpaths.push({ ops: [op], x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1), curved: false });
    };
    const applyClip = () => {
      if (!pendingClip || !subpaths.length) return;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const s of subpaths) {
        x0 = Math.min(x0, s.x0);
        y0 = Math.min(y0, s.y0);
        x1 = Math.max(x1, s.x1);
        y1 = Math.max(y1, s.y1);
      }
      st.clip = intersectClip(st.clip, boxOf(times(st.ctm, this.t as M), x0, y0, x1, y1));
    };
    const paintPath = (o: Op, strokedOnly: boolean) => {
      const hadClip = pendingClip;
      applyClip();
      if (this.underlines.length && subpaths.length) {
        const m = times(st.ctm, this.t as M);
        const sx = Math.hypot(m[0], m[1]);
        const sy = Math.hypot(m[2], m[3]);
        const upright = sx > 0 && sy > 0 && Math.abs(m[1]) <= 0.01 * sx && Math.abs(m[2]) <= 0.01 * sy;
        if (upright) {
          const thick = strokedOnly ? st.lw * sy : 0;
          const c = st.clip;
          const matched = subpaths.map((sub) => {
            if (sub.curved) return false;
            const b = boxOf(m, sub.x0, sub.y0, sub.x1, sub.y1);
            const r: Rule = { x0: b.x0, x1: b.x1, y0: b.y0 - thick / 2, y1: b.y1 + thick / 2 };
            if (c) {
              const mid = (r.y0 + r.y1) / 2;
              if (mid < c.y0 || mid > c.y1) return false;
              r.x0 = Math.max(r.x0, c.x0);
              r.x1 = Math.min(r.x1, c.x1);
            }
            return matchesUnderline(r, this.underlines);
          });
          const hits = matched.filter(Boolean).length;
          if (hits === subpaths.length) {
            edits.push({ start: o.start, end: o.end, text: "n" });
          } else if (hits > 0) {
            if (hadClip) {
              const kept = subpaths
                .filter((_, i) => !matched[i])
                .flatMap((sub) => sub.ops.map((op) => latin1(bytes, op.start, op.end)))
                .join(" ");
              edits.push({ start: o.start, end: o.end, text: `n ${kept} ${o.op}` });
            } else {
              for (let i = 0; i < subpaths.length; i++) {
                if (!matched[i]) continue;
                for (const op of subpaths[i]!.ops) edits.push({ start: op.start, end: op.end, text: "" });
              }
            }
          }
        }
      }
      resetPath();
    };

    const show = (op: Op, items: Operand[], prefix: string) => {
      const font = st.font;
      const size = st.size;
      const parts: Part[] = [];
      const takeable = st.tr <= 3;
      let gone = 0;
      let known = !!font && !font.vertical && size !== 0;
      for (const it of items) {
        if (typeof it === "number") {
          parts.push({ num: it });
          if (font?.vertical) tm = shift(0, (-it / 1000) * size, tm);
          else tm = shift((-it / 1000) * size * st.th, 0, tm);
          continue;
        }
        if (!(it instanceof Uint8Array)) continue;
        const codes = font ? font.codes(it) : [{ bytes: it, w: undefined, space: false }];
        for (const c of codes) {
          const w = c.w ?? GUESS_W * (font ? 1 : c.bytes.length);
          if (c.w === undefined) known = false;
          const adv = w * size + st.tc + (c.space ? st.tw : 0);
          // Its centre, in text space, then on the page.
          const [cx, cy] = font?.vertical ? [0, -size / 2] : [(w * size * st.th) / 2, st.rise + MID * size];
          const [ux, uy] = apply(times(tm, st.ctm), cx, cy);
          const [px, py] = apply(this.t, ux, uy);
          const z = takeable ? this.zoneOf(px, py) : -1;
          const g: Glyph = { bytes: c.bytes, adv, gone: z >= 0 };
          if (g.gone) {
            gone++;
            if (st.tr !== 3 && inside(this.zones[z]!.own, px, py)) this.found[z]!++;
          }
          parts.push({ glyph: g });
          if (font?.vertical) tm = shift(0, -size + st.tc, tm);
          else tm = shift(adv * st.th, 0, tm);
        }
      }
      if (!gone) return;
      const body = rewrite(parts, size, st.tr, known);
      edits.push({ start: op.start, end: op.end, text: [prefix, body].filter(Boolean).join(" ") });
    };

    for (const o of ops) {
      const a = o.args;
      switch (o.op) {
        case "q":
          resetPath();
          stack.push({ ...st });
          break;
        case "Q":
          resetPath();
          if (stack.length) st = stack.pop()!;
          break;
        case "cm":
          resetPath();
          if (a.length === 6) st.ctm = times(a.map(n) as M, st.ctm);
          break;
        case "w":
          st.lw = n(a[0]);
          break;
        case "m":
          startSub(o, n(a[0]), n(a[1]));
          break;
        case "l": {
          const curSub = subpaths[subpaths.length - 1];
          if (curSub) {
            curSub.ops.push(o);
            addPt(curSub, n(a[0]), n(a[1]));
          }
          break;
        }
        case "c": {
          const curSub = subpaths[subpaths.length - 1];
          if (curSub) {
            curSub.curved = true;
            curSub.ops.push(o);
            addPt(curSub, n(a[0]), n(a[1]));
            addPt(curSub, n(a[2]), n(a[3]));
            addPt(curSub, n(a[4]), n(a[5]));
          }
          break;
        }
        case "v":
        case "y": {
          const curSub = subpaths[subpaths.length - 1];
          if (curSub) {
            curSub.curved = true;
            curSub.ops.push(o);
            addPt(curSub, n(a[0]), n(a[1]));
            addPt(curSub, n(a[2]), n(a[3]));
          }
          break;
        }
        case "h": {
          const curSub = subpaths[subpaths.length - 1];
          if (curSub) curSub.ops.push(o);
          break;
        }
        case "re": {
          const rx = n(a[0]);
          const ry = n(a[1]);
          startSub(o, rx, ry, rx + n(a[2]), ry + n(a[3]));
          break;
        }
        case "W":
        case "W*":
          pendingClip = true;
          break;
        case "n":
          applyClip();
          resetPath();
          break;
        case "S":
        case "s":
          paintPath(o, true);
          break;
        case "f":
        case "F":
        case "f*":
        case "B":
        case "B*":
        case "b":
        case "b*":
          paintPath(o, false);
          break;
        case "BT":
          resetPath();
          tm = ID;
          tlm = ID;
          break;
        case "Tf": {
          const name = a[0];
          st.font = name instanceof Name ? this.fontOf(fonts?.get(PDFName.of(name.name))) : null;
          st.size = n(a[1]);
          break;
        }
        case "gs": {
          const name = a[0];
          const g = name instanceof Name ? states?.lookupMaybe(PDFName.of(name.name), PDFDict) : undefined;
          const f = g?.lookupMaybe(NAMES.Font, PDFArray);
          if (f) {
            st.font = this.fontOf(f.get(0));
            st.size = num(f.lookup(1)) ?? st.size;
          }
          const lw = num(g?.lookup(NAMES.LW));
          if (lw !== undefined) st.lw = lw;
          break;
        }
        case "Tc":
          st.tc = n(a[0]);
          break;
        case "Tw":
          st.tw = n(a[0]);
          break;
        case "Tz":
          st.th = n(a[0]) / 100;
          break;
        case "TL":
          st.tl = n(a[0]);
          break;
        case "Ts":
          st.rise = n(a[0]);
          break;
        case "Tr":
          st.tr = n(a[0]);
          break;
        case "Td":
          tlm = shift(n(a[0]), n(a[1]), tlm);
          tm = tlm;
          break;
        case "TD":
          st.tl = -n(a[1]);
          tlm = shift(n(a[0]), n(a[1]), tlm);
          tm = tlm;
          break;
        case "Tm":
          if (a.length === 6) tlm = tm = a.map(n) as M;
          break;
        case "T*":
          nextLine();
          break;
        case "Tj":
          show(o, [a[0] ?? new Uint8Array()], "");
          break;
        case "TJ":
          show(o, Array.isArray(a[0]) ? a[0] : [], "");
          break;
        case "'":
          nextLine();
          show(o, [a[0] ?? new Uint8Array()], "T*");
          break;
        case '"':
          st.tw = n(a[0]);
          st.tc = n(a[1]);
          nextLine();
          show(o, [a[2] ?? new Uint8Array()], `${fmt(st.tw)} Tw ${fmt(st.tc)} Tc T*`);
          break;
        case "Do": {
          resetPath();
          const name = a[0];
          if (!(name instanceof Name) || !xobjects || depth >= MAX_DEPTH) break;
          const ref = xobjects.get(PDFName.of(name.name));
          const x = ref instanceof PDFRef ? this.ctx.lookup(ref) : ref;
          if (!(x instanceof PDFStream) || x.dict.get(NAMES.Subtype) !== NAMES.Form || forms.has(x)) break;
          const edit = this.form(x, name.name, xobjects, res, st, depth, forms);
          if (edit) edits.push({ start: o.start, end: o.end, text: edit });
          break;
        }
      }
    }
    return edits;
  }

  /** form follows a form a stream draws, from the state st, and, if it has
   * glyphs to take off, makes a copy without them, under a name of its own
   * in xobjects: the form may be drawn elsewhere, on this page or another,
   * where its glyphs stay. It tells the operator that draws the copy. */
  private form(x: PDFStream, name: string, xobjects: PDFDict, res: PDFDict | undefined, st: State, depth: number, forms: Set<PDFObject>): string | null {
    let edits: Edit[];
    let body: Uint8Array;
    try {
      body = decode(x);
      const m = x.dict.lookupMaybe(NAMES.Matrix, PDFArray);
      const matrix = (m?.size() === 6 ? m.asArray().map((v) => num(v) ?? 0) : ID) as M;
      const ctm = times(matrix, st.ctm);
      const bb = x.dict.lookupMaybe(NAMES.BBox, PDFArray);
      let clip = st.clip;
      if (bb?.size() === 4) {
        const b = bb.asArray().map((v) => num(v) ?? 0);
        clip = intersectClip(clip, boxOf(times(ctm, this.t as M), b[0]!, b[1]!, b[2]!, b[3]!));
      }
      // A form without resources of its own draws with those of what draws it.
      const own = x.dict.lookupMaybe(NAMES.Resources, PDFDict) ?? res;
      edits = this.walk(body, own, { ...st, ctm, clip }, depth + 1, new Set([...forms, x]));
    } catch {
      // A form that cannot be read keeps its glyphs: the blocks over them
      // find none, and are covered instead.
      return null;
    }
    if (!edits.length) return null;
    const copy = this.ctx.flateStream(splice(body, edits));
    for (const [k, v] of x.dict.entries()) if (k !== NAMES.Length && k !== NAMES.Filter && k !== NAMES.DecodeParms) copy.dict.set(k, v);
    let fresh = `${name}.t`;
    for (let k = 1; xobjects.has(PDFName.of(fresh)); k++) fresh = `${name}.t${k}`;
    xobjects.set(PDFName.of(fresh), this.ctx.register(copy));
    return `/${fresh.replace(/[^!-~]|[#()<>[\]{}/%]/g, (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"))} Do`;
  }
}

/**
 * stripText takes off a page the glyphs that lie in zones (see Zone), from
 * its content and the forms it draws, which t, pdf.js's viewport transform
 * at scale 1, places in top-left page units. A glyph in an area but in
 * another block than the zone's (others) stays. The page gets a content
 * stream of its own, and forms copies of their own; nothing the page shares
 * with others changes.
 *
 * It tells, for each zone, how many drawn glyphs it took off its own block:
 * none for a block whose words are not text (outlines, an image, a scan
 * under invisible text). It throws if the page's content cannot be read.
 */
export function stripText(page: PDFPage, t: number[], zones: Zone[], others: Rect[]): number[] {
  const ctx = page.doc.context;
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => ctx.lookup(r)) : contents ? [contents] : [];
  const parts = streams.map(decode);
  const bytes = new Uint8Array(parts.reduce((k, p) => k + p.length + 1, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    bytes[at + p.length] = 0x0a;
    at += p.length + 1;
  }
  const s = new Stripper(ctx, t, zones, others);
  const start: State = { ctm: ID, lw: 1, clip: null, font: null, size: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, tr: 0 };
  const edits = s.walk(bytes, page.node.Resources(), start, 0, new Set());
  if (edits.length) page.node.set(NAMES.Contents, ctx.register(ctx.flateStream(splice(bytes, edits))));
  return s.found;
}
