package store

// #463 tests: per-tier intelligence retention prunes
// summaries, resolved findings, and stale learnings past
// each tenant's plan window — never open findings, never
// an Enterprise (per-contract) tenant.

import (
	"context"
	"testing"
	"time"
)

func seedIntelligenceTenant(t *testing.T, s *Store, ctx context.Context, id string, plan TenantPlan) {
	t.Helper()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: plan, StorageQuotaGB: 1}); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO prs (tenant_id, owner, repo, pr_number, state, last_seen_at)
		VALUES ($1, 'o', 'r', 1, 'open', now())
		ON CONFLICT DO NOTHING`, id); err != nil {
		t.Fatalf("seed pr %s: %v", id, err)
	}
}

func TestPruneIntelligence_PerTierWindows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	daysAgo := func(d int) string {
		return now.Add(-time.Duration(d) * 24 * time.Hour).Format(time.RFC3339Nano)
	}

	seedIntelligenceTenant(t, s, ctx, "teamco", PlanTeam)     // 90d window
	seedIntelligenceTenant(t, s, ctx, "ossorg", PlanFree)     // 30d window
	seedIntelligenceTenant(t, s, ctx, "entco", PlanEnterprise) // per-contract

	seed := func(q string, args ...any) {
		t.Helper()
		if _, err := s.db.ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("seed %q: %v", q, err)
		}
	}
	// Summaries: teamco's is 100d old (past 90), ossorg's 40d
	// (past 30), entco's 400d (per-contract, kept), and a
	// fresh teamco summary that must survive.
	seed(`INSERT INTO pr_summaries (run_id, tenant_id, owner, repo, pr_number, created_at)
		VALUES ('old-team', 'teamco', 'o', 'r', 1, $1),
		       ('fresh-team', 'teamco', 'o', 'r', 1, $2),
		       ('old-oss', 'ossorg', 'o', 'r', 1, $3),
		       ('old-ent', 'entco', 'o', 'r', 1, $4)`,
		daysAgo(100), daysAgo(10), daysAgo(40), daysAgo(400))
	// Ledger: a resolved teamco finding past window (pruned),
	// an open teamco finding past window (kept — live work).
	seed(`INSERT INTO pr_findings (tenant_id, owner, repo, pr_number, fingerprint, state, resolved_at, last_seen_at)
		VALUES ('teamco', 'o', 'r', 1, 'fp-resolved', 'resolved', $1, $1),
		       ('teamco', 'o', 'r', 1, 'fp-open', 'open', NULL, $1)`,
		daysAgo(100))
	// Learnings: teamco's doc untouched for 100d (pruned).
	seed(`INSERT INTO repo_learnings (tenant_id, owner, repo, body, updated_at)
		VALUES ('teamco', 'o', 'r', 'memory', $1)`, daysAgo(100))

	res, err := s.PruneIntelligence(ctx, now)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.Summaries != 2 {
		t.Errorf("summaries pruned = %d, want 2 (teamco old + ossorg)", res.Summaries)
	}
	if res.Findings != 1 {
		t.Errorf("findings pruned = %d, want 1 (resolved only)", res.Findings)
	}
	if res.Learnings != 1 {
		t.Errorf("learnings pruned = %d, want 1", res.Learnings)
	}

	count := func(q string, args ...any) int {
		var n int
		if err := s.db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
			t.Fatalf("count %q: %v", q, err)
		}
		return n
	}
	if n := count(`SELECT COUNT(*) FROM pr_summaries WHERE run_id = 'fresh-team'`); n != 1 {
		t.Errorf("fresh summary pruned, want kept")
	}
	if n := count(`SELECT COUNT(*) FROM pr_summaries WHERE run_id = 'old-ent'`); n != 1 {
		t.Errorf("enterprise (per-contract) summary pruned, want kept")
	}
	if n := count(`SELECT COUNT(*) FROM pr_findings WHERE fingerprint = 'fp-open'`); n != 1 {
		t.Errorf("open finding pruned, want kept")
	}
}

// A plan value that is not on the ladder must not inherit
// the Free spec's 30-day window by fallback: retention
// fails toward keeping data (and logs the skip), so a
// hand-edited plan value cannot prune a tenant's
// intelligence on the most aggressive window.
func TestPruneIntelligence_UnknownPlanFailsTowardKeepingData(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	old := now.Add(-400 * 24 * time.Hour).Format(time.RFC3339Nano)

	seedIntelligenceTenant(t, s, ctx, "mysteryco", TenantPlan("bogus-plan"))
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO pr_summaries (run_id, tenant_id, owner, repo, pr_number, created_at)
		VALUES ('old-mystery', 'mysteryco', 'o', 'r', 1, $1)`, old); err != nil {
		t.Fatalf("seed summary: %v", err)
	}

	res, err := s.PruneIntelligence(ctx, now)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.Summaries != 0 {
		t.Errorf("summaries pruned = %d, want 0 for an unknown plan", res.Summaries)
	}
	var n int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM pr_summaries WHERE run_id = 'old-mystery'`).Scan(&n); err != nil {
		t.Fatalf("count summary: %v", err)
	}
	if n != 1 {
		t.Errorf("unknown-plan summary pruned, want kept")
	}
}
