package store

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// #463: per-tier intelligence retention. The intelligence a
// tenant's reviews produced — PR summaries, the findings
// ledger, and the rolling repo learnings document — is kept
// for the plan's IntelligenceRetentionDays window, then
// pruned per tenant by the retention tick. Open findings
// are never pruned: an unresolved ledger row is live work,
// not history. Enterprise's 0 window is the per-contract
// sentinel (no ladder prune).

// IntelligencePruneResult counts what one pass removed.
type IntelligencePruneResult struct {
	Summaries int64
	Findings  int64 // resolved ledger rows only
	Learnings int64
}

// PruneIntelligence deletes intelligence rows older than each
// tenant's plan window, as of now. Deleted: pr_summaries by
// created_at; resolved pr_findings by COALESCE(resolved_at,
// last_seen_at); repo_learnings not updated within the
// window (the rolling document for a dormant repo expires
// with its memory). Tenants on a 0 window are skipped.
func (s *Store) PruneIntelligence(ctx context.Context, now time.Time) (IntelligencePruneResult, error) {
	if s == nil || s.db == nil {
		return IntelligencePruneResult{}, fmt.Errorf("store: nil")
	}
	var res IntelligencePruneResult
	tenants, err := s.ListTenants(ctx)
	if err != nil {
		return res, fmt.Errorf("store: prune intelligence list tenants: %w", err)
	}
	for _, t := range tenants {
		// PlanSpecFor falls back to the Free spec (the shortest
		// window) for a plan it does not know. Retention must
		// not prune on that guess: a hand-edited or otherwise
		// unexpected plan value keeps its data and says so in
		// the log, instead of losing rows to the most
		// aggressive window on the ladder.
		spec, known := planLadder[t.Plan]
		if !known {
			slog.Warn("store: prune intelligence skipped tenant with unknown plan",
				"tenant", t.ID, "plan", string(t.Plan))
			continue
		}
		days := spec.IntelligenceRetentionDays
		if days <= 0 {
			continue
		}
		cutoff := now.UTC().Add(-time.Duration(days) * 24 * time.Hour)
		cutoffStr := cutoff.Format(time.RFC3339Nano)
		n, err := s.db.ExecContext(ctx,
			`DELETE FROM pr_summaries WHERE tenant_id = $1 AND created_at < $2`,
			t.ID, cutoffStr)
		if err != nil {
			return res, fmt.Errorf("store: prune summaries %s: %w", t.ID, err)
		}
		if c, _ := n.RowsAffected(); c > 0 {
			res.Summaries += c
		}
		n, err = s.db.ExecContext(ctx, `
			DELETE FROM pr_findings
			WHERE tenant_id = $1 AND state <> 'open'
			  AND COALESCE(resolved_at, last_seen_at) < $2`,
			t.ID, cutoffStr)
		if err != nil {
			return res, fmt.Errorf("store: prune findings %s: %w", t.ID, err)
		}
		if c, _ := n.RowsAffected(); c > 0 {
			res.Findings += c
		}
		n, err = s.db.ExecContext(ctx,
			`DELETE FROM repo_learnings WHERE tenant_id = $1 AND updated_at < $2`,
			t.ID, cutoffStr)
		if err != nil {
			return res, fmt.Errorf("store: prune learnings %s: %w", t.ID, err)
		}
		if c, _ := n.RowsAffected(); c > 0 {
			res.Learnings += c
		}
	}
	return res, nil
}
