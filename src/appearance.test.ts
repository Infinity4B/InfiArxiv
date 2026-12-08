import { describe, expect, it } from "vitest";
import {
  DEFAULT_FONT,
  FONT_FAMILIES,
  HEITI_BOLD_STROKE,
  PDF_EXPORT_VERSION,
  applyAppearance,
  autoNoteHighlightEnabled,
  autoNoteHighlightOf,
  boldStrokeFor,
  fontOf,
  linkPreviewEnabled,
  linkPreviewOf,
  otherFont,
  pdfFontOf,
  stalePDF,
  themeOf,
  translationFont,
} from "./appearance";

/** A root element's style, as applyAppearance sets it. */
function fakeRoot() {
  const props = new Map<string, string>();
  const style = { colorScheme: "", setProperty: (k: string, v: string) => props.set(k, v) };
  return { root: { style } as unknown as HTMLElement, style, props };
}

describe("themeOf and fontOf", () => {
  it("read the saved choices", () => {
    expect(themeOf({ theme: "dark", translationFont: "heiti" })).toBe("dark");
    expect(themeOf({ theme: "light", translationFont: "heiti" })).toBe("light");
    expect(fontOf({ theme: "dark", translationFont: "heiti" })).toBe("heiti");
  });

  it("fall back to the system theme, Songti, and link preview on", () => {
    expect(themeOf(undefined)).toBe("system");
    expect(themeOf({ theme: "sepia" })).toBe("system");
    expect(fontOf(undefined)).toBe("songti");
    expect(fontOf({ translationFont: "kaiti" })).toBe("songti");
    expect(linkPreviewOf(undefined)).toBe(true);
    expect(linkPreviewOf({ linkPreview: false })).toBe(false);
    expect(linkPreviewOf({ linkPreview: true })).toBe(true);
    expect(autoNoteHighlightOf(undefined)).toBe(true);
    expect(autoNoteHighlightOf({ autoNoteHighlight: false })).toBe(false);
    expect(autoNoteHighlightOf({ autoNoteHighlight: true })).toBe(true);
    expect(DEFAULT_FONT).toBe("songti");
  });
});

describe("the font of kept PDFs", () => {
  it("is Songti for PDFs made before the font could be chosen", () => {
    expect(pdfFontOf({})).toBe("songti");
    expect(pdfFontOf({ pdfFont: "heiti" })).toBe("heiti");
  });

  it("tells when the kept PDFs are in another font", () => {
    expect(otherFont({ file: "translated.zh-Hans.pdf" }, "heiti")).toBe(true);
    expect(otherFont({ file: "translated.zh-Hans.pdf" }, "songti")).toBe(false);
    expect(otherFont({ bilingual: "bilingual.zh-Hans.pdf", pdfFont: "heiti" }, "songti")).toBe(true);
    expect(otherFont({ file: "translated.zh-Hans.pdf", pdfFont: "heiti" }, "heiti")).toBe(false);
    // No PDF yet: nothing to make again, only to make.
    expect(otherFont({}, "heiti")).toBe(false);
  });

  it("marks PDFs stale when font or export rendering version differs", () => {
    // Legacy PDFs without pdfVersion (0) are remade on demand even when font matches.
    expect(stalePDF({ file: "translated.zh-Hans.pdf" }, "songti")).toBe(true);
    expect(stalePDF({ file: "translated.zh-Hans.pdf", pdfFont: "heiti", pdfVersion: 1 }, "heiti")).toBe(true);
    // Current version + matching font is fresh.
    expect(stalePDF({ file: "translated.zh-Hans.pdf", pdfFont: "songti", pdfVersion: PDF_EXPORT_VERSION }, "songti")).toBe(false);
    expect(stalePDF({ file: "translated.zh-Hans.pdf", pdfFont: "heiti", pdfVersion: PDF_EXPORT_VERSION }, "heiti")).toBe(false);
    // Current version + other font is stale.
    expect(stalePDF({ file: "translated.zh-Hans.pdf", pdfFont: "songti", pdfVersion: PDF_EXPORT_VERSION }, "heiti")).toBe(true);
    expect(stalePDF({ bilingual: "bilingual.zh-Hans.pdf", pdfFont: "heiti", pdfVersion: PDF_EXPORT_VERSION }, "songti")).toBe(true);
    // No PDF yet: not stale.
    expect(stalePDF({}, "songti")).toBe(false);
  });

  it("keeps PDF_EXPORT_VERSION in lockstep with internal/library/library.go", async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(path: URL, enc: "utf8"): string };
    const go = fs.readFileSync(new URL("../internal/library/library.go", import.meta.url), "utf8");
    const m = /const PDFExportVersion = (\d+)/.exec(go);
    expect(m, "const PDFExportVersion not found in internal/library/library.go").not.toBeNull();
    expect(Number(m![1])).toBe(PDF_EXPORT_VERSION);
    expect(HEITI_BOLD_STROKE).toBeGreaterThan(0);
  });
});

