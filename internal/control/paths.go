// Package control implements the local Unix-socket control protocol, file
// locking, path resolution, and shared library queries used by both the
// InfiArxiv desktop app and the infiarxiv CLI.
package control

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"infiarxiv/internal/storage"
	"infiarxiv/internal/store"
)

const (
	// AppNameProd and AppNameDev match the application names mygo uses for
	// PathUserData in production and development builds.
	AppNameProd = "InfiArxiv"
	AppNameDev  = "InfiArxiv Dev"

	// SocketName is the Unix domain socket inside the data directory.
	SocketName = "control.sock"
	// LockName is the flock file inside the data directory.
	LockName = "lock"
)

// ResolveDataDir resolves the app's data directory with the same precedence
// as the CLI flags: explicit flagDir > INFIARXIV_DATA_DIR > --dev > default.
func ResolveDataDir(flagDir string, dev bool) (string, error) {
	if p := strings.TrimSpace(flagDir); p != "" {
		return absExpand(p)
	}
	if p := strings.TrimSpace(os.Getenv("INFIARXIV_DATA_DIR")); p != "" {
		return absExpand(p)
	}
	cfg, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	name := AppNameProd
	if dev {
		name = AppNameDev
	}
	return filepath.Join(cfg, name), nil
}

func absExpand(p string) (string, error) {
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if p == "~" {
			p = home
		} else {
			p = filepath.Join(home, p[2:])
		}
	}
	return filepath.Abs(p)
}

// maxUnixSocketPath leaves headroom below macOS's 104-byte sun_path limit.
const maxUnixSocketPath = 100

// SocketPath returns the control socket path for dataDir. Normally it is
// <dataDir>/control.sock; when that path exceeds the Unix domain socket path
// limit (e.g. a deeply nested custom HOME or --data-dir on macOS), both the
// App and CLI deterministically fall back to a short user-scoped path in /tmp.
func SocketPath(dataDir string) string {
	direct := filepath.Join(dataDir, SocketName)
	if len(direct) <= maxUnixSocketPath {
		return direct
	}
	clean := filepath.Clean(dataDir)
	if runtime.GOOS == "windows" {
		sum := sha256.Sum256([]byte(strings.ToLower(clean)))
		return filepath.Join(os.TempDir(), hex.EncodeToString(sum[:8])+".sock")
	}
	sum := sha256.Sum256([]byte(clean))
	name := fmt.Sprintf("infiarxiv-%d-%s.sock", os.Getuid(), hex.EncodeToString(sum[:8]))
	// Keep the fallback socket out of the shared /tmp namespace. The private
	// directory also prevents a different user from racing the socket before
	// the listener can apply its file mode.
	dir := filepath.Join(os.TempDir(), fmt.Sprintf("infiarxiv-%d", os.Getuid()))
	_ = os.MkdirAll(dir, 0o700)
	_ = os.Chmod(dir, 0o700)
	if tmp := filepath.Join(dir, name); len(tmp) <= maxUnixSocketPath {
		return tmp
	}
	return filepath.Join(os.TempDir(), name)
}

// LockPath returns the lock file path inside dataDir.
func LockPath(dataDir string) string { return filepath.Join(dataDir, LockName) }

// noopKeyStore satisfies store.KeyStore without touching the OS keychain.
// The CLI only needs non-secret settings such as LibraryDir and Sync.URL.
type noopKeyStore struct{}

func (noopKeyStore) Get(string) (string, error) { return "", errors.ErrUnsupported }
func (noopKeyStore) Set(string, string) error   { return errors.ErrUnsupported }
func (noopKeyStore) Delete(string) error        { return errors.ErrUnsupported }

// ResolveStorage reads settings.json in dataDir (without touching the keychain)
// and resolves the storage paths using the same rule as storage.New.
func ResolveStorage(dataDir string) (storage.Paths, *store.Store, error) {
	st, err := store.Open(filepath.Join(dataDir, "settings.json"), noopKeyStore{})
	if err != nil {
		return storage.Paths{}, nil, err
	}
	return storage.New(dataDir, st.Get().LibraryDir), st, nil
}
