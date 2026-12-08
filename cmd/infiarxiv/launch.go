package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const macBundleID = "com.infinity4b.infiarxiv"

// defaultLaunchApp starts the installed desktop InfiArxiv application.
func defaultLaunchApp(ctx context.Context, _ string, dev bool) error {
	if custom := strings.TrimSpace(os.Getenv("INFIARXIV_OPEN_CMD")); custom != "" {
		shell, flag := "sh", "-c"
		if runtime.GOOS == "windows" {
			shell, flag = "cmd", "/c"
		}
		cmd := exec.CommandContext(ctx, shell, flag, custom)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("启动应用失败：%v %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	if dev {
		return errors.New("未检测到运行中的 InfiArxiv 开发版，请先运行 npm run dev 启动应用")
	}
	if runtime.GOOS == "windows" {
		return launchWindowsDesktop()
	}
	if runtime.GOOS != "darwin" {
		return errors.New("未检测到运行中的 InfiArxiv，请先手动启动应用")
	}
	if bundle := findMacAppBundle(); bundle != "" {
		if out, err := exec.CommandContext(ctx, "open", "-a", bundle).CombinedOutput(); err != nil {
			return fmt.Errorf("启动 InfiArxiv 失败：%v %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	if out, err := exec.CommandContext(ctx, "open", "-b", macBundleID).CombinedOutput(); err != nil {
		return fmt.Errorf("无法找到并启动 InfiArxiv.app：%v %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func findMacAppBundle() string {
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		dir := exe
		for range 6 {
			dir = filepath.Dir(dir)
			if strings.HasSuffix(dir, ".app") {
				if st, err := os.Stat(dir); err == nil && st.IsDir() {
					return dir
				}
			}
		}
	}
	candidates := []string{"/Applications/InfiArxiv.app"}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, "Applications", "InfiArxiv.app"))
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return c
		}
	}
	return ""
}

func windowsDesktopPath(cli, local string, registry func() string) string {
	exists := func(dir string) string {
		if dir == "" {
			return ""
		}
		path := filepath.Join(dir, "InfiArxiv.exe")
		if st, err := os.Stat(path); err == nil && st.Mode().IsRegular() {
			return path
		}
		return ""
	}
	if cli != "" {
		if path := exists(filepath.Dir(filepath.Dir(cli))); path != "" {
			return path
		}
	}
	if local != "" {
		if path := exists(filepath.Join(local, "Programs", "InfiArxiv")); path != "" {
			return path
		}
	}
	return exists(registry())
}
