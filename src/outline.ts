// A paper's outline (#78): the bookmarks pdf.js reads from the PDF
// (doc.getOutline), as the flat, indented list the reader's outline panel
// shows, and which of its sections the reader is in.

/** An item of the outline as pdf.js gives it. */
export interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  url?: string | null;
  bold?: boolean;
  items?: OutlineNode[];
}

/** A place on a page: its number, and the fraction of its height above. */
export interface PagePlace {
  page: number;
  y: number;
}

/** An entry of the panel: an item of the outline, at its depth. */
export interface OutlineEntry {
  title: string;
  /** 0 for the outline's top level. */
  depth: number;
  /** Where the entry goes: a named or an explicit destination, or a URL;
   * neither for a heading that only groups the entries under it. */
  dest: string | unknown[] | null;
  url: string | null;
  bold: boolean;
  /** Where its destination is, once read (PdfView.outline). */
  at?: PagePlace | null;
}

/** The most entries the panel lists, against a PDF with a pathological
 * outline. */
const MAX_ENTRIES = 2000;

/** cleanTitle reads an outline title as one line: PDFs put line breaks,
 * tabs and NULs in them, and soft hyphens that are not to show. */
export function cleanTitle(s: string): string {
  return (s ?? "").replace(/\u00ad/g, "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** flattenOutline lists an outline's items in order, each at its depth.
 * An item with no title gives its place to the items under it; one that
 * goes nowhere is kept only to head the items under it. */
export function flattenOutline(nodes: readonly OutlineNode[] | null | undefined): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const walk = (items: readonly OutlineNode[] | null | undefined, depth: number) => {
    for (const n of items ?? []) {
      if (out.length >= MAX_ENTRIES) return;
      const title = cleanTitle(n.title);
      const dest = validDest(n.dest);
      const url = typeof n.url === "string" && n.url ? n.url : null;
      const children = n.items ?? [];
      if (!title) {
        walk(children, depth);
        continue;
      }
      if (!dest && !url && !children.length) continue;
      out.push({ title, depth, dest, url, bold: !!n.bold });
      walk(children, depth + 1);
    }
  };
  walk(nodes, 0);
  return out;
}

function validDest(d: unknown): string | unknown[] | null {
  if (typeof d === "string") return d || null;
  return Array.isArray(d) && d.length > 0 ? d : null;
}

/** destPoint is the point an explicit destination shows at the view's
 * top left, in the page's PDF coordinates (origin at the bottom left):
 * either may be null, for the page's edge. */
export function destPoint(dest: readonly unknown[]): { x: number | null; y: number | null } {
  const kind = (dest[1] as { name?: string } | null | undefined)?.name;
  const num = (i: number) => (typeof dest[i] === "number" && Number.isFinite(dest[i]) ? (dest[i] as number) : null);
  switch (kind) {
    case "XYZ":
      return { x: num(2), y: num(3) };
    case "FitH":
    case "FitBH":
      return { x: null, y: num(2) };
    case "FitV":
    case "FitBV":
      return { x: num(2), y: null };
    case "FitR": {
      const b = num(3);
      const t = num(5);
      return { x: num(2), y: b === null ? t : t === null ? b : Math.max(b, t) };
    }
    default:
      return { x: null, y: null };
  }
}

const before = (a: PagePlace, b: PagePlace) => a.page < b.page || (a.page === b.page && a.y <= b.y);

/** currentEntry is the index of the section the reader is in at a place:
 * the entry furthest on that starts at or before it, the later in the
 * list of two at one place (the subsection); -1 before the first. */
export function currentEntry(entries: readonly Pick<OutlineEntry, "at">[], here: PagePlace): number {
  let best = -1;
  let bestAt: PagePlace | null = null;
  entries.forEach((e, i) => {
    const at = e.at;
    if (!at || !before(at, here)) return;
    if (!bestAt || before(bestAt, at)) {
      best = i;
      bestAt = at;
    }
  });
  return best;
}
