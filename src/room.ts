// Where a translation may go, in the reader and in an exported PDF alike:
// its paragraph's box, a little of the space below it, and for a block of
// one line, the space to its right up to the edge of its column. Equations,
// figures and paragraphs left untranslated are not blocks, and any gap may
// hold one, so a translation never takes more than the paper itself leaves
// between a paragraph and what follows it.

/** The geometry of a block, in page units. */
export interface Box {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  lines: number;
  kind: string;
}

/** Room is the box a translation may fill, from the top left of its block. */
export interface Room {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Line heights, in ems, of translated prose and headings. */
export const LEADING = { text: 1.32, heading: 1.2 };
/** The closest a translation's lines may be set, in ems. Papers set their
 * lines about 1.1em apart, close enough for Latin letters, whose ink rarely
 * fills the line; Chinese characters fill it and need a little more. */
export const TIGHT = 1.15;
/** How far, in ems of the block's font, a translation may grow below its
 * box: about the space the paper leaves between its paragraphs. */
const GROW = 0.3;
/** What a translation keeps clear of the next block, in ems. */
const KEEP = 0.2;
/** How close, in ems, a paragraph must be to a block of one line to show
 * where its column ends. */
const NEAR = 3;
/** How far apart, in ems, the left edges of blocks in one column may be. */
const ALIGN = 1;

/** leading returns a block's line height, and the tighter one it may be
 * set in to fit: the paper's own line pitch, h / lines, but no less than
 * TIGHT. */
export function leading(b: Box): { normal: number; tight: number } {
  const normal = b.kind === "heading" ? LEADING.heading : LEADING.text;
  const pitch = b.h / Math.max(1, b.lines) / b.size;
  return { normal, tight: Math.min(normal, Math.max(TIGHT, pitch)) };
}

/** pageRooms finds the room of each block of one page, by id. */
export function pageRooms(blocks: Box[]): Map<number, Room> {
  const width = new Map<number, number>();
  for (const b of blocks) width.set(b.id, b.w + widen(b, blocks));
  const right = (b: Box) => b.x + width.get(b.id)!;
  const rooms = new Map<number, Room>();
  for (const b of blocks) {
    const x1 = right(b);
    let limit = b.y + b.h + GROW * b.size;
    // The next block below, in either's room: one that overlaps this one
    // leaves it no space at all.
    for (const c of blocks) {
      if (c === b || c.y <= b.y || c.x >= x1 || right(c) <= b.x) continue;
      limit = Math.min(limit, c.y - KEEP * b.size);
    }
    rooms.set(b.id, { x: b.x, y: b.y, w: width.get(b.id)!, h: b.h + Math.max(0, limit - (b.y + b.h)) });
  }
  return rooms;
}

/** widen returns how much wider than its block a translation may go. A block of one
 * line is as wide as its words, a heading's most of all, and may widen to
 * the edge of its column: the right edge of the paragraphs just above or
 * below it that start where it starts. Nothing shows where the column ends
 * beside a block without such paragraphs near it, such as the caption of a
 * listing with a figure beside it, so it keeps its width; and it never
 * reaches another block beside it, in this column or the next. */
function widen(b: Box, blocks: Box[]): number {
  const r0 = b.x + b.w;
  if (b.lines !== 1 || (b.kind !== "heading" && b.kind !== "text" && b.kind !== "reference")) return 0;
  const top = b.y;
  const bottom = b.y + b.h;
  let col = r0;
  for (const c of blocks) {
    if (c === b || c.lines < 2 || (c.kind !== "text" && c.kind !== "reference")) continue;
    if (Math.abs(c.x - b.x) > ALIGN * b.size) continue;
    if (Math.max(c.y - bottom, top - (c.y + c.h)) > NEAR * b.size) continue;
    col = Math.max(col, c.x + c.w);
  }
  if (col === r0) return 0;
  // Blocks beside it, down to as far as it may grow.
  const low = bottom + GROW * b.size;
  for (const c of blocks) {
    if (c === b || c.x >= col || c.x + c.w <= b.x || c.y >= low || c.y + c.h <= top) continue;
    col = Math.min(col, c.x - KEEP * b.size);
  }
  return Math.max(0, col - r0);
}
