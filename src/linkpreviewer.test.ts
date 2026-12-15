import { afterEach, expect, it, vi } from "vitest";
import { LinkPreviewer } from "./linkpreviewer";
import type { TranslationDoc } from "./overlay";
import type { PdfView } from "./pdfview";

vi.mock("pdfjs-dist", () => ({ AnnotationMode: { DISABLE: 0 } }));
vi.mock("./appearance", () => ({ linkPreviewEnabled: { value: true, on: () => () => {} } }));
vi.mock("./night", () => ({ night: { on: () => () => {} } }));
vi.mock("./keys", () => ({}));

afterEach(() => vi.unstubAllGlobals());

it("loads figure operators only for caption anchors and shares them until cache or document changes", async () => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 800 }));
  const blocks = [{ kind: "caption", x: 108, y: 260, w: 396, h: 24, text: "Figure 1: plot" }];
  const preview = new LinkPreviewer(() => ({ byPage: new Map([[1, blocks]]) }) as TranslationDoc);
  preview["renderCrop"] = async () => null;
  const getOperatorList = vi.fn(async () => ({ fnArray: [], argsArray: [] }));
  const getPage = async () => ({
    getViewport: () => ({ width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] }),
    getOperatorList,
  });
  let doc = { getPage };
  const show = (dest: string, y: number) => preview["show"]({
    anchor: { isConnected: true } as HTMLElement,
    view: {
      document: doc, scale: 1,
      resolveDest: async () => ({ page: 1, pageW: 612, pageH: 792, x: 108, y }),
    } as unknown as PdfView,
    resolveLink: async () => ({ dest, text: "1", label: "1", pre: "", post: "", rect: { x: 0, y: 0, w: 1, h: 1 } }),
  });

  await show("cite.1", 257);
  await show("figure.1", 224); // Exactly 36 pt before the caption.
  expect(getOperatorList).not.toHaveBeenCalled();
  await show("figure.1", 225);
  await show("figure.1", 257);
  expect(getOperatorList).toHaveBeenCalledExactlyOnceWith({ annotationMode: 0 });
  preview.clearCache();
  await show("figure.1", 257);
  doc = { getPage };
  await show("figure.1", 257);
  expect(getOperatorList).toHaveBeenCalledTimes(3);
  preview.dispose();
});
