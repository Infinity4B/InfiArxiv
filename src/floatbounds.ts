import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { Rect } from "./geom";
import { analyze, linesOf } from "./layout";
import type { PageLink } from "./links";
import { captionFromLines, classifyTarget, destKeyOf, extractTargetLabel, figureCaption, isInternalLink,
  solveFloatBounds, type CropInput, type PreviewBlock } from "./linkpreview";
import type { TranslationDoc } from "./overlay";
import { pageText, visualBoundsOf } from "./pagetext";
import type { DestTarget, PdfView } from "./pdfview";

interface Region {
  input: CropInput;
  box: Rect | null;
  target: DestTarget;
  page: PDFPageProxy;
}

class Regions {
  blocks = new Map<number, Promise<PreviewBlock[]>>();
  visuals = new Map<number, Promise<Rect[]>>();
  captions = new Map<string, Promise<PreviewBlock | null>>();
  targets = new Map<string, Promise<DestTarget | null>>();
  solved = new Map<string, Promise<Region>>();
}

function cached<K, V>(cache: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
  let pending = cache.get(key);
  if (!pending) {
    pending = load().catch(error => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, pending);
  }
  return pending;
}

function visuals(page: PDFPageProxy, ops: Awaited<ReturnType<PDFPageProxy["getOperatorList"]>>) {
  const vp = page.getViewport({ scale: 1 });
  return visualBoundsOf(ops.fnArray, ops.argsArray, vp.transform, vp.width, vp.height);
}

/** One store per Reader. Old requests can only populate their own document's maps. */
export class FloatBoundsStore {
  private docs = new WeakMap<PDFDocumentProxy, Regions>();

  constructor(private translation: () => TranslationDoc | null = () => null) {}

  reset() {
    this.docs = new WeakMap();
  }

  private regions(doc: PDFDocumentProxy) {
    let data = this.docs.get(doc);
    if (!data) this.docs.set(doc, data = new Regions());
    return data;
  }

  async pageBlocks(doc: PDFDocumentProxy, page: number): Promise<PreviewBlock[]> {
    const blocks = this.translation()?.byPage.get(page);
    if (blocks) return blocks;
    const data = this.regions(doc);
    return cached(data.blocks, page, async () => {
      const pdf = await doc.getPage(page);
      const text = await pageText(pdf, ops => {
        data.visuals.set(page, Promise.resolve(visuals(pdf, ops)));
      });
      return analyze([text]).blocks;
    });
  }

  pageVisuals(doc: PDFDocumentProxy, page: number) {
    return cached(this.regions(doc).visuals, page, async () => {
      const pdf = await doc.getPage(page);
      return visuals(pdf, await pdf.getOperatorList({ annotationMode: 0 }));
    });
  }

  rawCaption(doc: PDFDocumentProxy, page: number, targetY: number) {
    return cached(this.regions(doc).captions, page + ":" + targetY, async () => {
      const pdf = await doc.getPage(page);
      const vp = pdf.getViewport({ scale: 1 });
      const tc = await pdf.getTextContent();
      return captionFromLines(linesOf({
        width: vp.width, height: vp.height, viewportTransform: vp.transform,
        items: tc.items.filter(item => "str" in item), styles: tc.styles,
      }), targetY);
    });
  }

  resolveTarget(doc: PDFDocumentProxy, view: PdfView, dest: string | unknown[]) {
    const targets = this.regions(doc).targets;
    const key = destKeyOf(dest);
    return cached(targets, key, async () => {
      const result = await view.resolveDest(dest);
      if (!result) targets.delete(key);
      return result;
    });
  }

  resolveFloatBox(doc: PDFDocumentProxy, link: PageLink, target: DestTarget) {
    const kind = classifyTarget(link);
    const key = [destKeyOf(link.dest!), kind, target.page, target.x, target.y].join("|");
    return cached(this.regions(doc).solved, key, async () => {
      const { page, pageW, pageH, x: targetX, y: targetY } = target;
      const blocks = await this.pageBlocks(doc, page);
      const input: CropInput = { pageW, pageH, targetX, targetY, kind, label: extractTargetLabel(link), blocks };
      if (kind === "figure" || kind === "table") {
        const cap = figureCaption(input);
        const [boxes, fallback] = await Promise.all([
          this.pageVisuals(doc, page),
          cap ? null : this.rawCaption(doc, page, targetY).catch(() => null),
        ]);
        input.visuals = boxes;
        if (fallback) input.blocks = [...blocks, fallback];
      }
      return { input, target, box: solveFloatBounds(input), page: await doc.getPage(page) };
    });
  }
}

export async function resolveOriginalLink(
  view: PdfView,
  page: number,
  pageEl: HTMLElement,
  anchor: HTMLElement,
  annotId: string | undefined,
): Promise<PageLink | null> {
  if (anchor.classList.contains("tr-bleed")) return null;
  const [links, dropped] = await Promise.all([
    view.links.of(page),
    view.links.dropped ? view.links.dropped(page) : Promise.resolve([]),
  ]);
  if (annotId && dropped.some((l) => l.id === annotId)) return null;
  if (!links.length) return null;
  if (annotId) {
    const byId = links.find((l) => l.id === annotId);
    if (byId) return isInternalLink(byId) ? byId : null;
    if (links.some((l) => l.id !== undefined)) return null;
  }
  // Fallback: match by geometric center on the page.
  const pr = pageEl.getBoundingClientRect();
  const doc = view.document;
  if (!doc || !(pr.width > 0 && pr.height > 0)) return null;
  const vp = (await doc.getPage(page)).getViewport({ scale: 1 });
  const ar = anchor.getBoundingClientRect();
  const cx = ((ar.left + ar.width / 2 - pr.left) / pr.width) * vp.width;
  const cy = ((ar.top + ar.height / 2 - pr.top) / pr.height) * vp.height;
  if (dropped.some((l) => cx >= l.rect.x - 2 && cx <= l.rect.x + l.rect.w + 2 && cy >= l.rect.y - 2 && cy <= l.rect.y + l.rect.h + 2)) {
    return null;
  }
  const hit = links.find(
    (l) => isInternalLink(l) && cx >= l.rect.x - 2 && cx <= l.rect.x + l.rect.w + 2 && cy >= l.rect.y - 2 && cy <= l.rect.y + l.rect.h + 2,
  );
  return hit ?? null;
}
