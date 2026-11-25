// The menu bar's commands in the window: their shortcuts, which the page
// takes (shortcuts.ts), the menu's clicks, and the menu kept in step with
// what the page can do now.

import { MenuService, events } from "./mygo";
import { CommandGate, isCommand, shortcutKey, tabNumberKey, type Command } from "./shortcuts";

interface CommandHost {
  /** run carries out command, if it applies now, and reports whether it
   * did. target is where its key went; null for the menu's click. */
  run(command: Command, target: EventTarget | null): boolean;
  /** tab jumps to the 1-based visual tab (⌘1…⌘9), reporting whether it did. */
  tab?(n: number): boolean;
  /** state is which commands apply now, and which of their items are
   * checked. */
  state(): { enabled: Command[]; checked: Command[] };
}

let host: CommandHost | null = null;
/** The state last sent to the menu bar, to send only changes. */
let sent = "";
let scheduled = false;

/** menuChanged brings the menu bar in step with the page once the task
 * under way is done, whatever changed in it. force sends the state even
 * if it looks as sent: a click checks its item before the page carried it
 * out, or did not. */
export function menuChanged(force = false) {
  if (force) sent = "";
  if (scheduled || !host) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    if (!host) return;
    const state = host.state();
    const key = JSON.stringify(state);
    if (key === sent) return;
    sent = key;
    MenuService.setState(state).catch(() => (sent = ""));
  }, 0);
}

/** listenCommands carries out the menu bar's commands with h: from their
 * keys, which the page sees first and takes so that the menu does not
 * run them too, and from the menu's clicks. */
export function listenCommands(h: CommandHost) {
  host = h;
  const gate = new CommandGate();
  document.addEventListener("keydown", (e) => {
    // A key something in the page took is its own.
    if (e.defaultPrevented) return;
    const action = shortcutKey(e);
    if (action) {
      gate.key(action.command, performance.now());
      const ran = action.run && h.run(action.command, e.target);
      if (action.keep || ran) e.preventDefault();
      if (ran) menuChanged();
      return;
    }
    const tab = tabNumberKey(e);
    if (!tab) return;
    const ran = tab.run && !!h.tab?.(tab.index);
    if (tab.keep || ran) e.preventDefault();
    if (ran) menuChanged();
  });
  events.menuCommand.on((name) => {
    if (isCommand(name) && gate.menu(name, performance.now())) h.run(name, null);
    menuChanged(true);
  });
  // A dialog opening or closing over the page turns the commands off and
  // on again.
  new MutationObserver(() => menuChanged()).observe(document.body, { childList: true });
  window.addEventListener("focus", () => menuChanged());
  menuChanged();
}
