// Reading a page's text for paragraph detection, in the app and in
// scripts/layout-dump.ts alike.
import type { PDFPageProxy } from "pdfjs-dist";
import { mul, type PageText, type Rule } from "./layout.ts";
import { anchorLinks, type LinkSource, type PageLink } from "./links.ts";

/** pageText reads a page's text items, their fonts' metrics, and the real
 * names of the fonts, which tell bold and italic text apart.
 *
 * pdf.js names fonts by internal IDs (g_d0_f3) in the text content; the
 * fonts themselves, with their names, reach the main thread only when the
 * page is drawn or its operator list read, and their names only if the
 * document was opened with fontExtraProperties. The operator list also has
 * the thin rules the page draws, which underline text (rulesOf), so it is
 * read for every page, without the annotations' appearances: a link's
 * border is no underline. */
export async function pageText(page: PDFPageProxy): Promise<PageText> {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((x) => "str" in x) as PageText["items"];
  const ids = new Set(items.filter((it) => it.str).map((it) => it.fontName));
  const known = (id: string) => page.commonObjs.has(id);
  const ops = await page.getOperatorList({ annotationMode: ANNOTATIONS_OFF }).catch(() => undefined);
  const rules = ops ? rulesOf(ops.fnArray, ops.argsArray, vp.transform) : [];
  const fonts: NonNullable<PageText["fonts"]> = {};
  for (const id of ids) {
    if (!known(id)) continue;
    const f = page.commonObjs.get(id) as { name?: unknown; bold?: unknown; black?: unknown; italic?: unknown; widths?: unknown; composite?: unknown; type?: unknown } | null;
    if (!f) continue;
    fonts[id] = { name: typeof f.name === "string" ? f.name : undefined, bold: f.bold === true || f.black === true, italic: f.italic === true };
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
    rules,
  };
}

/** pdf.js's AnnotationMode.DISABLE. */
const ANNOTATIONS_OFF = 0;

/** The operators of pdf.js's operator list (its OPS) that rulesOf follows. */
export const OPS = {
  setLineWidth: 2, setGState: 9, save: 10, restore: 11, transform: 12,
  stroke: 20, closeStroke: 21, fill: 22, eoFill: 23, fillStroke: 24, eoFillStroke: 25, closeFillStroke: 26, closeEOFillStroke: 27,
  clip: 29, eoClip: 30, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75, beginAnnotation: 80, endAnnotation: 81, constructPath: 91,
} as const;

/** The parts of a path in constructPath's data (pdf.js's DrawOPS). */
const MOVE = 0, LINE = 1, CURVE = 2, QUAD = 3, CLOSE = 4;

const painted = new Set<number>([
  OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
]);
const stroked = new Set<number>([OPS.stroke, OPS.closeStroke]);

/** Rules thicker than this, in points, underline no text. layout.ts takes
 * those thin for the size of the text they are under. */
const MAX_RULE = 3;

/** What rulesOf keeps of the graphics state: the transform, the line width
 * and the box the clip leaves, in top-left page units (null: none). */
interface GState {
  ctm: number[];
  lw: number;
  clip: Rule | null;
}

/** rulesOf finds the thin horizontal rules a page's operator list draws:
 * each straight piece of a filled or stroked path, a rectangle or a line,
 * wider than it is tall, at most MAX_RULE thick on the page, in top-left
 * page units, as much of it as the clip shows. It follows the transform,
 * through save and restore and into forms (their matrix, and their bbox,
 * which clips), the clip (by its bounds) and the line width, which a
 * stroke adds to the thickness. A path set rotated or skewed, with a
 * curve, or only clipped is none, nor is an annotation's appearance. t is
 * the viewport's transform at scale 1.
 *
 * pdf.js (v6) gives constructPath [op, [data], minMax]: op paints the path
 * (OPS.fill, OPS.stroke, …; OPS.endPath only ends it), data has its parts,
 * MOVE x y, LINE x y, CURVE x1 y1 x2 y2 x y, QUAD x1 y1 x y, CLOSE, and
 * minMax its bounds, in the current transform. A clip or eoClip before it
 * clips to the path. */
