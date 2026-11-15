package translate

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestThrottleCoalescesCalls(t *testing.T) {
	var runs atomic.Int32
	th := newThrottle(100*time.Millisecond, func() { runs.Add(1) })
	defer th.Stop()

	// A burst runs once at once and once more at the interval's end.
	for range 100 {
		th.Do()
	}
	if n := runs.Load(); n != 1 {
		t.Fatalf("after a burst: %d runs, want 1 at once", n)
	}
	time.Sleep(250 * time.Millisecond)
	if n := runs.Load(); n != 2 {
		t.Fatalf("after the interval: %d runs, want 2", n)
	}

	// Once the interval has passed, the next call runs at once.
	time.Sleep(150 * time.Millisecond)
	th.Do()
	if n := runs.Load(); n != 3 {
		t.Fatalf("after a pause: %d runs, want 3", n)
	}
}

func TestThrottleNowRunsAtOnce(t *testing.T) {
	var runs atomic.Int32
	th := newThrottle(time.Hour, func() { runs.Add(1) })
	defer th.Stop()
	th.Do() // runs
	th.Do() // put off for an hour
	th.Now()
	th.Now()
	if n := runs.Load(); n != 3 {
		t.Fatalf("%d runs, want 3: Now never waits", n)
	}
}

func TestThrottleStopDropsWhatWasPutOff(t *testing.T) {
	var runs atomic.Int32
	th := newThrottle(50*time.Millisecond, func() { runs.Add(1) })
	th.Do()
	th.Do()
	th.Stop()
	th.Do()
	th.Now()
	time.Sleep(150 * time.Millisecond)
	if n := runs.Load(); n != 1 {
		t.Fatalf("%d runs, want 1: nothing runs after Stop", n)
	}
}

// Stop waits for a run under way, so a task's last state, sent after Stop,
// is never overtaken by a progress read before it.
func TestThrottleStopWaitsForARun(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	th := newThrottle(10*time.Millisecond, func() {
		once.Do(func() { close(entered) })
		<-release
	})
	go th.Do()
	<-entered
	stopped := make(chan struct{})
	go func() { th.Stop(); close(stopped) }()
	select {
	case <-stopped:
		t.Fatal("Stop returned while a run was under way")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("Stop did not return after the run")
	}
}

// A task's progress goes out throttled, its start at once, and nothing
// after the run stops.
func TestProgressBroadcastsAreThrottled(t *testing.T) {
	var mu sync.Mutex
	var sent []Task
	q := &Queue{OnChange: func(t Task) { mu.Lock(); sent = append(sent, t); mu.Unlock() }}
	task := &Task{ID: "t", Status: StatusPreparing}
	progress := newThrottle(100*time.Millisecond, func() { q.changed(task, false) })

	// 200 paragraphs, reported as fast as they come.
	for i := range 200 {
		q.mu.Lock()
		started := task.Status != StatusRunning
		task.Status, task.Percent = StatusRunning, i/2
		q.mu.Unlock()
		if started {
			progress.Now()
		} else {
			progress.Do()
		}
	}
	time.Sleep(250 * time.Millisecond)
	progress.Stop()
	q.mu.Lock()
	task.Status, task.Percent = StatusCompleted, 100
	q.mu.Unlock()
	q.changed(task, false)

	mu.Lock()
	defer mu.Unlock()
	if len(sent) < 3 || len(sent) > 4 {
		t.Fatalf("%d broadcasts for 200 reports, want the start, one put off and the end", len(sent))
	}
	if sent[0].Status != StatusRunning || sent[0].Percent != 0 {
		t.Errorf("first broadcast %+v, want the start at 0%%", sent[0])
	}
	if p := sent[len(sent)-2]; p.Percent != 99 {
		t.Errorf("last progress at %d%%, want the latest, 99%%", p.Percent)
	}
	if last := sent[len(sent)-1]; last.Status != StatusCompleted {
		t.Errorf("last broadcast %s, want completed", last.Status)
	}
}
