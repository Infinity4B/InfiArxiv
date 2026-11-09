// InfiArxiv is a desktop reader for arXiv papers with translation shown in
// place over the PDF and questions about selected passages.
package main

import (
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"

	"infiarxiv/internal/assistant"
	"infiarxiv/internal/engine"
	"infiarxiv/internal/library"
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
	// fontsDir holds the fonts embedded into exported PDFs.
	fontsDir string
}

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
	if c.lib, err = library.Open(filepath.Join(data, "library")); err != nil {
		return err
	}
	c.assistant = assistant.New(c.lib)
	c.queue, err = translate.NewQueue(filepath.Join(data, "tasks.json"), c.settings, c.lib)
	if err != nil {
		return err
	}
	c.queue.OnChange = func(t translate.Task) { _ = TaskChanged.Broadcast(t) }
	c.queue.OnPaper = func(p library.Paper) { _ = PaperChanged.Broadcast(p) }
	c.queue.OnSegments = func(paperID, language string, segs []engine.Segment) {
		_ = TranslationSegments.Broadcast(SegmentsInfo{PaperID: paperID, Language: language, Items: segs})
	}
	c.queue.Start()
	c.fontsDir = filepath.Join(data, "fonts")
	_ = os.MkdirAll(c.fontsDir, 0o700)
	// PDFs and other files of the library, for the viewer, and the fonts
	// of exported PDFs.
	if err := mygo.Protocol.Handle("paper", mygo.FileServer(os.DirFS(c.lib.FilesRoot()))); err != nil {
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
	mygo.Bind(&SettingsService{})
	mygo.Bind(&LibraryService{})
	mygo.Bind(&ArxivService{})
	mygo.Bind(&TranslatorService{})
	mygo.Bind(&AssistantService{})

	mygo.App.WhenReady(func() {
		app.once.Do(func() {
			app.err = app.init()
			close(app.ready)
		})
		if app.err != nil {
			mygo.Dialog.Error("InfiArxiv 无法启动", app.err.Error())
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
		startDebugServer(win)
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