export function rulesOf(fns: ArrayLike<number>, args: ArrayLike<unknown>, t: number[]): Rule[] {
  const out: Rule[] = [];
  let g: GState = { ctm: t.slice(), lw: 1, clip: null };
  const stack: GState[] = [];
  let annotation = 0;
  let clipNext = false;
  const clipTo = (b: Rule) => {
    const c = g.clip;
    g.clip = c ? { x0: Math.max(c.x0, b.x0), x1: Math.min(c.x1, b.x1), y0: Math.max(c.y0, b.y0), y1: Math.min(c.y1, b.y1) } : b;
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
      case OPS.constructPath: {
        const op = a?.[0] as number;
        const data = (a?.[1] as ArrayLike<number>[] | undefined)?.[0];
        if (clipNext && data) {
          const b = bounds(data);
          if (b) clipTo(boxOf(g.ctm, b[0], b[1], b[2], b[3]));
        }
        clipNext = false;
        if (annotation || !painted.has(op) || !data) break;
        // Upright only: no rotation or skew.
        const m = g.ctm;
        const sx = Math.hypot(m[0]!, m[1]!);
        const sy = Math.hypot(m[2]!, m[3]!);
        if (!(sx > 0 && sy > 0) || Math.abs(m[1]!) > 0.01 * sx || Math.abs(m[2]!) > 0.01 * sy) break;
        const thick = stroked.has(op) ? g.lw * sy : 0;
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
          if (h <= MAX_RULE && r.x1 - r.x0 > 2 * h && r.x1 - r.x0 > 1) out.push(r);
        });
        break;
      }
    }
  }
  return out;
}

/** boxOf gives the bounds, in the units t maps to, of the box from x0, y0
 * to x1, y1 in the units it maps from. */
function boxOf(t: number[], x0: number, y0: number, x1: number, y1: number): Rule {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]] as const) {
    xs.push(t[0]! * x + t[2]! * y + t[4]!);
    ys.push(t[1]! * x + t[3]! * y + t[5]!);
  }
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

/** bounds gives the bounds of a path's data, curves by their control
 * points, or null if it has no point. */
function bounds(d: ArrayLike<number>): [number, number, number, number] | null {
  let b: [number, number, number, number] | null = null;
  const pt = (x: number, y: number) => {
    if (!b) b = [x, y, x, y];
    else ((b[0] = Math.min(b[0], x)), (b[1] = Math.min(b[1], y)), (b[2] = Math.max(b[2], x)), (b[3] = Math.max(b[3], y)));
  };
  const n = { [MOVE]: 1, [LINE]: 1, [CURVE]: 3, [QUAD]: 2, [CLOSE]: 0 } as Record<number, number>;
  for (let k = 0; k < d.length; ) {
    const pts = n[d[k++]!];
    if (pts === undefined) break;
    for (let j = 0; j < pts; j++, k += 2) pt(d[k]!, d[k + 1]!);
  }
  return b;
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

/** pageLinks reads a page's links, internal ones and URLs, with the words
 * they lie on (anchorLinks), placed by the widths of the fonts' glyphs. */
export async function pageLinks(page: PDFPageProxy): Promise<PageLink[]> {
  const annots = ((await page.getAnnotations()) as (LinkSource & { subtype?: string })[]).filter((a) => a.subtype === "Link" && (a.dest || a.url));
  if (!annots.length) return [];
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((x) => "str" in x) as PageText["items"];
  const ids = new Set(items.filter((it) => it.str).map((it) => it.fontName));
  const known = (id: string) => page.commonObjs.has(id);
  if ([...ids].some((id) => !known(id))) await page.getOperatorList().catch(() => {});
  const widths: Record<string, Record<number, number>> = {};
  for (const id of ids) {
    if (!known(id)) continue;
    // Simple fonts only: a composite font's widths go by CID, not by character.
    const f = page.commonObjs.get(id) as { widths?: unknown; composite?: unknown; type?: unknown } | null;
    if (f && !f.composite && f.type !== "Type3" && f.widths && typeof f.widths === "object") widths[id] = f.widths as Record<number, number>;
  }
  return anchorLinks({ viewportTransform: vp.transform, items, widths }, annots.map((a) => ({ rect: a.rect, dest: a.dest, url: a.url, color: a.color, borderColor: a.borderColor, borderStyle: a.borderStyle })));
}
