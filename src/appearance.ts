// The app's appearance (#82): its theme, and the font translations are set
// in, the same in the reader as in exported PDFs. Both are saved with the
// settings; this puts them in force on the page whenever those change.
import type { AppearanceSettings, Settings, Translation } from "./mygo";
import { Signal, settings } from "./state";

export type Theme = "system" | "light" | "dark";
export type TranslationFont = "songti" | "heiti";

/** The themes, as the settings offer them. */
export const THEMES: readonly [Theme, string][] = [
  ["system", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];

/** The fonts of translations, as the settings offer them. */
export const TRANSLATION_FONTS: readonly [TranslationFont, string][] = [
  ["songti", "宋体"],
  ["heiti", "黑体"],
];

/** The font of translations, until the settings say otherwise: Songti, in
 * which exported PDFs were set before the font could be chosen. */
export const DEFAULT_FONT: TranslationFont = "songti";

/** The CSS families of the fonts: explicit local @font-face aliases in
 * style.css ("InfiSongti" / "InfiHeiti") that bind clear bold weights on
 * macOS, with cross-platform stand-ins for systems that lack them. */
export const FONT_FAMILIES: Record<TranslationFont, string> = {
  songti: '"InfiSongti", "Songti SC", STSong, "SimSun", "NSimSun", "Noto Serif CJK SC", "Source Han Serif SC", serif',
  heiti: '"InfiHeiti", "PingFang SC", "Heiti SC", STHeiti, "Microsoft YaHei", "DengXian", "SimHei", "Noto Sans CJK SC", sans-serif',
};

/** PDF_EXPORT_VERSION changes when exported PDFs render differently (fonts,
 * bold strokes), so cached PDFs from earlier versions are remade on export.
 * Kept in lockstep with PDFExportVersion in internal/library/library.go. */
export const PDF_EXPORT_VERSION = 2;

/** Stroke width (fraction of font size) for synthetic bold runs in exported
 * PDFs when the selected font pair lacks a distinct bold weight (e.g. macOS
 * STHeitiSC-Medium over STHeitiSC-Light, or Windows SimSun). */
export const HEITI_BOLD_STROKE = 0.016;

/**
 * boldStrokeFor decides the PDF synthetic bold stroke width for a prepared
 * ExportFonts pair. Uses the backend's `syntheticBold` flag (#217) whenever
 * present, falling back to the legacy `font === "heiti"` heuristic when
 * undefined.
 */
export function boldStrokeFor(fonts: { syntheticBold?: boolean }, font: TranslationFont): number | undefined {
  const synthetic = typeof fonts.syntheticBold === "boolean" ? fonts.syntheticBold : font === "heiti";
  return synthetic ? HEITI_BOLD_STROKE : undefined;
}

export function themeOf(a: Partial<AppearanceSettings> | undefined): Theme {
  const t = a?.theme;
  return t === "light" || t === "dark" ? t : "system";
}

export function fontOf(a: Partial<AppearanceSettings> | undefined): TranslationFont {
  return a?.translationFont === "heiti" ? "heiti" : DEFAULT_FONT;
}

/** linkPreviewOf reports whether hovering an internal link previews its target. */
export function linkPreviewOf(a: Partial<AppearanceSettings> | undefined): boolean {
  return a?.linkPreview !== false;
}

/** autoNoteHighlightOf reports whether new highlights automatically append to notes.md. */
export function autoNoteHighlightOf(a: Partial<AppearanceSettings> | undefined): boolean {
  return a?.autoNoteHighlight !== false;
}

/** The font translations are set in now. The reader fits translations in
 * it, and exported PDFs are set in it. */
export const translationFont = new Signal<TranslationFont>(DEFAULT_FONT);

/** Whether hovering an internal link shows a preview of its target. */
export const linkPreviewEnabled = new Signal<boolean>(true);

/** Whether creating a highlight/annotation automatically records it in notes.md. */
export const autoNoteHighlightEnabled = new Signal<boolean>(true);

/** pdfFontOf is the font of the PDFs kept with a translation: those made
 * before the font could be chosen (no pdfFont) are in Songti. */
export function pdfFontOf(tr: Pick<Translation, "pdfFont">): TranslationFont {
  return tr.pdfFont === "heiti" ? "heiti" : "songti";
}

/** otherFont reports whether a translation has PDFs kept in a font other
 * than font: an export remakes them in it. */
export function otherFont(tr: Pick<Translation, "file" | "bilingual" | "pdfFont">, font: TranslationFont): boolean {
  return !!(tr.file || tr.bilingual) && pdfFontOf(tr) !== font;
}

/** stalePDF reports whether a translation's kept PDFs were rendered in
 * another font or by an older export version, so an export remakes them. */
export function stalePDF(
  tr: Pick<Translation, "file" | "bilingual" | "pdfFont" | "pdfVersion">,
  font: TranslationFont,
): boolean {
  return !!(tr.file || tr.bilingual) && (pdfFontOf(tr) !== font || (tr.pdfVersion ?? 0) !== PDF_EXPORT_VERSION);
}

/** applyAppearance puts the theme and the font of s in force on the page.
 * The native side follows the theme too (SettingsService.saveAppearance,
 * and at start), which the page's prefers-color-scheme follows; the page
 * also says it itself, as color-scheme, which light-dark() follows. */
export function applyAppearance(s: Pick<Settings, "appearance"> | null, root?: HTMLElement) {
  const a = s?.appearance;
  const font = fontOf(a);
  const preview = linkPreviewOf(a);
  const autoNote = autoNoteHighlightOf(a);
  root ??= typeof document === "undefined" ? undefined : document.documentElement;
  if (root) {
    const theme = themeOf(a);
    // The style sheet's color-scheme, light dark, follows the system.
    root.style.colorScheme = theme === "system" ? "" : theme;
    root.style.setProperty("--tr-font", FONT_FAMILIES[font]);
  }
  if (translationFont.value !== font) translationFont.set(font);
  if (linkPreviewEnabled.value !== preview) linkPreviewEnabled.set(preview);
  if (autoNoteHighlightEnabled.value !== autoNote) autoNoteHighlightEnabled.set(autoNote);
}

settings.on((s) => applyAppearance(s), true);
