package webhook

// Tests for the background loops (loops.go). The poller
// test moved here from the old dashboard_test.go as part
// of the BOOP-288 rename so the test file matches the
// file that owns the code.

import (
	"context"
	"testing"
	"time"
)

// TestStartInstallationsPoller_RunsImmediately ensures the
// background poller kicks off a refresh when invoked. We don't
// stub the ghClient here; the test just confirms the goroutine
// starts and is cancellable.
func TestStartInstallationsPoller_Cancelable(t *testing.T) {
	h := newTestHandlerWithStore(t)
	stop := h.StartInstallationsPoller(context.Background(), time.Hour)
	if stop == nil {
		t.Fatal("nil stop fn")
	}
	stop()
}

// TestStartBackupLoop_NilStoreIsNoop: a receiver started
// without a data layer must not panic when main starts the
// backup loop; the loop is a no-op until a store exists.
func TestStartBackupLoop_NilStoreIsNoop(t *testing.T) {
	h := newTestHandlerWithStore(t)
	h.store = nil
	stop := h.StartBackupLoop(context.Background(), t.TempDir(), time.Hour, 7)
	if stop == nil {
		t.Fatal("nil stop fn")
	}
	stop()
}

// TestStartRetentionLoop_Cancelable mirrors the poller
// test: the retention loop starts, is cancellable, and a
// nil store degrades to a no-op instead of a panic.
func TestStartRetentionLoop_Cancelable(t *testing.T) {
	h := newTestHandlerWithStore(t)
	stop := h.StartRetentionLoop(context.Background(), 0, 0, 0)
	if stop == nil {
		t.Fatal("nil stop fn")
	}
	stop()
	h.store = nil
	stop = h.StartRetentionLoop(context.Background(), 0, 0, 0)
	if stop == nil {
		t.Fatal("nil stop fn (nil store)")
	}
	stop()
}
