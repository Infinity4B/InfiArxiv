// InfiArxiv is a desktop reader for arXiv papers with translation shown in
// place over the PDF and questions about selected passages.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/control"
	"infiarxiv/internal/engine"
	"infiarxiv/internal/library"
	"infiarxiv/internal/storage"
	"infiarxiv/internal/store"
	"infiarxiv/internal/translate"
)

// core holds the app's state once it is ready. Services reach it through
// get, which waits for initialization.
type core struct {
	once  sync.Once
	ready chan struct{}
	err   error

	lock      *control.Lock
	ctl       *control.Server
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

func (c *core) close() {
	if c.ctl != nil {
		_ = c.ctl.Close()
		c.ctl = nil
	}
	if c.lock != nil {
		_ = c.lock.Release()
		c.lock = nil
	}
}

// errQuit ends the start when the user chose to quit.
var errQuit = errors.New("quit")

var app = &core{ready: make(chan struct{})}

func (c *core) get() (*core, error) {
	<-c.ready
	return c, c.err
}

func (c *core) init() (err error) {
	data, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return err
	}
	// Coordinate with the CLI: if the CLI is writing to the library in direct
	// mode, wait until it releases the flock rather than failing startup.
	lockCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	lock, err := control.AcquireLock(lockCtx, data, nil)
	cancel()
	if err != nil {
		return err
	}
	c.lock = lock
	defer func() {
		if err != nil {
			c.close()
		}
	}()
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
	if err := mygo.Protocol.Handle("font", mygo.FileServer(os.DirFS(c.fontsDir))); err != nil {
		return err
	}
	if srv, err := startControlServer(c); err != nil {
		log.Printf("control: %v", err)
	} else {
		c.ctl = srv
	}
	return nil
}

func main() {
	if !mygo.IsDev() {
		if !mygo.App.RequestSingleInstanceLock() {
			return
		}
		if runtime.GOOS == "windows" && os.Getenv("MYGO_GENERATE") == "" && !mygo.App.IsURLSchemeRegistered("infiarxiv") {
			if err := mygo.App.RegisterURLScheme("infiarxiv"); err != nil {
				log.Printf("register infiarxiv scheme: %v", err)
			}
		}
		// mygo forwards URL and file arguments to the registered open handlers.
		mygo.App.OnSecondInstance(func([]string, string) { bringForward() })
	}
	mygo.App.SetMenu(menu())
	// A click on the notification of a translation that ended brings the
	// window forward on its paper, also one left from an earlier run.
	mygo.App.OnNotificationClick(openNoted)
	// PDFs opened with the app from Finder or dropped on its Dock icon are
	// imported, and the first opens; those the app is launched with wait
	// until the page has read the library.
	mygo.App.OnOpenFile(openFile)
	// Custom URL scheme infiarxiv://paper/<id>?page=<N> jumps to the paper.
	mygo.App.OnOpenURL(openURL)
	mygo.Bind(&SettingsService{})
	mygo.Bind(libraryService)
	mygo.Bind(&ArxivService{})
	mygo.Bind(&TranslatorService{})
	mygo.Bind(&AssistantService{})
	mygo.Bind(&NotesService{})
	mygo.Bind(&AnnotationsService{})
	mygo.Bind(&SyncService{})
	mygo.Bind(&MenuService{})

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
		if mygo.IsDev() {
			startDebugServer(win)
		}
	})
	err := mygo.App.Run()
	app.close()
	if err != nil {
		log.Fatal(err)
	}
}
