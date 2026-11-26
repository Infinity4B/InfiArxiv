// The web view's own context menu. Where the app has a menu of its own (the
// reader's pages, a paper's row, a tag, a tab), its handler shows that one.
// Anywhere else WebKit would show its default menu, which on a blank spot
// of the library or discover page is only "Reload", a stray reminder that
// the app is a web page. It is kept only where it does something useful:
// in text fields (cut, copy, paste, spelling), on selected text (copy,
// look up) and on links to web pages (copy the link).

/** What keepsNativeMenu needs of the clicked element. */
interface Target {
  closest(selector: string): unknown;
}

/** Fields whose native menu edits text. */
const EDITABLE = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Links whose native menu can copy them. */
const WEB_LINK = 'a[href^="http:"], a[href^="https:"]';

/**
 * keepsNativeMenu reports whether a right click on target, with selected
 * the text selected at the time, should show WebKit's own menu.
 */
export function keepsNativeMenu(target: Target | null, selected: string): boolean {
  if (selected.trim() !== "") return true;
  if (!target) return false;
  return !!target.closest(EDITABLE) || !!target.closest(WEB_LINK);
}

/** suppressStrayNativeMenus keeps WebKit's menu off the app's chrome. It
 * listens on the window, so the app's own handlers, which prevent the
 * default as they show their menus, run first. */
export function suppressStrayNativeMenus(): void {
  window.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    const target = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null;
    if (!keepsNativeMenu(target, window.getSelection()?.toString() ?? "")) e.preventDefault();
  });
}
