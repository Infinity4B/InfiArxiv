// Reading a page's text for paragraph detection, in the app and in
// scripts/layout-dump.ts alike.
import type { PDFPageProxy } from "pdfjs-dist";
import { parseHex } from "./backdrop.ts";
import { boxOf, intersectClip, mul, pathBounds, type Rect } from "./geom.ts";
import type { Frame, PageText, Rule, TextItem } from "./layout.ts";
import { anchorLinks, filterBleedLinks, type BleedFilterResult, type LinkSource, type PageLink } from "./links.ts";

/** pageText reads a page's text items, their fonts' metrics, and the real
 * names of the fonts, which tell bold, italic and monospaced text apart.
 *
 * pdf.js names fonts by internal IDs (g_d0_f3) in the text content; the
 * fonts themselves, with their names, reach the main thread only when the
 * page is drawn or its operator list read, and their names only if the
 * document was opened with fontExtraProperties. The operator list also has
 * what the text content leaves out (paintOf): the thin rules the page
 * draws, which underline text, the boxes and images a figure is made of,
 * whose edges part its labels, and the colour each glyph is drawn in. So it
 * is read for every page, without the annotations' appearances: a link's
 * border is no underline, nor a frame. */
export async function pageText(page: PDFPageProxy, onOperators?: (ops: Awaited<ReturnType<PDFPageProxy["getOperatorList"]>>) => void): Promise<PageText> {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((x) => "str" in x) as PageText["items"];
  const ids = new Set(items.filter((it) => it.str).map((it) => it.fontName));
  const known = (id: string) => page.commonObjs.has(id);
  const ops = await page.getOperatorList({ annotationMode: ANNOTATIONS_OFF }).catch(() => undefined);
  if (ops) onOperators?.(ops);
  const paint = ops ? paintOf(ops.fnArray, ops.argsArray, vp.transform) : { rules: [], frames: [], glyphs: [] };
  inkItems(items, paint.glyphs);
  // The links' boxes: the words in them are in the links' colour.
  const annots = ((await page.getAnnotations().catch(() => [])) as { subtype?: string; rect?: number[] }[]).filter((a) => a.subtype === "Link" && a.rect?.length === 4);
  const links = annots.map((a) => boxOf(vp.transform, a.rect![0]!, a.rect![1]!, a.rect![2]!, a.rect![3]!));
  const fonts: NonNullable<PageText["fonts"]> = {};
  for (const id of ids) {
    if (!known(id)) continue;
    const f = page.commonObjs.get(id) as { name?: unknown; bold?: unknown; black?: unknown; italic?: unknown; widths?: unknown; composite?: unknown; type?: unknown } | null;
    if (!f) continue;
    const name = typeof f.name === "string" ? f.name : undefined;
    fonts[id] = { name, bold: f.bold === true || f.black === true, italic: f.italic === true, ...(monoName(name ?? "") ? { mono: true } : {}) };
    // Simple fonts only: a composite font's widths go by CID, not by character.
    if (!f.composite && f.type !== "Type3" && f.widths && typeof f.widths === "object") fonts[id].widths = f.widths as Record<number, number>;
  }
  return {
    width: vp.width,
    height: vp.height,
    viewportTransform: vp.transform,
    items,
    styles: tc.styles as PageText["styles"],
    fonts,
    rules: paint.rules,
    frames: paint.frames,
    links,
  };
}

/** monoName reports whether a font's name ("ABCDEF+Consolas") is that of a
 * monospaced face, as code is set in: Courier and its clones, the
 * typewriter faces of TeX (Computer Modern's CMTT, cm-super's SFTT and
 * ECTT, Latin Modern Mono, txfonts' txtt, Inconsolata's zi4), and the
 * programmers' fonts of the systems and editors. pdf.js's own isMonospace
 * is not to be trusted: a subset of one glyph (a colon) has all its widths
 * alike. */
export function monoName(name: string): boolean {
  const n = name.replace(/^[A-Z]{6}\+/, "");
  return (
    /mono(?!type)|courier|typewriter|consol|menlo|inconsolata|lucidaconsole|andale|lettergothic|cousine|sourcecode|firacode|jetbrains|cascadia|sfmono/i.test(n.replace(/[\s_-]/g, "")) ||
    /^(?:CMTT|CMSLTT|CMITT|CMTCSC|SFTT|SFIT|SFST|ECTT|ECIT|ECST|TCTT|LMTypewriter|LMMono|rtxtt|txtt|t1xtt|pcrr|ul9r|zi4|NimbusMon|BeraSansMono|TeXGyreCursor|Hack\b)/i.test(n)
  );
}

