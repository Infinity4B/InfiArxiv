package control

import (
	"context"
	"errors"
	"os"
	"time"
)

// Lock is an exclusive advisory file lock on <dataDir>/lock, coordinating
// access between the App and the CLI when the App is not running.
type Lock struct {
	f *os.File
}

// ErrLockBusy is returned by TryAcquireLock when another process holds the lock.
var ErrLockBusy = errors.New("文献库正被另一个进程占用")

// AcquireLock acquires the exclusive lock in dataDir, retrying until acquired
// or ctx is done. If onWait is non-nil, it is called before sleeping whenever
// the lock is held; if onWait returns a non-nil error, waiting stops and that
// error is returned (used by the CLI to detect that the App finished starting
// and opened control.sock).
func AcquireLock(ctx context.Context, dataDir string, onWait func() error) (*Lock, error) {
	for {
		lock, err := TryAcquireLock(dataDir)
		if err == nil {
			return lock, nil
		}
		if !errors.Is(err, ErrLockBusy) {
			return nil, err
		}
		if onWait != nil {
			if stopErr := onWait(); stopErr != nil {
				return nil, stopErr
			}
		}
		select {
		case <-ctx.Done():
			return nil, errors.New("等待文献库锁超时：另一个 InfiArxiv 进程正在操作文献库")
		case <-time.After(25 * time.Millisecond):
		}
	}
}
