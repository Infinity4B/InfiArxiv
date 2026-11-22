// Night reading (#81): the PDF's pages drawn inverted, white paper black
// and black ink white, and the translations set on the same dark. It
// follows the app's dark appearance unless the user turned it on or off
// in the reader, which is kept on this Mac (localStorage), as the reader's
// other ways of showing a paper are (viewmemory.ts): it is how this screen
// is read, not a setting to sync. Exported PDFs are never inverted.
import { themeOf, type Theme } from "./appearance";
import { Signal, settings } from "./state";
import type { KeyValue } from "./viewmemory";

/** What the user chose in the reader: on or off whatever the appearance,
 * or null to follow it; and whether photos keep their colours. */
export interface NightPrefs {
  override: boolean | null;
  keepImages: boolean;
}

/** Night reading as it is now. */
export interface NightState {
  on: boolean;
  keepImages: boolean;
}

export const NIGHT_KEY = "nightReading";

/** Until the user chooses: follow the appearance, photos inverted with the
 * page (keeping them is a guess at which images are photos, see
 * nightimages.ts, so it is for the user to turn on). */
export const DEFAULT_PREFS: NightPrefs = { override: null, keepImages: false };

/** isDark tells whether the app is dark: the theme chosen, or, following
 * the system, the system's. */
export function isDark(theme: Theme, systemDark: boolean): boolean {
  return theme === "dark" || (theme === "system" && systemDark);
}

/** nightOn tells whether pages are drawn for the night: as the user chose,
 * else as the app's appearance is. */
export function nightOn(dark: boolean, override: boolean | null): boolean {
  return override ?? dark;
}

/** toggled is the choice that switches night reading over from what it
 * is: an override, unless the switch lands on what the appearance gives,
 * which then is followed again. Turned off in a dark app and on again, it
 * goes back to following the app. */
export function toggled(dark: boolean, override: boolean | null): boolean | null {
  const next = !nightOn(dark, override);
  return next === dark ? null : next;
}

/** readPrefs reads the user's choices; a store that cannot be read, or holds
 * something else, gives the defaults. */
export function readPrefs(store: KeyValue | null): NightPrefs {
  try {
    const v: unknown = JSON.parse(store?.getItem(NIGHT_KEY) ?? "null");
    if (!v || typeof v !== "object") return { ...DEFAULT_PREFS };
    const o = v as Record<string, unknown>;
    return {
      override: typeof o.override === "boolean" ? o.override : null,
      keepImages: o.keepImages === true,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/** writePrefs keeps the user's choices, where they can be kept. */
export function writePrefs(store: KeyValue | null, p: NightPrefs) {
  try {
    store?.setItem(NIGHT_KEY, JSON.stringify(p));
  } catch {}
}

function storage(): KeyValue | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The system's dark appearance, which the page's prefers-color-scheme
 * follows; null without a page (the tests). */
const darkQuery = typeof matchMedia === "undefined" ? null : matchMedia("(prefers-color-scheme: dark)");

let prefs = readPrefs(storage());

function current(): NightState {
  const dark = isDark(themeOf(settings.value?.appearance), !!darkQuery?.matches);
  return { on: nightOn(dark, prefs.override), keepImages: prefs.keepImages };
}

/** Night reading now: it changes as the appearance does, and as the user
 * chooses (toggleNight, setKeepImages). */
export const night = new Signal<NightState>(current());

function update() {
  const now = current();
  if (now.on !== night.value.on || now.keepImages !== night.value.keepImages) night.set(now);
}

/** toggleNight turns night reading on or off, from what it is now. */
export function toggleNight() {
  const dark = isDark(themeOf(settings.value?.appearance), !!darkQuery?.matches);
  prefs = { ...prefs, override: toggled(dark, prefs.override) };
  writePrefs(storage(), prefs);
  update();
}

/** setKeepImages chooses whether photos keep their colours at night. */
export function setKeepImages(on: boolean) {
  prefs = { ...prefs, keepImages: on };
  writePrefs(storage(), prefs);
  update();
}

settings.on(update);
darkQuery?.addEventListener("change", update);