/** pdf.js's AnnotationMode.DISABLE. */
const ANNOTATIONS_OFF = 0;

/** The operators of pdf.js's operator list (its OPS) that paintOf follows. */
export const OPS = {
  setLineWidth: 2, setGState: 9, save: 10, restore: 11, transform: 12,
  stroke: 20, closeStroke: 21, fill: 22, eoFill: 23, fillStroke: 24, eoFillStroke: 25, closeFillStroke: 26, closeEOFillStroke: 27,
  clip: 29, eoClip: 30, setTextRenderingMode: 38,
  showText: 44, showSpacedText: 45, nextLineShowText: 46, nextLineSetSpacingShowText: 47,
  setStrokeColor: 52, setStrokeColorN: 53, setFillColor: 54, setFillColorN: 55,
  setStrokeGray: 56, setFillGray: 57, setStrokeRGBColor: 58, setFillRGBColor: 59, setStrokeCMYKColor: 60, setFillCMYKColor: 61,
  shadingFill: 62,
  paintFormXObjectBegin: 74, paintFormXObjectEnd: 75, beginAnnotation: 80, endAnnotation: 81,
  paintImageMaskXObject: 83, paintImageXObject: 85, paintInlineImageXObject: 86, constructPath: 91,
  setStrokeTransparent: 92, setFillTransparent: 93,
} as const;

/** The parts of a path in constructPath's data (pdf.js's DrawOPS). */
const MOVE = 0, LINE = 1, CURVE = 2, QUAD = 3, CLOSE = 4;

