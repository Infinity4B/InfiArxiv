// Keeping the keyboard inside the topmost dialog (see modal in ui.ts).

/**
 * trapTab says where Tab, or Shift+Tab with back, moves focus among a
 * dialog's n tab stops from current, the index of the one focused (-1 when
 * focus is on none of them: on the dialog itself, behind it, or in a
 * toast). It is the index to focus, or undefined to leave the move to the
 * browser, which keeps it inside; with no tab stops, -1, for focus to stay
 * on the dialog. Past either end focus goes round to the other.
 */
export function trapTab(current: number, n: number, back: boolean): number | undefined {
  if (n <= 0) return -1;
  if (current < 0 || current >= n) return back ? n - 1 : 0;
  if (back && current === 0) return n - 1;
  if (!back && current === n - 1) return 0;
  return undefined;
}

/** Where focus went while a dialog is the topmost. */
export interface FocusPlace {
  /** In the topmost dialog. */
  inDialog: boolean;
  /** In a toast: toasts sit outside every dialog and may keep focus. */
  inToast: boolean;
  /** In something put on the page after the dialog, and so over it, such
   * as a menu it opened. */
  afterDialog: boolean;
}

/** strayFocus reports whether focus went behind the topmost dialog, into
 * the page or a dialog under it, so must be brought back. */
export function strayFocus(p: FocusPlace): boolean {
  return !p.inDialog && !p.inToast && !p.afterDialog;
}

/** Radio buttons, kept loose for tests. */
export interface Radio {
  name: string;
  checked: boolean;
  /** The form it is in, which scopes its group with name. */
  form?: unknown;
}

/** radioStops keeps, of radios in document order, those Tab stops at: the
 * checked one of each named group, or its first when none is; a radio
 * without a name is a group of its own. */
export function radioStops<T extends Radio>(radios: readonly T[]): T[] {
  const groups = new Map<unknown, Map<string, T[]>>();
  for (const r of radios) {
    if (!r.name) continue;
    let byName = groups.get(r.form ?? null);
    if (!byName) groups.set(r.form ?? null, (byName = new Map()));
    const g = byName.get(r.name);
    if (g) g.push(r);
    else byName.set(r.name, [r]);
  }
  return radios.filter((r) => {
    if (!r.name) return true;
    const g = groups.get(r.form ?? null)!.get(r.name)!;
    const checked = g.find((x) => x.checked);
    return checked ? checked === r : g[0] === r;
  });
}

const TABBABLE = [
  "a[href]",
  "area[href]",
  "button",
  "input",
  "select",
  "textarea",
  "iframe",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[contenteditable]:not([contenteditable="false"])',
  "[tabindex]",
].join(",");

/** tabStops lists the elements in root that Tab stops at, in order:
 * enabled, shown, not taken out of the tab order, and one per radio
 * group. Elements with a positive tabindex are rare enough here to keep
 * in document order. */
export function tabStops(root: ParentNode): HTMLElement[] {
  const all = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.matches(":disabled")) return false;
    if (el instanceof HTMLInputElement && el.type === "hidden") return false;
    if (el.closest("[inert]")) return false;
    if (el.getClientRects().length === 0) return false;
    return getComputedStyle(el).visibility !== "hidden";
  });
  const radios = all.filter((el): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === "radio");
  if (!radios.length) return all;
  const keep = new Set<HTMLElement>(radioStops(radios));
  return all.filter((el) => !(el instanceof HTMLInputElement && el.type === "radio") || keep.has(el));
}
