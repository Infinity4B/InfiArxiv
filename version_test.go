package main

import (
	"testing"

	"github.com/egoist/mygo"
)

func TestSettingsAppVersion(t *testing.T) {
	orig := mygo.App.Version()
	t.Cleanup(func() { mygo.App.SetVersion(orig) })

	mygo.App.SetVersion("0.1.0-rc.1")
	if got := (SettingsService{}).AppVersion(); got != "0.1.0-rc.1" {
		t.Fatalf("AppVersion() = %q, want %q", got, "0.1.0-rc.1")
	}

	mygo.App.SetVersion("")
	if got := (SettingsService{}).AppVersion(); got != "" {
		t.Fatalf("AppVersion() empty = %q, want empty", got)
	}
}
