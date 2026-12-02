package main

import (
	"log"
	"net/url"
	"os"
	"strings"

	"github.com/egoist/mygo"
)

// keepOnApp keeps win on the app's own pages: a navigation of the window
// to any other web page is cancelled, and when the user started it, with a
// click on a link, the page opens in the default browser instead.
// Links the page handles itself never get here; this catches the rest.
func keepOnApp(win *mygo.Window) {
	own := appOrigin()
	win.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
		if strings.HasPrefix(strings.ToLower(e.URL), "infiarxiv:") {
			e.PreventDefault()
			openURL(e.URL)
			return
		}
		if !leavesApp(e.URL, own) {
			if allowedInternalURL(e.URL, own) {
				return
			}
			e.PreventDefault()
			log.Printf("navigate: blocked %s", e.URL)
			return
		}
		e.PreventDefault()
		if !e.UserInitiated {
			// A script's own navigation is no reason to open a browser.
			log.Printf("navigate: blocked %s", e.URL)
			return
		}
		go func() {
			if err := mygo.Shell.OpenExternal(e.URL); err != nil {
				log.Printf("navigate: open %s: %v", e.URL, err)
			}
		}()
	})
}

func allowedInternalURL(raw, own string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "mygo" || scheme == "paper" || scheme == "font" || scheme == "blob" || (scheme == "about" && strings.EqualFold(raw, "about:blank")) {
		return true
	}
	return (scheme == "http" || scheme == "https") && own != "" && !leavesApp(raw, own)
}

// appOrigin is the origin of the app's pages when they come over http:
// the dev server's while `mygo dev` runs the app, otherwise "", as the
// built app serves them from mygo://localhost.
func appOrigin() string {
	if !mygo.IsDev() {
		return ""
	}
	return origin(os.Getenv("MYGO_DEV_URL"))
}

// leavesApp reports whether target is a web page other than the app's own,
// whose origin is own ("" when the app's pages are not on the web).
func leavesApp(target, own string) bool {
	o := origin(target)
	return o != "" && !strings.EqualFold(o, own)
}

// origin returns scheme://host[:port] of an http(s) URL, or "" for any
// other URL.
func origin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return scheme + "://" + strings.ToLower(u.Host)
}