describe("applyAppearance", () => {
  it("sets the page's color scheme and the font of translations", () => {
    const { root, style, props } = fakeRoot();
    const seen: string[] = [];
    const off = translationFont.on((f) => seen.push(f));
    try {
      applyAppearance({ appearance: { theme: "dark", translationFont: "heiti", linkPreview: false, autoNoteHighlight: false } }, root);
      expect(style.colorScheme).toBe("dark");
      expect(props.get("--tr-font")).toBe(FONT_FAMILIES.heiti);
      expect(translationFont.value).toBe("heiti");
      expect(linkPreviewEnabled.value).toBe(false);
      expect(autoNoteHighlightEnabled.value).toBe(false);
      // The same font again tells no one: the reader fits nothing again.
      applyAppearance({ appearance: { theme: "light", translationFont: "heiti", linkPreview: true, autoNoteHighlight: true } }, root);
      expect(style.colorScheme).toBe("light");
      expect(linkPreviewEnabled.value).toBe(true);
      expect(autoNoteHighlightEnabled.value).toBe(true);
      expect(seen).toEqual(["heiti"]);
      // Following the system leaves the style sheet's color-scheme.
      applyAppearance({ appearance: { theme: "system", translationFont: "songti", linkPreview: true, autoNoteHighlight: true } }, root);
      expect(style.colorScheme).toBe("");
      expect(props.get("--tr-font")).toBe(FONT_FAMILIES.songti);
      expect(seen).toEqual(["heiti", "songti"]);
    } finally {
      off();
      applyAppearance(null, root);
    }
  });
});

describe("the fonts' families and style.css bold rules (#213, #218)", () => {
  it("name the explicit local @font-face aliases first, with macOS then Windows/Linux fallbacks", () => {
    expect(FONT_FAMILIES.songti.startsWith('"InfiSongti", "Songti SC"')).toBe(true);
    expect(FONT_FAMILIES.heiti.startsWith('"InfiHeiti", "PingFang SC", "Heiti SC"')).toBe(true);
    expect(FONT_FAMILIES.songti).toContain('"SimSun", "NSimSun"');
    expect(FONT_FAMILIES.heiti).toContain('"Microsoft YaHei", "DengXian", "SimHei"');
  });

  it("declares local @font-face pairs (with Windows fallbacks), 700 bold weights, and KaTeX bold inheritance in style.css", async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync(path: URL, enc: "utf8"): string };
    const css = fs.readFileSync(new URL("./style.css", import.meta.url), "utf8");
    // Explicit @font-face declarations for Songti (Regular + Black) and Heiti (PingFang SC / STHeiti + Windows fonts).
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"InfiSongti"[^}]*font-weight:\s*400[^}]*STSongti-SC-Regular[^}]*local\("SimSun"\),\s*local\("NSimSun"\)/);
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"InfiSongti"[^}]*font-weight:\s*600 900[^}]*STSongti-SC-Black[^}]*STSongti-SC-Bold/);
    // Songti 600-900 must not map regular SimSun as a bold face, so Windows synthesizes bold weight.
    expect(css).not.toMatch(/@font-face\s*\{[^}]*font-family:\s*"InfiSongti"[^}]*font-weight:\s*600 900[^}]*SimSun/);
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"InfiHeiti"[^}]*font-weight:\s*400[^}]*PingFang SC Regular[^}]*STHeitiSC-Light[^}]*local\("Microsoft YaHei"\),\s*local\("DengXian"\),\s*local\("SimHei"\)/);
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"InfiHeiti"[^}]*font-weight:\s*600 900[^}]*PingFang SC Semibold[^}]*STHeitiSC-Medium[^}]*local\("Microsoft YaHei Bold"\),\s*local\("DengXian Bold"\)/);
    // Default --tr-font uses InfiSongti with Windows SimSun/NSimSun fallbacks.
    expect(css).toMatch(/--tr-font:\s*"InfiSongti"[^;]*"SimSun",\s*"NSimSun"/);
    // Bold weight raised to 700 for headings and <strong> in overlay and magnifier popover.
    expect(css).toMatch(/\.tr-block\.heading\s*\{[^}]*font-weight:\s*700/);
    expect(css).toMatch(/:is\(\.tr-block,\s*\.tr-pop\)\s+strong\s*\{[^}]*font-weight:\s*700/);
    expect(css).toMatch(/\.tr-pop\.heading\s*\{[^}]*font-weight:\s*700/);
    // KaTeX inside bold/heading inherits font-weight instead of resetting to normal.
    expect(css).toMatch(
      /:is\(\.tr-block\.heading,\s*\.tr-pop\.heading,\s*\.tr-block strong,\s*\.tr-pop strong\)\s+\.katex\s*\{\s*font-weight:\s*inherit;\s*\}/,
    );
  });
});

describe("boldStrokeFor (#218)", () => {
  it("uses backend syntheticBold when explicitly true or false", () => {
    expect(boldStrokeFor({ syntheticBold: true }, "songti")).toBe(HEITI_BOLD_STROKE);
    expect(boldStrokeFor({ syntheticBold: true }, "heiti")).toBe(HEITI_BOLD_STROKE);
    expect(boldStrokeFor({ syntheticBold: false }, "heiti")).toBeUndefined();
    expect(boldStrokeFor({ syntheticBold: false }, "songti")).toBeUndefined();
  });

  it("falls back to legacy heiti-only heuristic when syntheticBold is undefined", () => {
    expect(boldStrokeFor({}, "heiti")).toBe(HEITI_BOLD_STROKE);
    expect(boldStrokeFor({ syntheticBold: undefined }, "heiti")).toBe(HEITI_BOLD_STROKE);
    expect(boldStrokeFor({}, "songti")).toBeUndefined();
    expect(boldStrokeFor({ syntheticBold: undefined }, "songti")).toBeUndefined();
  });
});
