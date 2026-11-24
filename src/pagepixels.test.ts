import { afterEach, describe, expect, it, vi } from "vitest";
import { coversPage, pixelSize, readPagePixels, yieldGpu } from "./pagepixels";

describe("coversPage", () => {
  const page = { left: 100, top: 50, right: 900, bottom: 1085 };

  it("is true of the canvas pdf.js drew the whole page on", () => {
    expect(coversPage(page, page)).toBe(true);
    // Rounded to whole pixels on the screen.
    expect(coversPage({ left: 100.4, top: 49.6, right: 899.5, bottom: 1085.5 }, page)).toBe(true);
  });

  it("is false of a detail view over the part of a page zoomed in that shows", () => {
    // Its class does not tell it (pdf.js sets detailView only with
    // enableOptimizedPartialRendering): the part it covers does.
    expect(coversPage({ left: 100, top: 50, right: 568, bottom: 636 }, page)).toBe(false);
    expect(coversPage({ left: 300, top: 400, right: 900, bottom: 1085 }, page)).toBe(false);
  });

  it("is true of a detail view over all of a page, which is the page drawn whole", () => {
    expect(coversPage({ ...page }, page)).toBe(true);
  });
});

describe("pixelSize", () => {
  it("keeps 1 px per page unit for standard pages and caps poster pages", () => {
    expect(pixelSize(612, 792)).toEqual({ width: 612, height: 792, k: 1 });
    const poster = pixelSize(4000, 4000)!;
    expect(poster.width * poster.height).toBeLessThanOrEqual(1_550_000);
    expect(poster.k).toBeCloseTo(poster.width / 4000);
  });

  it("rejects empty or non-finite dimensions", () => {
    expect(pixelSize(0, 100)).toBeNull();
    expect(pixelSize(100, -1)).toBeNull();
    expect(pixelSize(Number.NaN, 100)).toBeNull();
  });
});

describe("yieldGpu", () => {
  it("resolves true when not aborted and false when aborted before or during wait", async () => {
    expect(await yieldGpu(0)).toBe(true);
    const already = new AbortController();
    already.abort();
    expect(await yieldGpu(10, already.signal)).toBe(false);

    const mid = new AbortController();
    const p = yieldGpu(50, mid.signal);
    mid.abort();
    expect(await p).toBe(false);
  });
});

describe("readPagePixels", () => {
  const origDoc = globalThis.document;
  afterEach(() => {
    globalThis.document = origDoc;
  });

  function installFakeCanvas(onGetImageData: () => ImageData) {
    const created: {
      width: number;
      height: number;
      ctxOpts: unknown[];
      smoothingQuality: string;
      drawn: boolean;
      read: boolean;
    }[] = [];
    globalThis.document = {
      createElement(tag: string) {
        expect(tag).toBe("canvas");
        const rec = { width: 0, height: 0, ctxOpts: [] as unknown[], smoothingQuality: "", drawn: false, read: false };
        created.push(rec);
        const ctx = {
          fillStyle: "",
          imageSmoothingEnabled: false,
          get imageSmoothingQuality() {
            return rec.smoothingQuality;
          },
          set imageSmoothingQuality(v: string) {
            rec.smoothingQuality = v;
          },
          fillRect: vi.fn(),
          drawImage: vi.fn(() => {
            rec.drawn = true;
          }),
          getImageData: vi.fn(() => {
            rec.read = true;
            return onGetImageData();
          }),
        };
        return {
          get width() {
            return rec.width;
          },
          set width(v: number) {
            rec.width = v;
          },
          get height() {
            return rec.height;
          },
          set height(v: number) {
            rec.height = v;
          },
          getContext(_type: string, opts?: unknown) {
            rec.ctxOpts.push(opts);
            return ctx;
          },
        };
      },
    } as unknown as Document;
    return created;
  }

  it("downscales onto a GPU canvas without willReadFrequently, reads back small pixels, and releases it", async () => {
    const img = { data: new Uint8ClampedArray(10 * 20 * 4), width: 10, height: 20 } as ImageData;
    const created = installFakeCanvas(() => img);
    const src = { width: 1000, height: 2000 } as HTMLCanvasElement;
    const res = await readPagePixels(src, 10, 20, { settleMs: 0 });
    expect(res).toEqual({ img, k: 1 });
    expect(created).toHaveLength(1);
    expect(created[0]!.ctxOpts).toEqual([undefined]);
    expect(created[0]!.smoothingQuality).toBe("medium");
    expect(created[0]!.drawn).toBe(true);
    expect(created[0]!.read).toBe(true);
    // Temporary GPU surface is released right after readback.
    expect(created[0]!.width).toBe(0);
    expect(created[0]!.height).toBe(0);
  });

  it("skips getImageData and releases the temporary canvas when aborted during yield", async () => {
    const created = installFakeCanvas(() => {
      throw new Error("getImageData must not be called after abort");
    });
    const src = { width: 1000, height: 2000 } as HTMLCanvasElement;
    const ac = new AbortController();
    const p = readPagePixels(src, 10, 20, { settleMs: 50, signal: ac.signal });
    ac.abort();
    expect(await p).toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0]!.read).toBe(false);
    expect(created[0]!.width).toBe(0);
    expect(created[0]!.height).toBe(0);
  });
});