const filled = new Set<number>([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const stroked = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const strokedOnly = new Set<number>([OPS.stroke, OPS.closeStroke]);
const painted = new Set<number>([...filled, ...stroked]);

/** Rules thicker than this, in points, underline no text. layout.ts takes
 * those thin for the size of the text they are under. */
const MAX_RULE = 3;
/** The smallest frame, in points: a box this tall and wide, or a line this
 * long, upright, no thicker than MAX_RULE. A plot's markers and a glyph
 * drawn as a path are less. */
const MIN_FRAME = 6;
/** The most frames a page keeps, the largest: a heat map's cells are many. */
const MAX_FRAMES = 2000;

/** What paintOf keeps of the graphics state: the transform, the line width,
 * the box the clip leaves, in top-left page units (null: none), the fill
 * and stroke colours ("#rrggbb", "" for a pattern or none), and the text
 * rendering mode (Tr). */
interface GState {
  ctm: number[];
  lw: number;
  clip: Rule | null;
  fill: string;
  stroke: string;
  mode: number;
}

/** A glyph the page draws, as the text content has it: its text (pdf.js's
 * unicode for it), its colour ("#rrggbb", "" if not known or not drawn) and
 * whether it is drawn heavy, filled and stroked as faux bold is. */
export interface Glyph {
  text: string;
  color: string;
  heavy: boolean;
}

/** What paintOf finds a page draws. */
interface Paint {
  rules: Rule[];
  frames: Frame[];
  glyphs: Glyph[];
}

/** hexOf reads a colour operator's arguments as "#rrggbb": pdf.js gives
 * every colour so, converted from its colour space; raw components, gray
 * (1), RGB (3) or CMYK (4), from 0 to 1, are converted here. A pattern's or
 * none is "". */
export function hexOf(a: unknown): string {
  const args = Array.isArray(a) || ArrayBuffer.isView(a) ? Array.from(a as ArrayLike<unknown>) : [];
  if (typeof args[0] === "string") return /^#[0-9a-f]{6}$/i.test(args[0]) ? args[0].toLowerCase() : "";
  if (!args.length || !args.every((x) => typeof x === "number" && Number.isFinite(x))) return "";
  const v = (args as number[]).map((x) => Math.min(1, Math.max(0, x)));
  const [r, g, b] =
    v.length === 1 ? [v[0]!, v[0]!, v[0]!]
    : v.length === 3 ? v
    : v.length === 4 ? [0, 1, 2].map((i) => (1 - v[i]!) * (1 - v[3]!))
    : [];
  if (r === undefined) return "";
  return "#" + [r, g!, b!].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
}

/** A colour paper is: white, or so near it that it does not show. */
const paper = (c: string) => {
  const rgb = parseHex(c);
  return !!rgb && rgb.every((v) => v >= 0xf6);
};

/** rulesOf finds the thin horizontal rules a page's operator list draws
 * (paintOf). t is the viewport's transform at scale 1. */
export function rulesOf(fns: ArrayLike<number>, args: ArrayLike<unknown>, t: number[]): Rule[] {
  return paintOf(fns, args, t).rules;
}

/** paintOf follows a page's operator list for what the text content does
 * not tell: t is the viewport's transform at scale 1.
 *
 * Its rules are the thin horizontal rules it draws: each straight piece of
 * a filled or stroked path, a rectangle or a line, wider than it is tall,
 * at most MAX_RULE thick on the page, in top-left page units, as much of it
 * as the clip shows.
 *
 * Its frames are what it paints that text may be set in or beside, in
 * paint order: each filled or stroked path at least MIN_FRAME tall and wide
 * (a box, a panel, a shading) or an upright line as long (a figure's
 * divider), each image, and each shading, by their bounds, as much as the
 * clip shows. Each tells whether it shows on the paper (a fill not white, a
 * stroke, an image) and whether it hides what is under it (a fill), as a
 * white panel over a grey one hides the grey one's edges; an image, which
 * may be transparent, is marked one.
 *
 * Its glyphs are those it shows, in order, with their colours: the fill
 * colour, or the stroke colour for text that is only stroked (Tr 1), none
 * for invisible text (Tr 3); and heavy for text filled and stroked (Tr 2),
 * which is how faux bold is drawn.
 *
 * It follows the transform, through save and restore and into forms (their
 * matrix, and their bbox, which clips), the clip (by its bounds), the line
 * width, which a stroke adds to the thickness, the colours and the text
 * rendering mode. A path set rotated or skewed, or with a curve, makes no
 * rule (a rounded box is still a frame), a path only clipped nothing, nor
 * does an annotation's appearance.
 *
 * pdf.js (v6) gives constructPath [op, [data], minMax]: op paints the path
 * (OPS.fill, OPS.stroke, …; OPS.endPath only ends it), data has its parts,
 * MOVE x y, LINE x y, CURVE x1 y1 x2 y2 x y, QUAD x1 y1 x y, CLOSE, and
 * minMax its bounds, in the current transform. A clip or eoClip before it
 * clips to the path. A showText's glyphs are its first argument (the third
 * of nextLineSetSpacingShowText), with the numbers of a TJ's spacing among
 * them. */
export function paintOf(fns: ArrayLike<number>, args: ArrayLike<unknown>, t: number[]): Paint {
  const rules: Rule[] = [];
  const frames: Frame[] = [];
  const glyphs: Glyph[] = [];
  let g: GState = { ctm: t.slice(), lw: 1, clip: null, fill: "#000000", stroke: "#000000", mode: 0 };
  const stack: GState[] = [];
  let annotation = 0;
  let clipNext = false;
  const clipTo = (b: Rule) => {
    g.clip = intersectClip(g.clip, b);
  };
  /** frame adds what is painted in box b, as much as the clip shows. */
  const frame = (b: Rule, fill: boolean, show: boolean, image = false) => {
    const c = g.clip;
    const r = c ? { x0: Math.max(b.x0, c.x0), x1: Math.min(b.x1, c.x1), y0: Math.max(b.y0, c.y0), y1: Math.min(b.y1, c.y1) } : { ...b };
    const w = r.x1 - r.x0;
    const h = r.y1 - r.y0;
    if (!(w > 0 && h > 0) || Math.max(w, h) < MIN_FRAME || (Math.min(w, h) < MIN_FRAME && (Math.min(w, h) > MAX_RULE || h < w))) return;
    frames.push({ ...r, fill, shows: show, ...(image ? { image } : {}) });
  };
  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]!;
    const a = args[i] as unknown[] | null;
    switch (fn) {
      case OPS.save:
        stack.push({ ...g });
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        g = stack.pop() ?? g;
        break;
      case OPS.transform:
        g.ctm = mul(g.ctm, a as number[]);
        break;
      case OPS.paintFormXObjectBegin: {
        stack.push({ ...g });
        const m = a?.[0] as ArrayLike<number> | null | undefined;
        if (m && m.length === 6) g.ctm = mul(g.ctm, Array.from(m));
        const b = a?.[1] as ArrayLike<number> | null | undefined;
        if (b && b.length === 4) clipTo(boxOf(g.ctm, b[0]!, b[1]!, b[2]!, b[3]!));
        break;
      }
      case OPS.setLineWidth:
        g.lw = Number(a?.[0]) || 0;
        break;
      case OPS.setGState:
        for (const [k, v] of (a?.[0] as [string, unknown][] | undefined) ?? []) if (k === "LW" && typeof v === "number") g.lw = v;
        break;
      case OPS.setFillRGBColor:
      case OPS.setFillGray:
      case OPS.setFillCMYKColor:
      case OPS.setFillColor:
      case OPS.setFillColorN:
        g.fill = hexOf(a);
        break;
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeGray:
      case OPS.setStrokeCMYKColor:
      case OPS.setStrokeColor:
      case OPS.setStrokeColorN:
        g.stroke = hexOf(a);
        break;
      case OPS.setFillTransparent:
        g.fill = "";
        break;
      case OPS.setStrokeTransparent:
        g.stroke = "";
        break;
      case OPS.setTextRenderingMode:
        g.mode = Number(a?.[0]) || 0;
        break;
      case OPS.clip:
      case OPS.eoClip:
        clipNext = true;
        break;
      case OPS.beginAnnotation:
        annotation++;
        break;
      case OPS.endAnnotation:
        annotation = Math.max(0, annotation - 1);
        break;
      case OPS.showText:
      case OPS.showSpacedText:
      case OPS.nextLineShowText:
      case OPS.nextLineSetSpacingShowText: {
        if (annotation) break;
        const list = a?.[fn === OPS.nextLineSetSpacingShowText ? 2 : 0];
        if (!Array.isArray(list)) break;
        const mode = g.mode & 3;
        const color = mode === 3 ? "" : mode === 1 ? g.stroke : g.fill;
        for (const x of list as unknown[]) {
          const text = (x as { unicode?: unknown } | null)?.unicode;
          if (typeof text === "string" && text.trim()) glyphs.push({ text, color, heavy: mode === 2 });
        }
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
        if (!annotation) frame(boxOf(g.ctm, 0, 0, 1, 1), false, true, true);
        break;
      case OPS.shadingFill:
        if (!annotation && g.clip) frame(g.clip, true, true);
        break;
      case OPS.constructPath: {
        const op = a?.[0] as number;
        const data = (a?.[1] as ArrayLike<number>[] | undefined)?.[0];
        if (clipNext && data) {
          const b = pathBounds(data);
          if (b) clipTo(boxOf(g.ctm, b[0], b[1], b[2], b[3]));
        }
        clipNext = false;
        if (annotation || !painted.has(op) || !data) break;
        const m = g.ctm;
        const sx = Math.hypot(m[0]!, m[1]!);
        const sy = Math.hypot(m[2]!, m[3]!);
        // Upright only: no rotation or skew.
        const upright = sx > 0 && sy > 0 && Math.abs(m[1]!) <= 0.01 * sx && Math.abs(m[2]!) <= 0.01 * sy;
        const fills = filled.has(op);
        // A line width of 0 is the thinnest line the device draws: it shows.
        const strokes = stroked.has(op);
        const b = pathBounds(data);
        if (b) {
          const box = boxOf(m, b[0], b[1], b[2], b[3]);
          const half = strokes ? (g.lw * Math.max(sx, sy)) / 2 : 0;
          const show = (fills && !paper(g.fill)) || (strokes && !paper(g.stroke));
          frame({ x0: box.x0 - half, x1: box.x1 + half, y0: box.y0 - half, y1: box.y1 + half }, fills, show);
        }
        if (!upright) break;
        const thick = strokedOnly.has(op) ? g.lw * sy : 0;
        const c = g.clip;
        pieces(data, (x0, y0, x1, y1) => {
          const b = boxOf(m, x0, y0, x1, y1);
          const r: Rule = { x0: b.x0, x1: b.x1, y0: b.y0 - thick / 2, y1: b.y1 + thick / 2 };
          if (c) {
            // Hidden, or cut short, by the clip.
            const mid = (r.y0 + r.y1) / 2;
            if (mid < c.y0 || mid > c.y1) return;
            r.x0 = Math.max(r.x0, c.x0);
            r.x1 = Math.min(r.x1, c.x1);
          }
          const h = r.y1 - r.y0;
          if (h <= MAX_RULE && r.x1 - r.x0 > 2 * h && r.x1 - r.x0 > 1) rules.push(r);
        });
        break;
      }
    }
  }
  if (frames.length > MAX_FRAMES) {
    const area = (f: Frame) => (f.x1 - f.x0) * (f.y1 - f.y0);
    const keep = new Set(frames.slice().sort((p, q) => area(q) - area(p)).slice(0, MAX_FRAMES));
    return { rules, frames: frames.filter((f) => keep.has(f)), glyphs };
  }
  return { rules, frames, glyphs };
}

export type VisualBox = Rect;

/** Preview-only bounds. Unlike layout frames these include tiny markers,
 * curves and horizontal strokes. Form BBoxes also enclose plot labels. */
export function visualBoundsOf(
  fns: ArrayLike<number>, args: ArrayLike<unknown>, viewportTransform: number[], pageW: number, pageH: number,
): VisualBox[] {
  const boxes: Rule[] = [];
  let g = {
    ctm: viewportTransform, clip: { x0: 0, y0: 0, x1: pageW, y1: pageH },
    fill: true, stroke: true, ca: 1, CA: 1,
  };
  const stack: (typeof g)[] = [];
  let clipNext = false;
  function add(bounds: Rule) {
    const r = intersectClip(g.clip, bounds);
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    if (!(w >= 0 && h >= 0 && Math.max(w, h) > 0.5)) return;
    if (w > pageW * 0.96 && h > pageH * 0.92) return;
    // Nearby paths are usually painted together. Bound the lookback even
    // for scatter plots with thousands of isolated points.
    for (let i = boxes.length - 1; i >= Math.max(0, boxes.length - 32); i--) {
      const b = boxes[i]!;
      if (r.x0 > b.x1 + 2 || r.x1 < b.x0 - 2 || r.y0 > b.y1 + 2 || r.y1 < b.y0 - 2) continue;
      b.x0 = Math.min(b.x0, r.x0);
      b.x1 = Math.max(b.x1, r.x1);
      b.y0 = Math.min(b.y0, r.y0);
      b.y1 = Math.max(b.y1, r.y1);
      return;
    }
    boxes.push(r);
  }
  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]!;
    const a = args[i] as unknown[] | null;
    switch (fn) {
      case OPS.save:
        stack.push({ ...g });
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        g = stack.pop() ?? g;
        break;
      case OPS.transform:
        g.ctm = mul(g.ctm, a as number[]);
        break;
      case OPS.paintFormXObjectBegin: {
        stack.push({ ...g });
        const [matrix, bbox] = (a ?? []) as (number[] | null)[];
        if (matrix?.length === 6) g.ctm = mul(g.ctm, matrix);
        if (bbox?.length === 4) {
          g.clip = intersectClip(g.clip, boxOf(g.ctm, bbox[0]!, bbox[1]!, bbox[2]!, bbox[3]!));
          add(g.clip);
        }
        break;
      }
      case OPS.setGState:
        for (const [key, value] of (a?.[0] as [string, number][] | undefined) ?? []) {
          if (key === "ca" || key === "CA") g[key] = value;
        }
        break;
      case OPS.setFillTransparent:
      case OPS.setFillColor:
      case OPS.setFillColorN:
      case OPS.setFillRGBColor:
      case OPS.setFillGray:
      case OPS.setFillCMYKColor:
        g.fill = fn !== OPS.setFillTransparent;
        break;
      case OPS.setStrokeTransparent:
      case OPS.setStrokeColor:
      case OPS.setStrokeColorN:
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeGray:
      case OPS.setStrokeCMYKColor:
        g.stroke = fn !== OPS.setStrokeTransparent;
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
        if (g.ca > 0) add(boxOf(g.ctm, 0, 0, 1, 1));
        break;
      case OPS.shadingFill:
        if (g.ca > 0) add(g.clip);
        break;
      case OPS.clip:
      case OPS.eoClip:
        clipNext = true;
        break;
      case OPS.constructPath: {
        const op = a?.[0] as number;
        const data = (a?.[1] as ArrayLike<number>[] | undefined)?.[0];
        const b = data && pathBounds(data);
        if (b) {
          const r = boxOf(g.ctm, ...b);
          if (clipNext) g.clip = intersectClip(g.clip, r);
          if ((filled.has(op) && g.fill && g.ca > 0) || (stroked.has(op) && g.stroke && g.CA > 0)) add(r);
        }
        clipNext = false;
        break;
      }
    }
  }
  return boxes.map(({ x0, x1, y0, y1 }) => ({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }));
}

