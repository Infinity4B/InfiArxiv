package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/egoist/mygo"

	"infiarxiv/internal/translate"
)

// OpenPaper asks the page to open a paper, as when the user clicks the
// notification of its finished translation.
var OpenPaper = mygo.NewEvent[string]("paper:open")

// noteIDPrefix begins the IDs of the notifications of tasks, followed by
// the paper's ID: a click on one opens its paper, also after a relaunch.
const noteIDPrefix = "paper:"

// taskNotifier tells of translation tasks outside the window: the Dock
// icon's badge counts the active ones, and a task that ends while the app
// is in the background gets a system notification.
type taskNotifier struct {
	mu sync.Mutex
	// status is the last status seen of each task, to act on changes only.
	status map[string]translate.Status
	badge  string
	win    *mygo.Window
}

var notifier = &taskNotifier{status: map[string]translate.Status{}}

// seed records the tasks there are at start, which end nothing.
func (n *taskNotifier) seed(tasks []translate.Task) {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, t := range tasks {
		n.status[t.ID] = t.Status
	}
}

// setWindow is the window whose focus decides whether to notify.
func (n *taskNotifier) setWindow(w *mygo.Window) {
	n.mu.Lock()
	n.win = w
	n.mu.Unlock()
}

// changed is called with every change of a task, active being how many
// are queued or running now. Progress changes nothing here.
func (n *taskNotifier) changed(t translate.Task, active int) {
	n.mu.Lock()
	prev, seen := n.status[t.ID]
	n.status[t.ID] = t.Status
	label := badgeLabel(active)
	setBadge := label != n.badge
	n.badge = label
	win := n.win
	n.mu.Unlock()
	if setBadge {
		mygo.App.Dock.SetBadge(label)
	}
	if seen && prev == t.Status {
		return
	}
	title, body, ok := endNote(t)
	if !ok || inForeground(win) {
		return
	}
	go func() {
		note := mygo.NewNotification(mygo.NotificationOptions{
			ID: noteIDPrefix + t.PaperID, Title: title, Body: body, Group: "translations",
		})
		if err := note.Show(); err != nil && !errors.Is(err, mygo.ErrNotificationsDenied) {
			log.Printf("notify: %v", err)
		}
	}()
}

// forget drops the tasks that are gone.
func (n *taskNotifier) forget(keep []translate.Task) {
	ids := make(map[string]bool, len(keep))
	for _, t := range keep {
		ids[t.ID] = true
	}
	n.mu.Lock()
	for id := range n.status {
		if !ids[id] {
			delete(n.status, id)
		}
	}
	n.mu.Unlock()
}

// inForeground reports whether the user is looking at the window: the app
// is the active one and its window has the focus.
func inForeground(win *mygo.Window) bool {
	if !mygo.App.IsActive() {
		return false
	}
	return win == nil || win.IsFocused()
}

// badgeLabel is the Dock badge for active tasks, "" for none.
func badgeLabel(active int) string {
	if active <= 0 {
		return ""
	}
	return strconv.Itoa(active)
}

// endNote is the notification of a task that has just ended: its title
// and body, and whether it ends in a way worth telling.
func endNote(t translate.Task) (title, body string, ok bool) {
	name := plainTitle(t.Title)
	switch t.Status {
	case translate.StatusCompleted:
		return "翻译完成", name, true
	case translate.StatusReview:
		return "翻译完成（需检查）", name + "\n" + t.Message, true
	case translate.StatusFailed:
		return "翻译失败", name + "\n" + t.Message, true
	}
	return "", "", false
}

// mathMarks are what TeX in a title is written with, dropped from the text
// of a notification, which cannot show math: "$O(n\log n)$" reads
// "O(n log n)".
var mathMarks = strings.NewReplacer("$", "", "{", "", "}", "", "^", "", "_", "", `\`, " ")

// plainTitle is a paper's title as plain text, for a notification.
func plainTitle(title string) string {
	if !strings.ContainsAny(title, `$\`) {
		return title
	}
	return strings.Join(strings.Fields(mathMarks.Replace(title)), " ")
}

// notedPaper is the paper a notification's ID names, if it is one of a
// task's.
func notedPaper(id string) (string, bool) {
	paper, ok := strings.CutPrefix(id, noteIDPrefix)
	return paper, ok && paper != ""
}

// openNoted opens the paper of a clicked notification in the window.
func openNoted(id string) {
	paper, ok := notedPaper(id)
	if !ok {
		return
	}
	mygo.App.Focus()
	notifier.mu.Lock()
	win := notifier.win
	notifier.mu.Unlock()
	if win != nil {
		win.Show()
		win.Focus()
	}
	_ = OpenPaper.Broadcast(paper)
}

// logTarget is what to show of a paper's translation log in the folder
// logs: the log, if there is one, otherwise the folder. A paper ID that is
// not a plain name gets the folder.
func logTarget(logs, paperID string) string {
	if paperID == "" || paperID != filepath.Base(paperID) || strings.HasPrefix(paperID, ".") {
		return logs
	}
	f := translate.LogFile(logs, paperID)
	if st, err := os.Stat(f); err == nil && st.Mode().IsRegular() {
		return f
	}
	return logs
}
