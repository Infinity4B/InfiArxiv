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
export const PULSE_MS = 1600;

/** pulseDelay is the animation delay that puts a pulse started at now (ms,
 * on the document's clock) in step with every other: placeholders made as
 * pages are drawn pulse together, not each from when it came. */
export function pulseDelay(now: number, period = PULSE_MS): string {
  return `${-Math.round(((now % period) + period) % period)}ms`;
}
