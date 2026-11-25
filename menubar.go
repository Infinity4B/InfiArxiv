package main

import (
	"slices"
	"sync"

	"github.com/egoist/mygo"

	"infiarxiv/locales"
)

// MenuCommand asks the page to carry out a command of the menu bar, by its
// name (see menuCommands).
var MenuCommand = mygo.NewEvent[string]("menu:command")

// A menuCommand is an item of the menu bar that the page carries out. The
// page has the first look at every key the window gets, so it also takes
// the item's shortcut itself (src/shortcuts.ts) and keeps it from the menu;
// a click on the item comes to it as MenuCommand. Either way the command
// runs once.
type menuCommand struct {
	// ID is the command's name, as the page knows it.
	ID          string
	Accelerator string
	Type        mygo.MenuItemType
}

// menuCommands are the menu bar's commands. Their names are those of
// Command in src/shortcuts.ts, and their shortcuts those of SHORTCUTS there.
var menuCommands = []menuCommand{
	{ID: "closeTab", Accelerator: "CmdOrCtrl+W"},
	{ID: "reopenTab", Accelerator: "Shift+CmdOrCtrl+T"},
	{ID: "prevTab", Accelerator: "Shift+CmdOrCtrl+["},
	{ID: "nextTab", Accelerator: "Shift+CmdOrCtrl+]"},
	{ID: "sidebar", Accelerator: "Alt+CmdOrCtrl+S", Type: mygo.MenuItemCheckbox},
	{ID: "assistant", Accelerator: "Alt+CmdOrCtrl+A", Type: mygo.MenuItemCheckbox},
	{ID: "notes", Accelerator: "Alt+CmdOrCtrl+N", Type: mygo.MenuItemCheckbox},
	{ID: "search", Accelerator: "CmdOrCtrl+K"},
	{ID: "viewOriginal", Accelerator: "Alt+CmdOrCtrl+1", Type: mygo.MenuItemRadio},
	{ID: "viewTranslated", Accelerator: "Alt+CmdOrCtrl+2", Type: mygo.MenuItemRadio},
	{ID: "viewSplit", Accelerator: "Alt+CmdOrCtrl+3", Type: mygo.MenuItemRadio},
	{ID: "viewHover", Accelerator: "Alt+CmdOrCtrl+4", Type: mygo.MenuItemRadio},
	{ID: "night", Type: mygo.MenuItemCheckbox},
	{ID: "find", Accelerator: "CmdOrCtrl+F"},
	{ID: "findNext", Accelerator: "CmdOrCtrl+G"},
	{ID: "findPrevious", Accelerator: "Shift+CmdOrCtrl+G"},
	{ID: "back", Accelerator: "CmdOrCtrl+["},
	{ID: "forward", Accelerator: "CmdOrCtrl+]"},
	{ID: "previousPage", Accelerator: "PageUp"},
	{ID: "nextPage", Accelerator: "PageDown"},
	{ID: "goToPage"},
	{ID: "outline", Type: mygo.MenuItemCheckbox},
	{ID: "translate", Accelerator: "CmdOrCtrl+T"},
	{ID: "newChat", Accelerator: "CmdOrCtrl+N"},
}

// commandLabels are the menu items' labels, in the language the app shows.
func commandLabels() map[string]string {
	return map[string]string{
		"closeTab":       locales.MenuCloseTab(),
		"reopenTab":      locales.MenuReopenTab(),
		"prevTab":        locales.MenuPrevTab(),
		"nextTab":        locales.MenuNextTab(),
		"sidebar":        locales.MenuSidebar(),
		"assistant":      locales.MenuAssistant(),
		"notes":          locales.MenuNotes(),
		"search":         locales.MenuSearch(),
		"viewOriginal":   locales.MenuViewOriginal(),
		"viewTranslated": locales.MenuViewTranslated(),
		"viewSplit":      locales.MenuViewSplit(),
		"viewHover":      locales.MenuViewHover(),
		"night":          locales.MenuNight(),
		"find":           locales.MenuFind(),
		"findNext":       locales.MenuFindNext(),
		"findPrevious":   locales.MenuFindPrevious(),
		"back":           locales.MenuBack(),
		"forward":        locales.MenuForward(),
		"previousPage":   locales.MenuPreviousPage(),
		"nextPage":       locales.MenuNextPage(),
		"goToPage":       locales.MenuGoToPage(),
		"outline":        locales.MenuOutline(),
		"translate":      locales.MenuTranslate(),
		"newChat":        locales.MenuNewChat(),
	}
}

func commandByID(id string) (menuCommand, bool) {
	i := slices.IndexFunc(menuCommands, func(c menuCommand) bool { return c.ID == id })
	if i < 0 {
		return menuCommand{}, false
	}
	return menuCommands[i], true
}