/** inkItems gives each text item the colours its glyphs are drawn in, and
 * whether they are drawn heavy (paintOf), by its characters: pdf.js makes
 * the text content of the same glyphs, in the same order, so their
 * characters line up, white space aside, once both are in NFKC (pdf.js
 * writes a ligature's glyph out). A character that does not line up (a
 * glyph the text content left out, or one with no unicode) is looked for a
 * little further on; failing that, it is left without. An item all of one
 * colour, or all heavy or not, has it once (TextItem.color, .heavy); one of
 * several has it for each code unit, a space as the character before it. */
export function inkItems(items: TextItem[], glyphs: readonly Glyph[]) {
  if (!glyphs.length) return;
  const chars: string[] = [];
  const of: number[] = [];
  glyphs.forEach((gl, k) => {
    for (const c of gl.text.normalize("NFKC")) if (!/\s/.test(c)) (chars.push(c), of.push(k));
  });
  let j = 0;
  const LOOK = 48;
  for (const it of items) {
    const s = it.str;
    if (!s) continue;
    const at: (Glyph | undefined)[] = new Array(s.length).fill(undefined);
    // The item's characters, normalised, with the code unit each is from.
    const want: [string, number][] = [];
    for (let k = 0; k < s.length; ) {
      const cp = String.fromCodePoint(s.codePointAt(k)!);
      for (const c of cp.normalize("NFKC")) if (!/\s/.test(c)) want.push([c, k]);
      k += cp.length;
    }
    for (let w = 0; w < want.length; w++) {
      const [c, k] = want[w]!;
      let p = chars[j] === c ? j : -1;
      if (p < 0)
        for (let q = j + 1; q < Math.min(chars.length, j + LOOK); q++) {
          if (chars[q] !== c) continue;
          // Taken up again only where what comes next lines up too.
          let ok = true;
          for (let d = 1; d <= 2 && w + d < want.length; d++) if (chars[q + d] !== want[w + d]![0]) ok = false;
          if (ok) {
            p = q;
            break;
          }
        }
      if (p < 0) continue;
      at[k] ??= glyphs[of[p]!];
      if (s.codePointAt(k)! > 0xffff) at[k + 1] ??= at[k];
      j = p + 1;
    }
    if (!at.some(Boolean)) continue;
    // White space and what did not line up, as the character before it.
    let prev = at.find(Boolean)!;
    for (let k = 0; k < s.length; k++) prev = at[k] ??= prev;
    const colors = at.map((x) => x!.color);
    const heavy = at.map((x) => x!.heavy);
    it.color = colors.every((x) => x === colors[0]) ? colors[0]! : colors;
    it.heavy = heavy.every((x) => x === heavy[0]) ? heavy[0]! : heavy;
  }
}

