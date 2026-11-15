package translate

import (
	"sync"
	"time"
)

// progressEvery is the least time between two broadcasts of a running
// task's progress. The engine reports after every paragraph, many times a
// second with several requests in flight, and each broadcast redraws the
// task in the window.
var progressEvery = 250 * time.Millisecond

// throttle runs fn at most once every interval: a call within the
// interval of the last run is put off to its end, and the calls put off
// together run once.
type throttle struct {
	every time.Duration
	fn    func()

	// mu is held while fn runs, so runs never overlap and Stop waits for
	// one under way.
	mu      sync.Mutex
	last    time.Time
	timer   *time.Timer
	gen     uint64 // counts the timers, so a stale one does nothing
	stopped bool
}

func newThrottle(every time.Duration, fn func()) *throttle {
	return &throttle{every: every, fn: fn}
}

// Do runs fn now if the interval has passed since its last run, or at the
// interval's end otherwise.
func (th *throttle) Do() {
	th.mu.Lock()
	defer th.mu.Unlock()
	if th.stopped || th.timer != nil {
		return
	}
	if wait := th.every - time.Since(th.last); wait > 0 {
		th.gen++
		gen := th.gen
		th.timer = time.AfterFunc(wait, func() { th.flush(gen) })
		return
	}
	th.runLocked()
}

// Now runs fn at once, dropping a run put off: for changes that must show
// without delay.
func (th *throttle) Now() {
	th.mu.Lock()
	defer th.mu.Unlock()
	if th.stopped {
		return
	}
	th.cancelLocked()
	th.runLocked()
}

// Stop drops a run put off and keeps fn from running again, waiting for a
// run under way: what is sent after Stop returns is not overtaken by an
// older progress.
func (th *throttle) Stop() {
	th.mu.Lock()
	defer th.mu.Unlock()
	th.stopped = true
	th.cancelLocked()
}

// flush runs the call put off as gen, unless it was dropped since.
func (th *throttle) flush(gen uint64) {
	th.mu.Lock()
	defer th.mu.Unlock()
	if th.stopped || th.timer == nil || th.gen != gen {
		return
	}
	th.timer = nil
	th.runLocked()
}

func (th *throttle) cancelLocked() {
	if th.timer != nil {
		th.timer.Stop()
		th.timer = nil
	}
}

func (th *throttle) runLocked() {
	th.fn()
	th.last = time.Now()
}
