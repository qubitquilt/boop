package webhook

// Background loops (RF-007 split; file renamed off the
// old dashboard* name by BOOP-45).
//
// loops.go owns the three best-effort goroutines main
// starts after the handler is up: the installations
// poller (GitHub App installation cache), the retention
// loop (prune runs + WAL checkpoint + incremental
// vacuum), and the backup loop (daily VACUUM-INTO
// snapshot). Each returns a cancel func that is safe to
// call multiple times; defaults live in the store
// package and are forwarded unchanged.

import (
	"context"
	"fmt"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// startInstallationsPoller kicks off a background goroutine that
// refreshes the installations table from GitHub on a fixed
// interval. The poller is best-effort: a transient GitHub API
// error is logged and the previous cached data is left in
// place. The handler returns a pointer to a stop function so
// main can shut the poller down on signal.
//
// interval is clamped to a minimum of 1 minute to avoid an
// unbounded-tight loop on a misconfigured 0 or negative value.
func (h *Handler) StartInstallationsPoller(ctx context.Context, interval time.Duration) func() {
	if h.store == nil || h.ghClient == nil {
		return func() {}
	}
	if interval <= 0 {
		interval = 5 * time.Minute
	}
	if interval < time.Minute {
		interval = time.Minute
	}
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		// First tick after a small delay so the receiver has
		// time to bind its port before we start hammering
		// GitHub.
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			if err := h.refreshInstallations(pollerCtx); err != nil {
				h.logger.Warn("installations poll", "err", err)
			}
			t.Reset(interval)
		}
	}()
	return cancel
}

func (h *Handler) refreshInstallations(ctx context.Context) error {
	fresh, err := h.ghClient.ListInstallations(ctx)
	if err != nil {
		return fmt.Errorf("fetch: %w", err)
	}
	installs := make([]store.Installation, len(fresh))
	for i, ins := range fresh {
		installs[i] = store.Installation{
			ID:                  ins.ID,
			AccountLogin:        ins.AccountLogin,
			AccountType:         ins.AccountType,
			RepositorySelection: ins.RepositorySelection,
			InstalledAt:         ins.InstalledAt,
		}
	}
	if err := h.store.UpsertInstallations(ctx, installs); err != nil {
		return fmt.Errorf("upsert: %w", err)
	}
	h.logger.Info("installations refreshed", "count", len(installs))
	return nil
}

// StartRetentionLoop kicks off the periodic cleanup pass that
// prunes old runs, runs a WAL checkpoint, and (weekly) runs
// incremental_vacuum. The loop is best-effort: each tick
// runs independently and a transient error is logged and
// swallowed. The returned cancel func stops the goroutine
// (safe to call multiple times).
//
// retention is the time window before "now" used as the
// PruneRuns cutoff (0 = store.DefaultRetention, 365 days).
// cleanupEvery is the tick period (0 = store.DefaultCleanupEvery,
// 5 min). vacuumInterval is the minimum time between
// incremental_vacuum calls (0 = store.DefaultVacuumInterval, 7
// days). The receiver logs the resolved values on startup so
// an operator can see the effective schedule.
func (h *Handler) StartRetentionLoop(ctx context.Context, retention, cleanupEvery, vacuumInterval time.Duration) func() {
	if h.store == nil {
		return func() {}
	}
	if retention <= 0 {
		retention = store.DefaultRetention
	}
	if cleanupEvery <= 0 {
		cleanupEvery = store.DefaultCleanupEvery
	}
	if vacuumInterval <= 0 {
		vacuumInterval = store.DefaultVacuumInterval
	}
	// Floor the cleanup tick at 30s to keep a misconfigured
	// zero/negative value from busy-looping the receiver.
	if cleanupEvery < 30*time.Second {
		cleanupEvery = 30 * time.Second
	}
	h.logger.Info("retention loop starting",
		"retention", retention,
		"cleanup_every", cleanupEvery,
		"vacuum_interval", vacuumInterval,
	)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		// First tick after a small delay so the receiver has
		// time to bind its port and serve the readiness
		// probe before we start hammering SQLite.
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, 2*time.Minute)
			if _, err := h.store.RunRetention(tickCtx, retention, vacuumInterval); err != nil {
				h.logger.Warn("retention tick failed", "err", err)
			}
			// #1007: the same tick is the blob sweep. RunRetention
			// pruned the rows that can be pruned; this deletes the
			// objects whose Compliance window has passed and turns
			// their ledger rows into tombstones.
			deleted, failed := h.sweepExpiredBlobs(tickCtx, time.Now().UTC())
			if deleted > 0 || failed > 0 {
				h.logger.Info("blob retention sweep", "deleted", deleted, "failed", failed)
			}
			tickCancel()
			t.Reset(cleanupEvery)
		}
	}()
	return cancel
}

// StartBackupLoop kicks off the periodic snapshot pass. Each
// tick writes a daily VACUUM-INTO snapshot to dir and prunes
// older entries. The receiver is one replica and the data
// PVC is RWO, so the backup has to happen in-process — a
// separate CronJob would not be able to mount the same PVC
// while the receiver holds it. The trade-off is that the
// backup is only as fresh as the receiver is alive; for
// point-in-time restore on a dead receiver, restore from the
// most recent snapshot and accept the gap.
//
// dir is the destination directory (typically /backups,
// backed by the boop-receiver-backups PVC). Empty dir
// disables the loop. every is the period (0 = 24h). keep is
// the number of daily snapshots to retain (0 = 30). All
// defaults live in the store package; this method just
// forwards them.
//
// The returned cancel func is safe to call multiple times.
// First tick is delayed by 15s so the receiver has time to
// serve the readiness probe and bind /backups before the
// first VACUUM-INTO call.
func (h *Handler) StartBackupLoop(ctx context.Context, dir string, every time.Duration, keep int) func() {
	if h.store == nil || dir == "" {
		return func() {}
	}
	if every <= 0 {
		every = store.DefaultBackupEvery
	}
	if keep <= 0 {
		keep = store.DefaultBackupKeep
	}
	h.logger.Info("backup loop starting", "dir", dir, "every", every, "keep", keep)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, 10*time.Minute)
			if err := h.store.RunBackup(tickCtx, dir, keep); err != nil {
				h.logger.Warn("backup tick failed", "err", err)
			}
			tickCancel()
			t.Reset(every)
		}
	}()
	return cancel
}
