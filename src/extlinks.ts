// Links to web pages, as those in the assistant's answers, open in the
// default browser and never take the app's window away from the app. The
// Go side cancels such navigations too (navigate.go); this opens them
// without the round trip. The PDF view handles its own links (pdfview.ts).
import { LibraryService } from "./mygo";

const INTERNAL_HOSTS = ["mygo.localhost", "paper.localhost", "font.localhost"] as const;

/** isInternalHost matches MyGo / WebView2 virtual local hosts and their subdomains. */
function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return INTERNAL_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * externalURL returns href when it is a web page other than the app's own,
 * whose origin is `own`, or null. The built app's pages are on mygo:// on
 * macOS and http://mygo.localhost (with paper.localhost / font.localhost for
 * local assets) on Windows WebView2; during development they come from the
 * dev server, whose own links stay in the window.
 */
export function externalURL(href: string, own: string): string | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.origin === own || isInternalHost(u.hostname)) return null;
  return u.href;
}

/** openLinksExternally sends clicks on links to web pages to the browser. */
export function openLinksExternally(): void {
  document.addEventListener("click", (e) => {
    // A handler closer to the link took care of it already.
    if (e.defaultPrevented || e.button !== 0) return;
    const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
    const url = a ? externalURL(a.href, location.origin) : null;
    if (!url) return;
    e.preventDefault();
    void LibraryService.openExternal(url);
  });
}
