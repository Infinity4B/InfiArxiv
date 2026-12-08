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
	"time"

	"github.com/egoist/mygo"
)

// CLIStatus describes whether the bundled infiarxiv CLI binary is available
// and linked into ~/.local/bin/infiarxiv.
type CLIStatus struct {
	Available  bool   `json:"available"`
	BinaryPath string `json:"binaryPath"`
	LinkPath   string `json:"linkPath"`
	Installed  bool   `json:"installed"`
	InPath     bool   `json:"inPath"`
	PathHint   string `json:"pathHint"`
}

func cliBinaryName() string {
	if runtime.GOOS == "windows" {
		return "infiarxiv.exe"
	}
	return "infiarxiv"
}

func defaultCLILinkPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if runtime.GOOS == "windows" {
		return filepath.Join(home, ".local", "bin", "infiarxiv.cmd"), nil
	}
	return filepath.Join(home, ".local", "bin", cliBinaryName()), nil
}

func bundledCLIPath() string {
	resDir, err := mygo.App.Path(mygo.PathResources)
	if err != nil || resDir == "" {
		return ""
	}
	return filepath.Join(resDir, "bin", cliBinaryName())
}

// CLIStatus reports the installation state of the bundled CLI tool.
func (SettingsService) CLIStatus() (CLIStatus, error) {
	linkPath, err := defaultCLILinkPath()
	if err != nil {
		return CLIStatus{}, err
	}
	binPath := bundledCLIPath()
	return cliStatusAt(binPath, linkPath, effectiveUserPath()), nil
}

// InstallCLI creates (or updates) a symlink at ~/.local/bin/infiarxiv pointing
// to the bundled CLI binary inside the app bundle.
func (SettingsService) InstallCLI() (CLIStatus, error) {
	linkPath, err := defaultCLILinkPath()
	if err != nil {
		return CLIStatus{}, err
	}
	binPath := bundledCLIPath()
	if err := installCLIAt(binPath, linkPath); err != nil {
		return cliStatusAt(binPath, linkPath, effectiveUserPath()), err
	}
	return cliStatusAt(binPath, linkPath, effectiveUserPath()), nil
}

func cliStatusAt(binaryPath, linkPath, pathEnv string) CLIStatus {
	st := CLIStatus{
		BinaryPath: binaryPath,
		LinkPath:   linkPath,
	}
	if binaryPath != "" {
		if info, err := os.Stat(binaryPath); err == nil && !info.IsDir() {
			st.Available = true
		}
	}
	if st.Available && linkPath != "" {
		if runtime.GOOS == "windows" {
			data, err := os.ReadFile(linkPath)
			st.Installed = err == nil && string(data) == windowsShim(binaryPath)
		} else if target, err := os.Readlink(linkPath); err == nil {
			if !filepath.IsAbs(target) {
				target = filepath.Join(filepath.Dir(linkPath), target)
			}
			cleanTarget, err1 := filepath.EvalSymlinks(target)
			cleanBin, err2 := filepath.EvalSymlinks(binaryPath)
			if err1 == nil && err2 == nil && cleanTarget == cleanBin {
				st.Installed = true
			} else if filepath.Clean(target) == filepath.Clean(binaryPath) {
				st.Installed = true
			}
		}
	}
	if linkPath != "" {
		st.InPath = dirInPath(pathEnv, filepath.Dir(linkPath))
		if !st.InPath {
			if runtime.GOOS == "windows" {
				dir := strings.ReplaceAll(filepath.Dir(linkPath), "'", "''")
				st.PathHint = fmt.Sprintf(`[Environment]::SetEnvironmentVariable('Path', ([Environment]::GetEnvironmentVariable('Path', 'User') + ';%s'), 'User')`, dir)
			} else {
				st.PathHint = `export PATH="$HOME/.local/bin:$PATH"`
			}
		}
	}
	return st
}

func windowsShim(binaryPath string) string {
	return "@echo off\r\nsetlocal DisableDelayedExpansion\r\n\"" + strings.ReplaceAll(binaryPath, "%", "%%") + "\" %*\r\n"
}

func installCLIAt(binaryPath, linkPath string) error {
	if binaryPath == "" {
		return errors.New("未找到应用内置的命令行工具")
	}
	info, err := os.Stat(binaryPath)
	if err != nil || info.IsDir() {
		return errors.New("此版本未内置命令行工具")
	}
	dir := filepath.Dir(linkPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("无法创建目录 %s：%w", dir, err)
	}
	if runtime.GOOS == "windows" {
		shim := windowsShim(binaryPath)
		f, err := os.OpenFile(linkPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if errors.Is(err, os.ErrExist) {
			data, readErr := os.ReadFile(linkPath)
			if readErr == nil && string(data) == shim {
				return nil
			}
			return fmt.Errorf("%s 已存在，请先移除旧的命令行入口再安装", linkPath)
		}
		if err != nil {
			return err
		}
		_, err = f.WriteString(shim)
		err = errors.Join(err, f.Close())
		if err != nil {
			_ = os.Remove(linkPath)
		}
		return err
	}
	if fi, err := os.Lstat(linkPath); err == nil {
		if fi.Mode()&os.ModeSymlink == 0 {
			return fmt.Errorf("%s 已存在且不是软链接，请先手动移除后再安装", linkPath)
		}
		if err := os.Remove(linkPath); err != nil {
			return fmt.Errorf("无法更新已有软链接：%w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Symlink(binaryPath, linkPath); err != nil {
		return fmt.Errorf("创建软链接失败：%w", err)
	}
	return nil
}

func dirInPath(pathEnv, dir string) bool {
	if pathEnv == "" || dir == "" {
		return false
	}
	cleanDir := filepath.Clean(dir)
	resolvedDir, err := filepath.EvalSymlinks(cleanDir)
	if err != nil {
		resolvedDir = cleanDir
	}
	for _, entry := range filepath.SplitList(pathEnv) {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if entry == "~" || strings.HasPrefix(entry, "~/") {
			if home, err := os.UserHomeDir(); err == nil {
				if entry == "~" {
					entry = home
				} else {
					entry = filepath.Join(home, entry[2:])
				}
			}
		}
		cleanEntry := filepath.Clean(entry)
		if cleanEntry == cleanDir || (runtime.GOOS == "windows" && strings.EqualFold(cleanEntry, cleanDir)) {
			return true
		}
		if r, err := filepath.EvalSymlinks(cleanEntry); err == nil && r == resolvedDir {
			return true
		}
	}
	return false
}

// effectiveUserPath returns the PATH seen by the user's login shell when
// possible, because macOS GUI apps launched from Finder/Dock inherit only
// launchd's minimal PATH.
func effectiveUserPath() string {
	envPath := os.Getenv("PATH")
	if runtime.GOOS == "windows" {
		return envPath
	}
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/zsh"
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, shell, "-lc", `printf '%s' "$PATH"`).Output()
	if err != nil || len(out) == 0 {
		return envPath
	}
	return string(out)
}