/** pieces calls box with the bounds of each straight subpath of a path's
 * data, in its own units; a subpath with a curve is left out. */
function pieces(d: ArrayLike<number>, box: (x0: number, y0: number, x1: number, y1: number) => void) {
  let b: number[] | null = null;
  let curved = false;
  const flush = () => {
    if (b && !curved) box(b[0]!, b[1]!, b[2]!, b[3]!);
    b = null;
    curved = false;
  };
  const pt = (x: number, y: number) => {
    if (!b) b = [x, y, x, y];
    else ((b[0] = Math.min(b[0]!, x)), (b[1] = Math.min(b[1]!, y)), (b[2] = Math.max(b[2]!, x)), (b[3] = Math.max(b[3]!, y)));
  };
  for (let k = 0; k < d.length; ) {
    switch (d[k++]) {
      case MOVE:
        flush();
        pt(d[k++]!, d[k++]!);
        break;
      case LINE:
        pt(d[k++]!, d[k++]!);
        break;
      case CURVE:
        curved = true;
        k += 6;
        break;
      case QUAD:
        curved = true;
        k += 4;
        break;
      case CLOSE:
        break;
      default:
        return; // unknown: give up on the rest
    }
  }
  flush();
}

/** glyphsOf reads only the drawn glyphs and their ink colours from a page's
 * operator list, skipping path/frame/rule geometry (faster than paintOf when
 * only text ink colours are needed, e.g. for link colour extraction). */
