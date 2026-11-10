// Reading a page's text for paragraph detection, in the app and in
// scripts/layout-dump.ts alike.
import type { PDFPageProxy } from "pdfjs-dist";
import type { PageText } from "./layout";

/** pageText reads a page's text items, their fonts' metrics, and the real
 * names of the fonts, which tell bold and italic text apart.
 *
 * pdf.js names fonts by internal IDs (g_d0_f3) in the text content; the
 * fonts themselves, with their names, reach the main thread only when the
 * page is drawn or its operator list read, and their names only if the
 * document was opened with fontExtraProperties. Fonts are shared across the
 * document, so the operator list is read only for pages with a font not
 * seen yet: a few pages in most papers. */
export async function pageText(page: PDFPageProxy): Promise<PageText> {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((x) => "str" in x) as PageText["items"];
  const ids = new Set(items.filter((it) => it.str).map((it) => it.fontName));
  const known = (id: string) => page.commonObjs.has(id);
  if ([...ids].some((id) => !known(id))) await page.getOperatorList().catch(() => {});
  const fonts: NonNullable<PageText["fonts"]> = {};
  for (const id of ids) {
    if (!known(id)) continue;
    const f = page.commonObjs.get(id) as { name?: unknown; bold?: unknown; black?: unknown; italic?: unknown } | null;
    if (!f) continue;
    fonts[id] = { name: typeof f.name === "string" ? f.name : undefined, bold: f.bold === true || f.black === true, italic: f.italic === true };
  }
  return {
    width: vp.width,
    height: vp.height,
    viewportTransform: vp.transform,
    items,
    styles: tc.styles as PageText["styles"],
    fonts,
  };
}
