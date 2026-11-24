import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pixels, RGB } from "./backdrop";
import { imageBoxes, keepImages, photoLike, photoLikeSlice, pixelRect, worthKeeping } from "./nightimages";

/** w×h pixels, each from colorAt(i, j). */
function pixels(w: number, h: number, colorAt: (i: number, j: number) => RGB): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) data.set([...colorAt(i, j), 255], (j * w + i) * 4);
  return { data, width: w, height: h };
}

describe("imageBoxes", () => {
  it("reads each image's three corners as the box around it", () => {
    // pdf.js: (left, top), (left, bottom), (right, top), as fractions.
    const boxes = imageBoxes([0.1, 0.2, 0.1, 0.5, 0.6, 0.2]);
    expect(boxes).toHaveLength(1);
    const b = boxes[0]!;
    expect(b.x).toBeCloseTo(0.1);
    expect(b.y).toBeCloseTo(0.2);
    expect(b.w).toBeCloseTo(0.5);
    expect(b.h).toBeCloseTo(0.3);
  });

  it("boxes a rotated image whole", () => {
    // A square turned 45°: corners at the middles of the sides of 0.2..0.6.
    const [b] = imageBoxes([0.4, 0.2, 0.2, 0.4, 0.6, 0.4]);
    expect(b!.x).toBeCloseTo(0.2);
    expect(b!.y).toBeCloseTo(0.2);
    expect(b!.w).toBeCloseTo(0.4);
    expect(b!.h).toBeCloseTo(0.4);
  });

  it("cuts boxes to the page and leaves out those off it, or broken", () => {
    const boxes = imageBoxes([
      -0.1, 0.9, -0.1, 1.2, 0.3, 0.9, // runs off the left and the bottom
      1.2, 0.1, 1.2, 0.3, 1.5, 0.1, // off the page
      NaN, 0, 0, 0, 0, 0,
    ]);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.x).toBe(0);
    expect(boxes[0]!.w).toBeCloseTo(0.3);
    expect(boxes[0]!.y + boxes[0]!.h).toBeCloseTo(1);
  });

  it("reads several images, and none from nothing", () => {
    expect(imageBoxes([])).toEqual([]);
    expect(imageBoxes([0, 0, 0, 0.1, 0.1, 0, 0.5, 0.5, 0.5, 0.7, 0.7, 0.5])).toHaveLength(2);
  });
});

describe("worthKeeping", () => {
  it("keeps figures, not marks nor scanned pages", () => {
    expect(worthKeeping({ x: 0.1, y: 0.1, w: 0.4, h: 0.3 })).toBe(true);
    expect(worthKeeping({ x: 0.1, y: 0.1, w: 0.01, h: 0.3 })).toBe(false);
    expect(worthKeeping({ x: 0, y: 0, w: 1, h: 1 })).toBe(false);
    expect(worthKeeping({ x: 0, y: 0, w: 0.9, h: 0.8 })).toBe(false);
  });
});

describe("photoLike", () => {
  it("is a photo: few of its pixels are white paper", () => {
    const photo = pixels(20, 20, (i, j) => [40 + i * 8, 90 + j * 5, 160 - i * 3]);
    expect(photoLike(photo)).toBe(true);
    // A grey photo, too, and one with a bright sky over a third of it.
    expect(photoLike(pixels(20, 20, (i) => [60 + i * 6, 60 + i * 6, 60 + i * 6]))).toBe(true);
    expect(photoLike(pixels(20, 21, (_, j) => (j < 7 ? [245, 248, 252] : [70, 100, 60])))).toBe(true);
  });

  it("is not a plot, a diagram or a formula set on white paper", () => {
    // A white plot with coloured lines through it.
    const plot = pixels(20, 20, (i, j) => (j === 10 || i === j ? [200, 30, 30] : [255, 255, 255]));
    expect(photoLike(plot)).toBe(false);
    // Off-white paper, as a scan or a JPEG has it.
    expect(photoLike(pixels(10, 10, (i) => (i < 3 ? [20, 20, 20] : [240, 236, 230])))).toBe(false);
  });

  it("is not a photo with nothing in it", () => {
    expect(photoLike({ data: new Uint8ClampedArray(0), width: 0, height: 0 })).toBe(false);
  });

  it("judges each slice of a packed horizontal strip independently", () => {
    // Left 10x10 slice is a colourful photo; right 10x10 slice is a white plot.
    const strip = pixels(20, 10, (i, j) => (i < 10 ? [50 + i * 10, 80 + j * 8, 140] : [255, 255, 255]));
    expect(photoLikeSlice(strip, 0, 10, 10)).toBe(true);
    expect(photoLikeSlice(strip, 10, 10, 10)).toBe(false);
    expect(photoLikeSlice(strip, 15, 10, 10)).toBe(false);
  });
});

