//go:build !windows

package main

import "errors"

func launchWindowsDesktop() error { return errors.ErrUnsupported }
