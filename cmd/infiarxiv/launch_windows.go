package main

import (
	"errors"
	"os"
	"os/exec"

	"golang.org/x/sys/windows/registry"
)

func launchWindowsDesktop() error {
	exe, _ := os.Executable()
	path := windowsDesktopPath(exe, os.Getenv("LOCALAPPDATA"), registryInstallDir)
	if path == "" {
		return errors.New("未找到 InfiArxiv.exe，请先启动桌面应用")
	}
	cmd := exec.Command(path)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func registryInstallDir() string {
	for _, root := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		k, err := registry.OpenKey(root, `Software\Microsoft\Windows\CurrentVersion\Uninstall\`+macBundleID, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		dir, kind, err := k.GetStringValue("InstallLocation")
		k.Close()
		if err == nil && kind == registry.EXPAND_SZ {
			dir, err = registry.ExpandString(dir)
		}
		if err == nil && dir != "" {
			return dir
		}
	}
	return ""
}
