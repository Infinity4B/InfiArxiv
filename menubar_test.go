package main

import (
	"slices"
	"testing"

	"github.com/egoist/mygo"
)

func TestMenuHasEveryCommand(t *testing.T) {
	m := menu()
	labels := commandLabels()
	seen := map[string]bool{}
	for _, c := range menuCommands {
		if seen[c.ID] {
			t.Errorf("command %q listed twice", c.ID)
		}
		seen[c.ID] = true
		if labels[c.ID] == "" {
			t.Errorf("command %q has no label", c.ID)
		}
		it := m.ItemByID(c.ID)
		if it == nil {
			t.Fatalf("command %q is not in the menu bar", c.ID)
		}
		if it.Accelerator != c.Accelerator {
			t.Errorf("%q: accelerator %q, want %q", c.ID, it.Accelerator, c.Accelerator)
		}
		// Until the page says what applies, nothing is on.
		if it.IsEnabled() {
			t.Errorf("%q: enabled %v at start", c.ID, it.IsEnabled())
		}
	}
	if len(labels) != len(menuCommands) {
		t.Errorf("%d labels for %d commands", len(labels), len(menuCommands))
	}
	// Each shortcut belongs to one item.
	var accels []string
	for _, c := range menuCommands {
		if c.Accelerator == "" {
			continue
		}
		if slices.Contains(accels, c.Accelerator) {
			t.Errorf("shortcut %q given twice", c.Accelerator)
		}
		accels = append(accels, c.Accelerator)
	}
}

func TestMenuStateTurnsCommandsOnAndOff(t *testing.T) {
	m := menu()
	var svc MenuService
	svc.SetState(MenuState{Enabled: []string{"find", "viewOriginal", "viewSplit", "assistant", "quickOpen", "nope"}, Checked: []string{"viewSplit", "assistant"}})
	for id, want := range map[string]bool{"find": true, "viewOriginal": true, "viewSplit": true, "translate": false, "back": false, "assistant": true, "quickOpen": true, "search": false} {
		if got := m.ItemByID(id).IsEnabled(); got != want {
			t.Errorf("%q enabled = %v, want %v", id, got, want)
		}
	}
	for id, want := range map[string]bool{"viewSplit": true, "viewOriginal": false, "assistant": true, "notes": false} {
		if got := m.ItemByID(id).IsChecked(); got != want {
			t.Errorf("%q checked = %v, want %v", id, got, want)
		}
	}
	// The next state replaces it: the mode moves, the assistant closes, and
	// what no longer applies goes off.
	svc.SetState(MenuState{Enabled: []string{"viewHover", "assistant"}, Checked: []string{"viewHover"}})
	for id, want := range map[string]bool{"find": false, "viewSplit": false, "viewHover": true, "assistant": true} {
		if got := m.ItemByID(id).IsEnabled(); got != want {
			t.Errorf("then %q enabled = %v, want %v", id, got, want)
		}
	}
	for id, want := range map[string]bool{"viewSplit": false, "viewHover": true, "assistant": false} {
		if got := m.ItemByID(id).IsChecked(); got != want {
			t.Errorf("then %q checked = %v, want %v", id, got, want)
		}
	}
	if m.ItemByID("viewHover").Type != mygo.MenuItemRadio {
		t.Errorf("the modes are not radio items")
	}
}