export function glyphsOf(fns: ArrayLike<number>, args: ArrayLike<unknown>): Glyph[] {
  const glyphs: Glyph[] = [];
  let g = { fill: "#000000", stroke: "#000000", mode: 0 };
  const stack: (typeof g)[] = [];
  let annotation = 0;
  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]!;
    const a = args[i] as unknown[] | null;
    switch (fn) {
      case OPS.save:
      case OPS.paintFormXObjectBegin:
        stack.push({ ...g });
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        g = stack.pop() ?? g;
        break;
      case OPS.setFillRGBColor:
      case OPS.setFillGray:
      case OPS.setFillCMYKColor:
      case OPS.setFillColor:
      case OPS.setFillColorN:
        g.fill = hexOf(a);
        break;
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeGray:
      case OPS.setStrokeCMYKColor:
      case OPS.setStrokeColor:
      case OPS.setStrokeColorN:
        g.stroke = hexOf(a);
        break;
      case OPS.setFillTransparent:
        g.fill = "";
        break;
      case OPS.setStrokeTransparent:
        g.stroke = "";
        break;
      case OPS.setTextRenderingMode:
        g.mode = Number(a?.[0]) || 0;
        break;
      case OPS.beginAnnotation:
        annotation++;
        break;
      case OPS.endAnnotation:
        annotation = Math.max(0, annotation - 1);
        break;
      case OPS.showText:
      case OPS.showSpacedText:
      case OPS.nextLineShowText:
      case OPS.nextLineSetSpacingShowText: {
        if (annotation) break;
        const list = a?.[fn === OPS.nextLineSetSpacingShowText ? 2 : 0];
        if (!Array.isArray(list)) break;
        const mode = g.mode & 3;
        const color = mode === 3 ? "" : mode === 1 ? g.stroke : g.fill;
        for (const x of list as unknown[]) {
          const text = (x as { unicode?: unknown } | null)?.unicode;
          if (typeof text === "string" && text.trim()) glyphs.push({ text, color, heavy: mode === 2 });
        }
        break;
      }
    }
  }
  return glyphs;
}

