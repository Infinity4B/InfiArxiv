package main

import (
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// OpenRequested tells the page that the system asked the app to open
// something: PDFs opened with it from Finder or dropped on its Dock icon,
// or the paper of a clicked notification. The page takes them with
// LibraryService.TakeOpened, and also does so once it has read the
// library, so what came before the page could hear this is not lost.
var OpenRequested = mygo.NewEvent[string]("open:requested")

// Opened is what the system asked the app to open since the page last
// took it.
type Opened struct {
	// Files are the paths of the files opened with the app, in the order
	// they came, to import.
	Files []string `json:"files"`
	// Paper is the ID of the paper whose notification was clicked last,
	// "" for none.
	Paper string `json:"paper"`
	// Page is the 1-based page to jump to when opening Paper (e.g. from the CLI or deep link),
	// 0 to restore the last viewed position.
	Page int `json:"page,omitempty"`
	// Annotation is the optional annotation ID from an infiarxiv:// deep link (reserved for #181).
	Annotation string `json:"annotation,omitempty"`
}

// openBatch is how long the inbox waits after a file before it tells the
// page: the system hands the files opened together over one by one.
const openBatch = 150 * time.Millisecond

// inbox keeps what the system asked the app to open until the page takes
// it: when the app is launched that way, it comes before the page exists.
type inbox struct {
	mu         sync.Mutex
	files      []string
	paper      string
	page       int
	annotation string
	waiting    bool // a nudge is on its way
	// delay is how long nudges of files wait, nudge what tells the page.
	delay time.Duration
	nudge func()
}

var opened = &inbox{delay: openBatch, nudge: func() { _ = OpenRequested.Broadcast("") }}

// addFile notes a file opened with the app; the page hears of it, with
// the files that come with it, a moment later.
func (b *inbox) addFile(path string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if path == "" || slices.Contains(b.files, path) {
		return
	}
	b.files = append(b.files, path)
	if b.waiting {
		return
	}
	b.waiting = true
	time.AfterFunc(b.delay, func() {
		b.mu.Lock()
		b.waiting = false
		b.mu.Unlock()
		b.nudge()
	})
}

// openPaper notes the paper of a clicked notification, which replaces an
// earlier one not yet taken, and tells the page at once.
func (b *inbox) openPaper(id string) {
	b.openPaperAt(id, 0)
}

// openPaperAt notes a paper to open at page (1-based, 0 for default),
// replacing any earlier pending paper, and tells the page at once.
func (b *inbox) openPaperAt(id string, page int) {
	b.openPaperTarget(id, page, "")
}

// openPaperTarget notes a paper to open at page (1-based, 0 for default) and
// optional annotation ID, replacing any earlier pending paper.
func (b *inbox) openPaperTarget(id string, page int, annotation string) {
	if page < 0 {
		page = 0
	}
	b.mu.Lock()
	b.paper = id
	b.page = page
	b.annotation = annotation
	b.mu.Unlock()
	b.nudge()
}

// take returns what is waiting and empties the inbox.
func (b *inbox) take() Opened {
	b.mu.Lock()
	defer b.mu.Unlock()
	o := Opened{Files: b.files, Paper: b.paper, Page: b.page, Annotation: b.annotation}
	if o.Files == nil {
		o.Files = []string{}
	}
	b.files, b.paper, b.page, b.annotation = nil, "", 0, ""
	return o
}

// parseDeepLink parses an infiarxiv://paper/<id>?page=<N>&annotation=<annId> URL.
func parseDeepLink(rawURL string) (paperID string, page int, annotation string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !strings.EqualFold(u.Scheme, "infiarxiv") {
		return "", 0, "", false
	}
	if !strings.EqualFold(u.Host, "paper") {
		return "", 0, "", false
	}
	id := strings.Trim(u.Path, "/")
	if id == "" {
		return "", 0, "", false
	}
	if unescaped, err := url.PathUnescape(id); err == nil && unescaped != "" {
		id = unescaped
	}
	q := u.Query()
	if ps := strings.TrimSpace(q.Get("page")); ps != "" {
		if n, err := strconv.Atoi(ps); err == nil && n > 0 {
			page = n
		}
	}
	annotation = strings.TrimSpace(q.Get("annotation"))
	return id, page, annotation, true
}

// openURL handles infiarxiv:// deep links opened from external editors or the OS.
func openURL(rawURL string) {
	id, page, ann, ok := parseDeepLink(rawURL)
	if !ok {
		return
	}
	opened.openPaperTarget(id, page, ann)
	bringForward()
}

// TakeOpened returns what the system asked the app to open since the last
// call, and forgets it: files to import and the paper of a clicked
// notification.
func (*LibraryService) TakeOpened() Opened {
	return opened.take()
}

// openFile receives a file opened with the app, as from Finder's "Open
// With" or dropped on the Dock icon. It runs on the main thread, also
// before the app is ready when the app is launched with the file.
func openFile(path string) {
	opened.addFile(path)
	bringForward()
}

// bringForward makes the app the active one and shows its window, also
// one minimized or hidden. Before there is a window, as while the app is
// launched with a file, the system brings the app forward itself.
func bringForward() {
	notifier.mu.Lock()
	win := notifier.win
	notifier.mu.Unlock()
	if win == nil {
		return
	}
	mygo.App.Focus()
	if win.IsMinimized() {
		win.Restore()
	}
	win.Show()
	win.Focus()
}
