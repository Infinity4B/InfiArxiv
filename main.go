// InfiArxiv is a desktop reader for arXiv papers with translation shown in
// place over the PDF and questions about selected passages.
package main

import (
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/engine"
	"infiarxiv/internal/library"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/store"
	"infiarxiv/internal/translate"
	"infiarxiv/locales"
)

// core holds the app's state once it is ready. Services reach it through
// get, which waits for initialization.
type core struct {
	once  sync.Once
	ready chan struct{}
	err   error

	settings  *store.Store
	lib       *library.Library
	queue     *translate.Queue
	assistant *assistant.Assistant
	// paths are where the app keeps its files. paths.Library is where the
	// library was at start; lib.Root() is where it is now.
	paths storage.Paths
	// fontsDir holds the fonts embedded into translated PDFs.
	fontsDir string
	// sync syncs the library folder over WebDAV.
	sync *syncer
}

// errQuit ends the start when the user chose to quit.
var errQuit = errors.New("quit")

var app = &core{ready: make(chan struct{})}

func (c *core) get() (*core, error) {
	<-c.ready
	return c, c.err
}

func (c *core) init() error {
	data, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return err
	}
	if c.settings, err = store.Open(filepath.Join(data, "settings.json"), newKeyStore(data)); err != nil {
		return err
	}
	// The saved theme, before the window opens, so that it opens in it.
	mygo.Theme.SetSource(themeSource(c.settings.Get().Appearance.Theme))
	c.paths = storage.New(data, c.settings.Get().LibraryDir)
	if !c.paths.LibraryExists() && c.settings.Get().LibraryDir != "" {
		// A library on a disk that is not connected: never make an empty
		// one in its place.
		res, err := mygo.Dialog.Message(mygo.MessageOptions{
			Type:    mygo.MessageWarning,
			Message: "找不到文库文件夹",
			Detail:  c.paths.Library + "\n\n文件夹所在的磁盘可能没有连接。连接后重新打开 InfiArxiv，或者先使用默认位置的文库（原文件夹不受影响，之后可在设置中改回）。",
			Buttons: []string{"退出", "使用默认位置"},
		})
		if err != nil || res.Button != 1 {
			return errQuit
		}
		if err := c.settings.SaveLibraryDir(""); err != nil {
			return err
		}
		c.paths = storage.New(data, "")
	}
	// Files of earlier versions move into place; what cannot move stays
	// where it was, and the next start tries again.
	if err := storage.Migrate(c.paths); err != nil {
		log.Printf("storage: migration incomplete: %v", err)
	}
	if c.lib, err = library.Open(c.paths.Library); err != nil {
		return err
	}
	c.assistant = assistant.New(c.lib, c.paths.Conversations)
	c.queue, err = translate.NewQueue(filepath.Join(data, "tasks.json"), c.paths.Logs, c.settings, c.lib)
	if err != nil {
		return err
	}
	notifier.seed(c.queue.List())
	q := c.queue
	c.queue.OnChange = func(t translate.Task) {
		_ = TaskChanged.Broadcast(t)
		notifier.changed(t, q.ActiveCount())
	}
	c.queue.OnPaper = func(p library.Paper) { _ = PaperChanged.Broadcast(p) }
	c.queue.OnSegments = func(paperID, language string, segs []engine.Segment) {
		_ = TranslationSegments.Broadcast(SegmentsInfo{PaperID: paperID, Language: language, Items: segs})
	}
	c.queue.Start()
	c.sync = newSyncer(c)
	c.fontsDir = filepath.Join(data, "fonts")
	_ = os.MkdirAll(c.fontsDir, 0o700)
	// The files of the library, paper://localhost/<paperId>/<file>, from
	// wherever the library is now, and the fonts of translated PDFs.
	papers := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mygo.FileServer(os.DirFS(c.lib.Root())).ServeHTTP(w, r)
	})
	if err := mygo.Protocol.Handle("paper", papers); err != nil {
		return err
	}
	return mygo.Protocol.Handle("font", mygo.FileServer(os.DirFS(c.fontsDir)))
}

// menu is the app's menu bar: the standard menus, with Settings… (⌘,) in
// the app menu.
func menu() *mygo.Menu {
	return mygo.NewMenu([]*mygo.MenuItem{
		{Role: mygo.RoleAppMenu, Submenu: []*mygo.MenuItem{
			{Role: mygo.RoleAbout},
			mygo.Separator(),
			{Label: locales.SettingsMenu(), Accelerator: "CmdOrCtrl+,", Click: func(*mygo.MenuItem, *mygo.Window) {
				_ = OpenSettings.Broadcast("")
			}},
			mygo.Separator(),
			{Role: mygo.RoleServices},
			mygo.Separator(),
			{Role: mygo.RoleHide},
			{Role: mygo.RoleHideOthers},
			{Role: mygo.RoleUnhide},
			mygo.Separator(),
			{Role: mygo.RoleQuit},
		}},
		{Role: mygo.RoleFileMenu},
		{Role: mygo.RoleEditMenu},
		{Role: mygo.RoleViewMenu},
		{Role: mygo.RoleWindowMenu},
	})
}

func main() {
	mygo.App.SetMenu(menu())
	// A click on the notification of a translation that ended brings the
	// window forward on its paper, also one left from an earlier run.
	mygo.App.OnNotificationClick(openNoted)
	// PDFs opened with the app from Finder or dropped on its Dock icon are
	// imported, and the first opens; those the app is launched with wait
	// until the page has read the library.
	mygo.App.OnOpenFile(openFile)
	mygo.Bind(&SettingsService{})
	mygo.Bind(libraryService)
	mygo.Bind(&ArxivService{})
	mygo.Bind(&TranslatorService{})
	mygo.Bind(&AssistantService{})
	mygo.Bind(&SyncService{})

	mygo.App.WhenReady(func() {
		app.once.Do(func() {
			app.err = app.init()
			close(app.ready)
		})
		if errors.Is(app.err, errQuit) {
			mygo.App.Quit()
			return
		}
		if app.err != nil {
			mygo.Dialog.Error("InfiArxiv 无法启动", app.err.Error())
		} else {
			// Syncing starts with the window, and has the last word before
			// the app quits.
			app.sync.start()
			mygo.App.OnBeforeQuit(app.sync.beforeQuit)
		}
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           "InfiArxiv",
			Width:           1440,
			Height:          920,
			MinWidth:        900,
			MinHeight:       600,
			TitleBarStyle:   mygo.TitleBarHidden,
			TitleBarHeight:  44,
			BackgroundColor: "light-dark(#f7f7f5, #17181b)",
			StateKey:        "main",
			URL:             "/",
		})
		notifier.setWindow(win)
		keepOnApp(win)
		startDebugServer(win)
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