/** pageLinksResult reads a page's links, internal ones and URLs, with the words
 * they lie on (anchorLinks), placed by the widths of the fonts' glyphs, and
 * separates cross-page bleed pseudo-annotations (filterBleedLinks). */
export async function pageLinksResult(page: PDFPageProxy): Promise<BleedFilterResult> {
  const annots = ((await page.getAnnotations()) as (LinkSource & { subtype?: string })[]).filter((a) => a.subtype === "Link" && (a.dest || a.url));
  if (!annots.length) return { links: [], dropped: [] };
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((x) => "str" in x) as PageText["items"];
  const ids = new Set(items.filter((it) => it.str).map((it) => it.fontName));
  const known = (id: string) => page.commonObjs.has(id);
  const ops = await page.getOperatorList({ annotationMode: ANNOTATIONS_OFF }).catch(() => undefined);
  if (ops) inkItems(items, glyphsOf(ops.fnArray, ops.argsArray));
  else if ([...ids].some((id) => !known(id))) await page.getOperatorList().catch(() => {});
  const widths: Record<string, Record<number, number>> = {};
  for (const id of ids) {
    if (!known(id)) continue;
    // Simple fonts only: a composite font's widths go by CID, not by character.
    const f = page.commonObjs.get(id) as { widths?: unknown; composite?: unknown; type?: unknown } | null;
    if (f && !f.composite && f.type !== "Type3" && f.widths && typeof f.widths === "object") widths[id] = f.widths as Record<number, number>;
  }
  const raw = anchorLinks(
    { viewportTransform: vp.transform, items, widths },
    annots.map((a) => ({ id: a.id, rect: a.rect, dest: a.dest, url: a.url, color: a.color, borderColor: a.borderColor, borderStyle: a.borderStyle })),
  );
  return filterBleedLinks(raw, vp.width, vp.height);
}

/** pageLinks reads a page's links, internal ones and URLs, with cross-page
 * bleed pseudo-annotations filtered out. */
export async function pageLinks(page: PDFPageProxy): Promise<PageLink[]> {
  return (await pageLinksResult(page)).links;
}
