import { describe, expect, it } from "vitest";
import { DEFAULT_FONT, FONT_FAMILIES, applyAppearance, autoNoteHighlightEnabled, autoNoteHighlightOf, fontOf, linkPreviewEnabled, linkPreviewOf, otherFont, pdfFontOf, themeOf, translationFont } from "./appearance";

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

describe("the fonts' families", () => {
  it("name the faces exported PDFs embed first", () => {
    // fonts.go: Songti.ttc (STSongti-SC) and STHeiti Light/Medium.ttc.
    expect(FONT_FAMILIES.songti.startsWith('"Songti SC"')).toBe(true);
    expect(FONT_FAMILIES.heiti.startsWith('"Heiti SC"')).toBe(true);
  });
});
