// Setting up from a single service: the model a service is tested with,
// and putting a service that passed its test to use for translation and
// questions when they have none yet. Kept apart from the DOM for tests.
import type { ModelChoice } from "./modelpick";
import type { Preset, Provider, Settings } from "./mygo";

type Config = Pick<Settings, "providers" | "translation" | "ask">;

/** usable reports whether a service and model can be used: the service is
 * still there and a model is named. */
export function usable(s: Pick<Settings, "providers">, providerId: string | undefined, model: string | undefined): boolean {
  return !!providerId && !!model?.trim() && s.providers.some((p) => p.id === providerId);
}

/** sameURL compares base URLs as typed and as the presets have them: case
 * and trailing slashes aside. */
function sameURL(a: string, b: string): boolean {
  const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** presetFor finds the preset a service was made from, by its format and
 * address, or undefined. */
export function presetFor(presets: readonly Preset[], p: Pick<Provider, "format" | "baseURL">): Preset | undefined {
  return presets.find((pr) => pr.format === p.format && sameURL(pr.baseURL, p.baseURL));
}

/** testModelFor is the model a service's connection test starts with: the
 * one translation uses on it, else the one questions use, else its
 * preset's recommended model; "" when none is known. */
export function testModelFor(s: Config, p: Provider, presets: readonly Preset[]): string {
  if (s.translation.providerId === p.id && s.translation.model.trim()) return s.translation.model.trim();
  if (s.ask.providerId === p.id && s.ask.model.trim()) return s.ask.model.trim();
  return presetFor(presets, p)?.model ?? "";
}

/** What a tested model is to be used for: what has no usable model yet. */
export interface Fill {
  translation: boolean;
  ask: boolean;
}

/** unset says which of translation and questions have no usable service
 * and model yet. */
export function unset(s: Config): Fill {
  return {
    translation: !usable(s, s.translation.providerId, s.translation.model),
    ask: !usable(s, s.ask.providerId, s.ask.model),
  };
}

/** autoFill says what a model that just passed its test fills in: what is
 * unset. Ones set up already are the user's and stay as they are. */
export function autoFill(s: Config, c: ModelChoice): Fill {
  return usable(s, c.providerId, c.model) ? unset(s) : { translation: false, ask: false };
}

/** fillUses names what a fill is for, as in "用于翻译和提问"; "" for nothing. */
export function fillUses(f: Fill): string {
  return [f.translation ? "翻译" : "", f.ask ? "提问" : ""].filter(Boolean).join("和");
}
