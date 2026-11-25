// The paragraphs still waiting for their translation while one runs (#79):
// the reader shows a faint pulse over each (.tr-wait in style.css), the
// mirror of the marks on those it left untranslated (untranslated.ts),
// which show only once it is done.
import type { Block, Task, Translation } from "./mygo";

/** waitable reports whether the translation sends a block to the model, as
 * engine.Translatable does: references and appendix blocks only if they are
 * translated, and only text with two letters or more, its style tags aside. */
export function waitable(b: Pick<Block, "kind" | "text" | "appendix">, references: boolean, appendix = false): boolean {
  if (b.kind === "reference" && !references) return false;
  if (b.appendix && !appendix) return false;
  const letters = b.text.replace(/<\/?(?:[biu]|code)>|<c=#[0-9a-fA-F]{6}>|<\/c>/g, "").match(/\p{L}/gu);
  return (letters?.length ?? 0) >= 2;
}

/** effectiveAppendix reports whether a paper's appendix is treated as "to be
 * translated": either the global default setting is on, this paper's saved
 * translation already includes the appendix, or an active task for it was
 * started with appendix enabled. */
export function effectiveAppendix(opts: { globalAppendix: boolean; docAppendix?: boolean; taskAppendix?: boolean }): boolean {
  return Boolean(opts.globalAppendix || opts.docAppendix || opts.taskAppendix);
}

export interface AppendixDocLike {
  appendix?: boolean;
  blocks: readonly Pick<Block, "id" | "kind" | "text" | "appendix">[];
  items: ReadonlyMap<number, unknown> | ReadonlySet<number>;
}

/** hasUntranslatedOptional reports whether the open translation left out
 * references or appendix blocks that should be translated (either by global
 * setting or because this paper's appendix was selected). */
export function hasUntranslatedOptional(input: {
  outdated: boolean;
  references: boolean;
  appendix: boolean;
  doc: AppendixDocLike | null;
}): boolean {
  if (!input.doc || input.outdated) return false;
  const { references, appendix } = input;
  if (!references && !appendix) return false;
  return input.doc.blocks.some(
    (b) => !input.doc!.items.has(b.id) && ((b.appendix && appendix) || (b.kind === "reference" && references)) && waitable(b, references, appendix),
  );
}

/** canTranslateAppendix reports whether the reader should offer the per-paper
 * "翻译附录" action: the paper has a non-outdated translation, its appendix
 * has not been selected (globally, in the saved translation, or in an active
 * task), and at least one translatable appendix block is still untranslated. */
export function canTranslateAppendix(input: {
  hasTranslation: boolean;
  outdated: boolean;
  globalAppendix: boolean;
  references: boolean;
  doc: AppendixDocLike | null;
  taskAppendix?: boolean;
}): boolean {
  if (!input.hasTranslation || input.outdated || !input.doc) return false;
  if (effectiveAppendix({ globalAppendix: input.globalAppendix, docAppendix: input.doc.appendix, taskAppendix: input.taskAppendix })) {
    return false;
  }
  return input.doc.blocks.some((b) => b.appendix && !input.doc!.items.has(b.id) && waitable(b, input.references, true));
}

/** canTranslateWithAppendix reports whether the "更多" menu should offer
 * "翻译全文（含附录）": the paper has no translation yet, no task is active
 * for it, and the global default appendix setting is off. */
export function canTranslateWithAppendix(opts: { hasTranslation: boolean; globalAppendix: boolean; hasActiveTask?: boolean }): boolean {
  return !opts.hasTranslation && !opts.globalAppendix && !opts.hasActiveTask;
}

/** translating reports whether a paper's translation shown in the reader
 * is being made, so that what it lacks may yet come: a task of the paper
 * into its language is queued or running, and the translation is partial,
 * as it is from the moment its run starts until it ends. */
export function translating(paperId: string, tr: Pick<Translation, "language" | "partial"> | undefined, tasks: readonly Pick<Task, "paperId" | "target" | "status">[]): boolean {
  if (!tr?.partial) return false;
  return tasks.some((t) => t.paperId === paperId && t.target === tr.language && (t.status === "queued" || t.status === "preparing" || t.status === "running"));
}

/** The period of the pulse, in ms; style.css's .tr-wait animation lasts as
 * long. */
const PULSE_MS = 1600;

/** pulseDelay is the animation delay that puts a pulse started at now (ms,
 * on the document's clock) in step with every other: placeholders made as
 * pages are drawn pulse together, not each from when it came. */
export function pulseDelay(now: number, period = PULSE_MS): string {
  return `${-Math.round(((now % period) + period) % period)}ms`;
}
