// The paragraphs a translation left in the original (#68): where the
// reader's toolbar notice jumps to, and what it says.

/** What a jump needs of a block: its page (1-based). Blocks are numbered in
 * reading order. */
interface Placed {
  page: number;
}

/** nextUntranslated returns the untranslated block to jump to next, by
 * reading order, going round to the first after the last. After a jump to
 * `last`, with the view still about there (within a page of `page`, the
 * page it shows), it is the one after `last`; otherwise it is the first on
 * or after `page`, so that a reader who scrolled on finds the next one
 * ahead of where they are. */
export function nextUntranslated(
  failed: Iterable<number>,
  blocks: readonly (Placed | undefined)[],
  from: { page: number; last?: number },
): number | undefined {
  const ids = [...failed].filter((id) => blocks[id]).sort((a, b) => a - b);
  if (!ids.length) return undefined;
  const lastPage = from.last === undefined ? undefined : blocks[from.last]?.page;
  const next =
    lastPage !== undefined && Math.abs(lastPage - from.page) <= 1
      ? ids.find((id) => id > from.last!)
      : ids.find((id) => blocks[id]!.page >= from.page);
  return next ?? ids[0];
}

/** jumpTop is where, as a fraction of its page's height from the top, a
 * view scrolls to show a block at y (in page units) on a page h tall: a
 * little above the block, for what leads into it. */
export function jumpTop(y: number, h: number): number {
  if (!(h > 0)) return 0;
  return Math.max(0, Math.min(1, (y - JUMP_MARGIN) / h));
}

/** The room, in page units (points), a jump leaves above the block. */
const JUMP_MARGIN = 48;

/** untranslatedTitle is the tooltip of the toolbar's notice, from the
 * translation's message ("3 段未能翻译，已保留原文（主要原因：…）"). */
export function untranslatedTitle(message: string): string {
  return `${message.trim() || "部分段落未能翻译，已保留原文"}。点击跳到下一处，页面上以虚线框标出。`;
}
