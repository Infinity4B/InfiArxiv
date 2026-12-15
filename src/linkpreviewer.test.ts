import { afterEach, expect, it, vi } from "vitest";
import { FloatBoundsStore } from "./floatbounds";
import { LinkPreviewer } from "./linkpreviewer";
import type { TranslationDoc } from "./overlay";
import type { PdfView } from "./pdfview";

vi.mock("pdfjs-dist", () => ({ AnnotationMode: { DISABLE: 0 } }));
vi.mock("./appearance", () => ({ linkPreviewEnabled: { value: true, on: () => () => {} } }));
vi.mock("./night", () => ({ night: { value: { on: false }, on: () => () => {} } }));
vi.mock("./keys", () => ({ openLayer: () => () => {} }));

afterEach(() => vi.unstubAllGlobals());

it("loads operators for hypcap edge refinement and caption anchors and shares them until cache or document changes", async () => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 800 }));
  const blocks = [{ kind: "caption", x: 108, y: 260, w: 396, h: 24, text: "Figure 1: plot" }];
  const store = new FloatBoundsStore(() => ({ byPage: new Map([[1, blocks]]) }) as TranslationDoc);
  const preview = new LinkPreviewer(store);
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
  expect(getOperatorList).not.toHaveBeenCalled();
  await show("figure.2", 224);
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

it("passes the full preview link to follow and reuses the resolved table without another PDF read", async () => {
  const createElement = () => Object.assign(new EventTarget(), {
    classList: { toggle: vi.fn() }, setAttribute: vi.fn(), appendChild: vi.fn(), append: vi.fn(),
    style: {}, dataset: {}, offsetWidth: 250, offsetHeight: 120, remove: vi.fn(),
  });
  vi.stubGlobal("document", Object.assign(new EventTarget(), { createElement, body: createElement() }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 800 }));
  const cap = { x: 100, w: 400, y: 120, h: 18, kind: "caption", text: "Table 4: Scores" };
  const store = new FloatBoundsStore(() => ({ byPage: new Map([[2, [cap, { ...cap, kind: "cell", y: 145 }]]]) }) as TranslationDoc);
  const getOperatorList = vi.fn(async () => ({ fnArray: [], argsArray: [] }));
  const doc = { getPage: async () => ({
    getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }), getOperatorList,
  }) } as unknown as NonNullable<PdfView["document"]>;
  const target = { page: 2, x: 100, y: 115, pageW: 600, pageH: 800 };
  const link = { dest: [1], label: "4", pre: "Table ", post: "", text: "4", rect: cap };
  const resolveDest = vi.fn(async () => target);
  const follow = vi.fn(async (l: typeof link) => {
    const pos = await store.resolveTarget(doc, view, l.dest);
    return store.resolveFloatBox(doc, l, pos!);
  });
  const view = { document: doc, scale: 1, resolveDest, links: { follow } } as unknown as PdfView;
  const preview = new LinkPreviewer(store);
  preview["renderCrop"] = async () => ({} as HTMLCanvasElement);
  const anchor = { isConnected: true, getBoundingClientRect: () => ({ left: 10, top: 10, right: 20, bottom: 20 }) } as HTMLElement;
  await preview["show"]({ anchor, view, resolveLink: async () => link });
  preview["popup"]!.dispatchEvent(new Event("click"));
  expect(follow).toHaveBeenCalledWith(link);
  expect((await follow.mock.results[0]!.value).box).toMatchObject({ y: 115, h: 48 });
  expect(resolveDest).toHaveBeenCalledOnce();
  expect(getOperatorList).toHaveBeenCalledOnce();
  preview.dispose();
});
