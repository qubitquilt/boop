package store

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// Retention knobs. The receiver's webhook handler treats 0 as
// "use the default"; the store package is the source of truth
// for the defaults so a future change does not have to touch
// every call site. The values match the issue spec: 365 days
// retention, 5 min cleanup tick, 7 day vacuum interval.
const (
	// DefaultRetention is how far back PruneRuns keeps a run
	// before deleting it. 365 days is a year; long enough that
	// a slow repo's "oldest review" still shows up, short
	// enough that the dashboard's "this year" view does not
	// grow unbounded. Tunable per-deployment via env
	// (DB_RETENTION).
	DefaultRetention = 365 * 24 * time.Hour

	// DefaultCleanupEvery is the cadence at which the
	// receiver's retention loop calls RunRetention. The loop
	// is best-effort: a transient error is logged and the
	// next tick retries.
	DefaultCleanupEvery = 5 * time.Minute

	// DefaultVacuumInterval is the minimum time between
	// PRAGMA incremental_vacuum calls. The cleanup tick
	// runs every 5 min but only fires the vacuum when this
	// interval has elapsed since the last one. The 7-day
	// default is conservative — incremental_vacuum is
	// non-blocking but does add I/O on the data path.
	DefaultVacuumInterval = 7 * 24 * time.Hour

	// DefaultStalePendingRunTTL is how long a `pending` run row
	// may sit untouched before the retention tick terminalizes
	// it as stale (#1717). The concurrency budget counts pending
	// rows as reservations, so a never-submitted pending row
	// otherwise consumes a tenant's budget until PruneRuns
	// deletes it after DefaultRetention (365d) — after the
	// v0.3.5 isolated-mode flip, 91 shared-mode leftovers sat
	// against a budget of 3 and every review for the tenant was
	// deferred (budget) at admission. 48h is orders of magnitude
	// beyond any legitimate pending wait (Job creation is
	// seconds; a lease-drain wait ends in a `parked` row, below)
	// and far below the prune window, so a reaped row stays in
	// the audit trail for ~363 days.
	//
	// Only `pending` is reaped. `queued` and `parked` rows hold
	// no budget slot and belong to other lifecycles that may
	// legitimately wait longer: a queued row is owned by the
	// DBOS workflow that will dequeue and submit it, and a
	// parked row waits for a Job, a human, or a child workflow
	// by design. Terminalizing either would strand the work
	// behind it: the terminal-regression guard would then drop
	// the owner's later transitions.
	DefaultStalePendingRunTTL = 48 * time.Hour
)

// RetentionResult is the outcome of a single RunRetention
// pass. Returned to the caller (and logged) so an operator can
// see the shape of a tick without grepping the log for the
// individual statements.
type RetentionResult struct {
	Pruned       int64 // rows deleted by PruneRuns
	StalePending int64 // stale `pending` runs terminalized by ReapStalePendingRuns (#1717)
	Repaired     int64 // missing prs rows created by RepairMissingPRs
	Tombstones   int64 // expired blob tombstones deleted
	// Intelligence is the #463 per-tier prune outcome: PR
	// summaries, resolved findings, and stale repo learnings
	// past each tenant's plan window.
	Intelligence IntelligencePruneResult
	// EventPayloads is the number of webhook event payloads whose
	// window closed (BOOP-536). The row and its facts stay; only
	// the body is cleared.
	EventPayloads int64
	// EventRows is the number of webhook event rows whose window
	// closed (BOOP-536). The row goes whole: the facts and the
	// indexes that served them.
	EventRows  int64
	Analyzed   bool  // true if ANALYZE runs ran this tick
	DurationMS int64 // wall-clock time for the whole tick
}