// appMenu is the menu bar, whose items MenuService.SetState turns on and
// off.
var appMenu struct {
	sync.Mutex
	menu *mygo.Menu
}

// menu is the app's menu bar: the standard menus, with Settings… (⌘,) in
// the app menu, the panels and the reader's modes in the View menu before
// its standard items, and a Reading menu. Until the page says what applies
// (MenuService.SetState), its commands are off.
func menu() *mygo.Menu {
	labels := commandLabels()
	cmd := func(id string) *mygo.MenuItem {
		c, ok := commandByID(id)
		if !ok {
			panic("menu: no command " + id)
		}
		return &mygo.MenuItem{
			ID:          id,
			Label:       labels[id],
			Type:        c.Type,
			Accelerator: c.Accelerator,
			Disabled:    true,
			Click: func(*mygo.MenuItem, *mygo.Window) {
				_ = MenuCommand.Broadcast(id)
			},
		}
	}
	m := mygo.NewMenu([]*mygo.MenuItem{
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
		{Role: mygo.RoleFileMenu, Submenu: []*mygo.MenuItem{
			cmd("closeTab"),
			cmd("reopenTab"),
			mygo.Separator(),
			{Role: mygo.RoleClose, Accelerator: "Shift+CmdOrCtrl+W"},
		}},
		{Role: mygo.RoleEditMenu},
		{Role: mygo.RoleViewMenu, Submenu: []*mygo.MenuItem{
			cmd("sidebar"),
			cmd("assistant"),
			cmd("notes"),
			cmd("search"),
			mygo.Separator(),
			cmd("viewOriginal"),
			cmd("viewTranslated"),
			cmd("viewSplit"),
			cmd("viewHover"),
			mygo.Separator(),
			cmd("night"),
			mygo.Separator(),
			// The View menu's standard items (mygo's RoleViewMenu).
			{Role: mygo.RoleReload},
			{Role: mygo.RoleForceReload},
			{Role: mygo.RoleToggleDevTools},
			mygo.Separator(),
			{Role: mygo.RoleResetZoom},
			{Role: mygo.RoleZoomIn},
			{Role: mygo.RoleZoomOut},
			mygo.Separator(),
			{Role: mygo.RoleToggleFullScreen},
		}},
		{Label: locales.ReadingMenu(), Submenu: []*mygo.MenuItem{
			cmd("find"),
			cmd("findNext"),
			cmd("findPrevious"),
			mygo.Separator(),
			cmd("back"),
			cmd("forward"),
			cmd("previousPage"),
			cmd("nextPage"),
			cmd("goToPage"),
			cmd("outline"),
			mygo.Separator(),
			cmd("translate"),
			cmd("newChat"),
		}},
		{Role: mygo.RoleWindowMenu, Submenu: []*mygo.MenuItem{
			{Role: mygo.RoleMinimize},
			{Role: mygo.RoleZoom},
			mygo.Separator(),
			cmd("prevTab"),
			cmd("nextTab"),
			mygo.Separator(),
			{Role: mygo.RoleFront},
		}},
	})
	appMenu.Lock()
	appMenu.menu = m
	appMenu.Unlock()
	return m
}

// MenuService lets the page keep the menu bar in step with what it shows.
type MenuService struct{}

// MenuState is what the page shows, as the menu bar's commands have it.
type MenuState struct {
	// Enabled are the commands that apply now; the menu turns the others
	// off.
	Enabled []string `json:"enabled"`
	// Checked are the checkbox and radio commands that are on: the panels
	// shown, the reader's mode, night reading, the outline.
	Checked []string `json:"checked"`
}

// SetState turns the menu bar's commands on and off, and checks those that
// are on, as the page shows now. Names it does not know are ignored.
func (MenuService) SetState(s MenuState) {
	appMenu.Lock()
	m := appMenu.menu
	appMenu.Unlock()
	if m == nil {
		return
	}
	for _, c := range menuCommands {
		it := m.ItemByID(c.ID)
		if it == nil {
			continue
		}
		on := slices.Contains(s.Enabled, c.ID)
		if it.IsEnabled() != on {
			it.SetEnabled(on)
		}
		if c.Type == mygo.MenuItemCheckbox || c.Type == mygo.MenuItemRadio {
			// A click checks the item before the page has carried it out:
			// the page's state, sent once it has, is what counts.
			checked := slices.Contains(s.Checked, c.ID)
			if it.IsChecked() != checked {
				it.SetChecked(checked)
			}
		}
	}
}

// CloseWindow closes the main window, used when ⌘W is pressed with no paper tabs open.
func (MenuService) CloseWindow() {
	notifier.mu.Lock()
	win := notifier.win
	notifier.mu.Unlock()
	if win != nil {
		win.Close()
	}
}