describe("pixelRect", () => {
  it("is the box in whole pixels of the canvas", () => {
    expect(pixelRect({ x: 0.1, y: 0.2, w: 0.5, h: 0.25 }, 1000, 2000)).toEqual({ x: 100, y: 400, w: 500, h: 500 });
  });

  it("stays inside the canvas, a pixel at least", () => {
    expect(pixelRect({ x: 0.999, y: 0, w: 0.0001, h: 1 }, 100, 100)).toEqual({ x: 99, y: 0, w: 1, h: 100 });
    expect(pixelRect({ x: 0, y: 0, w: 1, h: 1 }, 10, 10)).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });
});

describe("keepImages async GPU probe (#165)", () => {
  const origDoc = globalThis.document;
  afterEach(() => {
    vi.useRealTimers();
    globalThis.document = origDoc;
  });

  function setupDom(stripPixel: RGB) {
    let getImageDataCalls = 0;
    const ctxOpts: unknown[] = [];
    const appended: unknown[] = [];
    let currentLayer: { remove: ReturnType<typeof vi.fn> } | null = null;

    globalThis.document = {
      createElement(tag: string) {
        if (tag === "div") {
          const children: unknown[] = [];
          const el = {
            className: "",
            style: {} as Record<string, string>,
            setAttribute: vi.fn(),
            appendChild: vi.fn((c: unknown) => children.push(c)),
            remove: vi.fn(() => {
              if (currentLayer === el) currentLayer = null;
            }),
            get childElementCount() {
              return children.length;
            },
          };
          return el;
        }
        let w = 0;
        let h = 0;
        const ctx = {
          fillStyle: "",
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "",
          fillRect: vi.fn(),
          drawImage: vi.fn(),
          getImageData: vi.fn((_x: number, _y: number, gw: number, gh: number) => {
            getImageDataCalls++;
            const data = new Uint8ClampedArray(gw * gh * 4);
            for (let i = 0; i < gw * gh; i++) data.set([...stripPixel, 255], i * 4);
            return { data, width: gw, height: gh };
          }),
        };
        return {
          get width() {
            return w;
          },
          set width(v: number) {
            w = v;
          },
          get height() {
            return h;
          },
          set height(v: number) {
            h = v;
          },
          style: {} as Record<string, string>,
          getContext(_t: string, opts?: unknown) {
            ctxOpts.push(opts);
            return ctx;
          },
        };
      },
    } as unknown as Document;

    const src = { width: 1000, height: 1000, isConnected: true } as unknown as HTMLCanvasElement;
    const wrapper = {
      isConnected: true,
      querySelector(sel: string) {
        if (sel.includes(".night-images")) return currentLayer;
        if (sel.includes("canvas")) return src;
        return null;
      },
      appendChild(el: { remove: ReturnType<typeof vi.fn> }) {
        currentLayer = el;
        appended.push(el);
      },
    };
    const div = {
      closest: () => null,
      querySelector: () => wrapper,
    } as unknown as HTMLElement;

    return { div, getImageDataCalls: () => getImageDataCalls, ctxOpts, appended, hasLayer: () => currentLayer !== null };
  }

  it("defers probing off the synchronous call, uses GPU canvas without willReadFrequently, and deduplicates", async () => {
    vi.useFakeTimers();
    const { div, getImageDataCalls, ctxOpts, appended } = setupDom([40, 80, 140]);
    const coords = [0.1, 0.1, 0.1, 0.4, 0.5, 0.1, 0.6, 0.1, 0.6, 0.4, 0.9, 0.1];
    keepImages(div, coords, true);
    // Nothing read synchronously during onPageRendered.
    expect(getImageDataCalls()).toBe(0);
    expect(appended).toHaveLength(0);

    // Calling again with identical canvas & coords is a no-op.
    keepImages(div, coords, true);
    await vi.advanceTimersByTimeAsync(200);
    // Both candidate boxes packed into one single strip readback, without willReadFrequently.
    expect(getImageDataCalls()).toBe(1);
    expect(ctxOpts[0]).toBeUndefined();
    expect(appended).toHaveLength(1);

    // Calling again after completion with identical canvas & coords does not re-probe.
    keepImages(div, coords, true);
    await vi.advanceTimersByTimeAsync(200);
    expect(getImageDataCalls()).toBe(1);
  });

  it("cancels an in-flight probe cleanly when turned off", async () => {
    vi.useFakeTimers();
    const { div, getImageDataCalls, appended } = setupDom([40, 80, 140]);
    const coords = [0.1, 0.1, 0.1, 0.4, 0.5, 0.1];
    keepImages(div, coords, true);
    keepImages(div, coords, false);
    await vi.advanceTimersByTimeAsync(250);
    expect(getImageDataCalls()).toBe(0);
    expect(appended).toHaveLength(0);
  });
});