// PruneRuns deletes runs whose started_at is older than
// retention-before-now. Telemetry rows are removed via the
// ON DELETE CASCADE on telemetry.run_id (Postgres enforces
// FK cascades unconditionally — the old foreign_keys-pragma
// caveat is gone with SQLite).
//
// Returns the number of runs deleted. The caller (the
// retention loop) does not need to act on the count, but it is
// logged so a quiet PruneRuns is visible in the receiver log.
//
// A retention of 0 or negative deletes every run. The
// retention loop is responsible for clamping to a sane value
// (see StartRetentionLoop in the webhook package); PruneRuns
// itself honors the input verbatim so a unit test can pass 0
// and verify "delete everything."
func (s *Store) PruneRuns(ctx context.Context, retention time.Duration) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	cutoff := time.Now().UTC().Add(-retention).Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `DELETE FROM runs WHERE started_at < $1`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("store: prune runs: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// stalePendingRunError is the synthetic error stamped on runs
// ReapStalePendingRuns terminalizes (#1717), so a reaped row is
// distinguishable from a runner failure in the dashboard/API.
const stalePendingRunError = "stale pending run reaped: never submitted within the stale window; terminalized by retention (#1717)"

// ReapStalePendingRuns terminalizes every `pending` run row
// untouched for longer than ttl as failed with
// stalePendingRunError, and returns the number of rows updated.
//
// Pending is the budget reservation (see ReserveRunWithinBudget-
// WithReason): a row that never reached submission otherwise
// holds a tenant concurrency slot until PruneRuns deletes it
// after DefaultRetention. Only pending is reaped — queued rows
// are owned by the DBOS workflow queue and parked rows wait by
// design (see DefaultStalePendingRunTTL); running rows are
// owned by a live Job, and dead-Job classification belongs to
// the running-only passes (MarkOrphanedRuns, the reconciler).
// A cancel-requested row is likewise excluded: the reconciler's
// cancel transition owns it (BOOP-143, the same guard
// MarkOrphanedRuns carries).
//
// Age is measured from updated_at, refreshed on every
// transition, so the TTL bounds time in the current state. It
// must not be created_at: upsertRunTx writes created_at only on
// INSERT, so a days-old row re-activated just now (a redelivery
// re-pending a parked row, a queued row dequeued to pending)
// would look stale in the window before its Job is created and
// be terminalized under a Job that is about to exist.
//
// A ttl of 0 or negative uses DefaultStalePendingRunTTL.
func (s *Store) ReapStalePendingRuns(ctx context.Context, ttl time.Duration) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	if ttl <= 0 {
		ttl = DefaultStalePendingRunTTL
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	cutoff := time.Now().UTC().Add(-ttl).Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET
			status     = $1,
			ended_at   = $2,
			error      = $3,
			updated_at = $2
		WHERE status = $4
		  AND updated_at < $5
		  AND cancel_requested_at IS NULL
	`,
		string(StatusFailed),
		now,
		stalePendingRunError,
		string(StatusPending),
		cutoff,
	)
	if err != nil {
		return 0, fmt.Errorf("store: reap stale pending runs: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: reap stale pending runs rows: %w", err)
	}
	return n, nil
}

// RunRetention is the periodic tick called by the receiver's
// retention loop (BOOP-47). Steps:
//
//  1. PruneRuns: delete runs older than `retention`. The
//     ON DELETE CASCADE takes care of the child rows.
//  2. ReapStalePendingRuns (#1717): terminalize `pending` runs
//     untouched longer than DefaultStalePendingRunTTL so a
//     never-submitted row stops consuming tenant budget.
//     Best-effort, like the later steps.
//  3. RepairMissingPRs: create any prs row a run references
//     but the table lacks (BOOP-120). The runs FK added by
//     BOOP-121 is MATCH SIMPLE and `runs.tenant_id` is NULL
//     for the legacy single-tenant tail, so VALIDATE would
//     pass on exactly the rows it cannot check — this pass is
//     what actually covers them, and it must run regardless
//     of whether that FK has landed yet.
//  3. ANALYZE runs: refresh the planner's statistics after
//     the prune so the dashboard's range scans pick the
//     right plans. Postgres' autovacuum reaps the dead
//     tuples on its own schedule — the manual WAL
//     checkpoint + incremental_vacuum bookkeeping the
//     SQLite loop carried has no equivalent here.
//
// The function is safe to call from a single goroutine. The
// returned error is the first failure encountered; the caller
// should log it and let the next tick retry.
func (s *Store) RunRetention(ctx context.Context, retention, _ time.Duration) (RetentionResult, error) {
	if s == nil || s.db == nil {
		return RetentionResult{}, fmt.Errorf("store: nil")
	}
	if retention <= 0 {
		retention = DefaultRetention
	}
	start := time.Now()
	var res RetentionResult

	// 1. Prune. A 0 retention means "delete everything" and is
	// a fine test value, but we want to avoid an accidental
	// deployment that wipes the DB. Clamp to a 1-hour floor.
	if retention < time.Hour {
		retention = time.Hour
	}
	pruned, err := s.PruneRuns(ctx, retention)
	if err != nil {
		return res, err
	}
	res.Pruned = pruned

	// 2. Reap stale `pending` runs (#1717). A failure here
	// does not fail the tick — the next tick retries, and the
	// cost of a row outliving its window is the budget it
	// keeps consuming, never correctness of the prune above.
	if reaped, err := s.ReapStalePendingRuns(ctx, DefaultStalePendingRunTTL); err != nil {
		slog.Warn("store: reap stale pending runs failed", "err", err)
	} else {
		res.StalePending = reaped
	}

	// 3. Repair the legacy tail: every run's PR deserves a prs
	// row. Best-effort — a failure here is logged by the caller
	// and retried next tick.
	repaired, err := s.RepairMissingPRs(ctx)
	if err != nil {
		return res, fmt.Errorf("store: repair missing prs: %w", err)
	}
	res.Repaired = repaired

	// 4. Post-prune statistics. ANALYZE is cheap relative to
	// the prune and keeps the planner honest on the freshly
	// narrowed index ranges.
	if _, err := s.db.ExecContext(ctx, `ANALYZE runs`); err != nil {
		return res, fmt.Errorf("store: analyze runs: %w", err)
	}
	res.Analyzed = true

	// 5. Tombstones follow the run history. #1007 keeps a tombstone
	// for the audit window; once the run it described is gone, the
	// row has no reader left. A failure here does not fail the tick —
	// the prune already succeeded and the next tick retries.
	if prunedTombstones, err := s.PruneBlobTombstones(ctx, retention); err != nil {
		slog.Warn("store: prune blob tombstones failed", "err", err)
	} else {
		res.Tombstones = prunedTombstones
	}

	// 6. The event log's payloads expire on their own window
	// (BOOP-536). The facts around them live with the row, and
	// the row has its own window: a row per delivery is unbounded
	// growth, and the dedupe and the graph both have horizons
	// shorter than a tenant's lifetime. A failure here does not fail
	// the tick — the next tick retries it, and the cost of a row
	// outliving its window is space, not correctness.
	if prunedPayloads, err := s.PruneWebhookEventPayloads(ctx, time.Now().UTC()); err != nil {
		slog.Warn("store: prune webhook event payloads failed", "err", err)
	} else {
		res.EventPayloads = int64(prunedPayloads)
	}

	// 7. The event log's rows expire on the longer window. The
	// delete is bounded, so a backlog drains over a few sweeps
	// instead of one long statement.
	if prunedRows, err := s.PruneWebhookEventRows(ctx,
		time.Now().UTC().Add(-DefaultWebhookEventRowWindow),
		DefaultWebhookEventRowPruneBatch,
	); err != nil {
		slog.Warn("store: prune webhook event rows failed", "err", err)
	} else {
		res.EventRows = int64(prunedRows)
	}

	// 8. #463: per-tier intelligence retention. Each tenant's
	// summaries, resolved findings, and stale learnings expire
	// on its plan window; open findings never do. Best-effort
	// like the other steps — a failure retries next tick.
	if intel, err := s.PruneIntelligence(ctx, time.Now().UTC()); err != nil {
		slog.Warn("store: prune intelligence failed", "err", err)
	} else {
		res.Intelligence = intel
	}

	res.DurationMS = time.Since(start).Milliseconds()
	slog.Info("store: retention tick",
		"pruned", res.Pruned,
		"stale_pending", res.StalePending,
		"repaired_prs", res.Repaired,
		"tombstones", res.Tombstones,
		"event_payloads", res.EventPayloads,
		"event_rows", res.EventRows,
		"intel_summaries", res.Intelligence.Summaries,
		"intel_findings", res.Intelligence.Findings,
		"intel_learnings", res.Intelligence.Learnings,
		"analyzed", res.Analyzed,
		"duration_ms", res.DurationMS,
	)
	return res, nil
}

// RepairMissingPRs creates a minimal `prs` row (state 'open',
// no GitHub facts) for every (tenant_id, owner, repo,
// pr_number) present in `runs` but absent from `prs`. This is
// the legacy-tail coverage the unvalidated runs→prs FK cannot
// provide: MATCH SIMPLE exempts rows with a NULL key column,
// and `runs.tenant_id` is NULL for legacy single-tenant
// installs, so validation would pass on exactly the rows it
// cannot check.
//
// Runs whose tenant_id is NULL (pre-BOOP-21 shape) or whose
// tenant row no longer exists are skipped — a prs row cannot
// exist without its tenant (the tenants FK cascades), so there
// is nothing to repair them onto. Returns the rows created; a
// consistent database reports 0.
func (s *Store) RepairMissingPRs(ctx context.Context) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO prs (tenant_id, owner, repo, pr_number, state, last_seen_at)
		SELECT r.tenant_id, r.owner, r.repo, r.pr_number, 'open', now()
		FROM (
			SELECT DISTINCT tenant_id, owner, repo, pr_number
			FROM runs
			WHERE tenant_id IS NOT NULL AND tenant_id <> ''
		) r
		JOIN tenants t ON t.id = r.tenant_id
		WHERE NOT EXISTS (
			SELECT 1 FROM prs p
			WHERE p.tenant_id = r.tenant_id AND p.owner = r.owner
			  AND p.repo = r.repo AND p.pr_number = r.pr_number
		)
	`)
	if err != nil {
		return 0, fmt.Errorf("store: repair missing prs: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: repair missing prs rows: %w", err)
	}
	return n, nil
}
