// Opening the settings dialog. Its code is not part of what the window needs
// to show first: it loads on its own once the window is idle, or when the
// dialog is first opened, whichever comes first.
import type { Tab } from "./settings";
import { errorMessage, toast } from "./ui";

let loading: Promise<typeof import("./settings")> | null = null;

function load() {
  // A load that failed is tried again on the next open.
  return (loading ??= import("./settings").catch((err) => {
    loading = null;
    throw err;
  }));
}

/** openSettings opens the settings dialog at tab, or shows tab in the dialog
 * already open. */
export async function openSettings(tab?: Tab) {
  let m: typeof import("./settings");
  try {
    m = await load();
  } catch (err) {
    toast(`无法打开设置：${errorMessage(err)}`, "error");
    return;
  }
  return m.openSettings(tab);
}

if ("requestIdleCallback" in window) requestIdleCallback(() => void load().catch(() => {}), { timeout: 3000 });
else setTimeout(() => void load().catch(() => {}), 1000);
