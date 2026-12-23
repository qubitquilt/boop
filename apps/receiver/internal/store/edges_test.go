package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func seedEdgeTenant(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID:          id,
		DisplayName: id,
		Plan:        PlanSolo,
	}); err != nil {
		t.Fatalf("seedEdgeTenant(%s): %v", id, err)
	}
}

func TestEdgesInsertIdempotentAndList(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedEdgeTenant(t, s, "acme")

	prRef := FormatPRRef("acme", "boop", 42)
	commitRef := FormatCommitRef("acme", "boop", "abc1234")
	if prRef != "acme/boop#42" {
		t.Fatalf("FormatPRRef = %q, want acme/boop#42", prRef)
	}
	if commitRef != "acme/boop@abc1234" {
		t.Fatalf("FormatCommitRef = %q, want acme/boop@abc1234", commitRef)
	}

	params := InsertEdgeParams{
		TenantID: "acme",
		FromType: EdgeNodeTicket,
		FromRef:  "ticket-1",
		ToType:   EdgeNodePR,
		ToRef:    prRef,
		Kind:     EdgeKindTicketHasPR,
	}
	if err := s.InsertEdge(ctx, params); err != nil {
		t.Fatalf("first InsertEdge: %v", err)
	}
	// Re-inserting an identical edge must be a no-op with no error and no duplicate row.
	if err := s.InsertEdge(ctx, params); err != nil {
		t.Fatalf("second InsertEdge: %v", err)
	}

	fromEdges, err := s.ListEdgesFrom(ctx, "acme", EdgeNodeTicket, "ticket-1", EdgeKindTicketHasPR)
	if err != nil {
		t.Fatalf("ListEdgesFrom: %v", err)
	}
	if len(fromEdges) != 1 {
		t.Fatalf("ListEdgesFrom len = %d, want 1", len(fromEdges))
	}
	if fromEdges[0].ToRef != prRef || fromEdges[0].Kind != EdgeKindTicketHasPR {
		t.Errorf("edge = %+v, want ToRef=%s Kind=%s", fromEdges[0], prRef, EdgeKindTicketHasPR)
	}

	toEdges, err := s.ListEdgesTo(ctx, "acme", EdgeNodePR, prRef, "")
	if err != nil {
		t.Fatalf("ListEdgesTo: %v", err)
	}
	if len(toEdges) != 1 || toEdges[0].FromRef != "ticket-1" {
		t.Fatalf("ListEdgesTo = %+v, want 1 edge from ticket-1", toEdges)
	}
}

func TestEdgesValidationAndCheckConstraints(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedEdgeTenant(t, s, "acme")

	cases := []struct {
		name string
		in   InsertEdgeParams
	}{
		{
			name: "empty tenant",
			in: InsertEdgeParams{
				FromType: EdgeNodeTicket, FromRef: "t1",
				ToType: EdgeNodePR, ToRef: "acme/boop#1", Kind: EdgeKindTicketHasPR,
			},
		},
		{
			name: "invalid from_type",
			in: InsertEdgeParams{
				TenantID: "acme", FromType: "issue", FromRef: "t1",
				ToType: EdgeNodePR, ToRef: "acme/boop#1", Kind: EdgeKindTicketHasPR,
			},
		},
		{
			name: "empty from_ref",
			in: InsertEdgeParams{
				TenantID: "acme", FromType: EdgeNodeTicket, FromRef: "  ",
				ToType: EdgeNodePR, ToRef: "acme/boop#1", Kind: EdgeKindTicketHasPR,
			},
		},
		{
			name: "invalid to_type",
			in: InsertEdgeParams{
				TenantID: "acme", FromType: EdgeNodeTicket, FromRef: "t1",
				ToType: "branch", ToRef: "main", Kind: EdgeKindTicketHasPR,
			},
		},
		{
			name: "empty to_ref",
			in: InsertEdgeParams{
				TenantID: "acme", FromType: EdgeNodeTicket, FromRef: "t1",
				ToType: EdgeNodePR, ToRef: "", Kind: EdgeKindTicketHasPR,
			},
		},
		{
			name: "invalid kind",
			in: InsertEdgeParams{
				TenantID: "acme", FromType: EdgeNodeTicket, FromRef: "t1",
				ToType: EdgeNodePR, ToRef: "acme/boop#1", Kind: "linked_to",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := s.InsertEdge(ctx, tc.in); !errors.Is(err, ErrInvalidEdge) {
				t.Errorf("InsertEdge(%s) = %v, want ErrInvalidEdge", tc.name, err)
			}
		})
	}

	if err := s.LinkTicketToPR(ctx, "acme", "t1", "acme", "boop", 0); !errors.Is(err, ErrInvalidEdge) {
		t.Errorf("LinkTicketToPR(pr=0) = %v, want ErrInvalidEdge", err)
	}

	// Verify Postgres CHECK constraints independently reject invalid raw SQL inserts.
	rawBad := []struct {
		name   string
		sql    string
		params []any
	}{
		{
			name:   "bad from_type",
			sql:    `INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			params: []any{"e-bad-1", "acme", "bogus", "t1", "pr", "acme/boop#1", "ticket_has_pr"},
		},
		{
			name:   "bad to_type",
			sql:    `INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			params: []any{"e-bad-2", "acme", "ticket", "t1", "bogus", "acme/boop#1", "ticket_has_pr"},
		},
		{
			name:   "bad kind",
			sql:    `INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			params: []any{"e-bad-3", "acme", "ticket", "t1", "pr", "acme/boop#1", "bogus_kind"},
		},
		{
			name:   "empty from_ref",
			sql:    `INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			params: []any{"e-bad-4", "acme", "ticket", "", "pr", "acme/boop#1", "ticket_has_pr"},
		},
		{
			name:   "empty to_ref",
			sql:    `INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			params: []any{"e-bad-5", "acme", "ticket", "t1", "pr", "", "ticket_has_pr"},
		},
	}
	for _, tc := range rawBad {
		t.Run("pg_check_"+tc.name, func(t *testing.T) {
			if _, err := s.db.ExecContext(ctx, tc.sql, tc.params...); err == nil {
				t.Errorf("raw SQL %s unexpectedly succeeded, want CHECK violation", tc.name)
			}
		})
	}
}

func TestEdgesAutoRecordedOnPRRunPersistence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedEdgeTenant(t, s, "acme")

	now := time.Now().UTC().Truncate(time.Microsecond)
	run := Run{
		ID:        "boop-review-acme-boop-0123456789",
		TenantID:  "acme",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  77,
		CommitSHA: "deadbeef1111",
		Status:    StatusRunning,
		StartedAt: now,
	}
	if _, err := s.UpsertRun(ctx, run); err != nil {
		t.Fatalf("UpsertRun first: %v", err)
	}
	// Redeliver / update status: edges must remain deduplicated.
	run.Status = StatusSucceeded
	if _, err := s.UpsertRun(ctx, run); err != nil {
		t.Fatalf("UpsertRun second: %v", err)
	}

	prRef := FormatPRRef("acme", "boop", 77)
	commitRef := FormatCommitRef("acme", "boop", "deadbeef1111")

	reviews, err := s.ListEdgesFrom(ctx, "acme", EdgeNodePR, prRef, EdgeKindPRHasReview)
	if err != nil {
		t.Fatalf("ListEdgesFrom pr_has_review: %v", err)
	}
	if len(reviews) != 1 || reviews[0].ToRef != run.ID {
		t.Fatalf("pr_has_review = %+v, want 1 edge to %s", reviews, run.ID)
	}

	commits, err := s.ListEdgesFrom(ctx, "acme", EdgeNodePR, prRef, EdgeKindPRHasCommit)
	if err != nil {
		t.Fatalf("ListEdgesFrom pr_has_commit: %v", err)
	}
	if len(commits) != 1 || commits[0].ToRef != commitRef {
		t.Fatalf("pr_has_commit = %+v, want 1 edge to %s", commits, commitRef)
	}

	evals, err := s.ListEdgesFrom(ctx, "acme", EdgeNodeRun, run.ID, EdgeKindRunEvaluatesCommit)
	if err != nil {
		t.Fatalf("ListEdgesFrom run_evaluates_commit: %v", err)
	}
	if len(evals) != 1 || evals[0].ToRef != commitRef {
		t.Fatalf("run_evaluates_commit = %+v, want 1 edge to %s", evals, commitRef)
	}

	// Legacy run with no tenant must not error and must not insert edges.
	legacy := Run{
		ID:        "boop-review-legacy-run",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  78,
		CommitSHA: "cafebabe2222",
		Status:    StatusRunning,
		StartedAt: now,
	}
	if _, err := s.UpsertRun(ctx, legacy); err != nil {
		t.Fatalf("UpsertRun legacy: %v", err)
	}

	// CreateRerun also records edges for the rerun inside the same transaction.
	rerun := Run{
		ID:          "boop-review-acme-boop-rerun1",
		TenantID:    "acme",
		Owner:       "acme",
		Repo:        "boop",
		PRNumber:    77,
		CommitSHA:   "deadbeef1111",
		Status:      StatusRunning,
		ParentRunID: run.ID,
		StartedAt:   now.Add(time.Second),
	}
	if _, err := s.CreateRerun(ctx, rerun, run.ID); err != nil {
		t.Fatalf("CreateRerun: %v", err)
	}
	reviewsAfterRerun, err := s.ListEdgesFrom(ctx, "acme", EdgeNodePR, prRef, EdgeKindPRHasReview)
	if err != nil {
		t.Fatalf("ListEdgesFrom pr_has_review after rerun: %v", err)
	}
	if len(reviewsAfterRerun) != 2 {
		t.Fatalf("pr_has_review after rerun len = %d, want 2", len(reviewsAfterRerun))
	}

	// RollbackQueuedRun removes edges for a rolled-back queued run.
	queued := Run{
		ID:         "boop-review-acme-boop-queued1",
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "boop",
		PRNumber:   79,
		CommitSHA:  "feedface3333",
		Status:     StatusQueued,
		WorkflowID: "wf-rollback-test",
	}
	if _, inserted, err := s.InsertQueuedRun(ctx, queued); err != nil || !inserted {
		t.Fatalf("InsertQueuedRun: inserted=%v err=%v", inserted, err)
	}
	if err := s.RollbackQueuedRun(ctx, queued.ID, queued.WorkflowID, ""); err != nil {
		t.Fatalf("RollbackQueuedRun: %v", err)
	}
	rolledBackEdges, err := s.ListEdgesTo(ctx, "acme", EdgeNodeRun, queued.ID, EdgeKindPRHasReview)
	if err != nil {
		t.Fatalf("ListEdgesTo after rollback: %v", err)
	}
	if len(rolledBackEdges) != 0 {
		t.Errorf("edges to rolled-back run = %d, want 0", len(rolledBackEdges))
	}
}

func TestGetTicketLineageAndTenantIsolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedEdgeTenant(t, s, "acme")
	seedEdgeTenant(t, s, "beta")

	now := time.Now().UTC().Truncate(time.Microsecond)

	// Create ticket for acme.
	tk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#100",
		State:      TicketStateInReview,
		Title:      "Add link graph",
		Body:       "Track ticket -> PR -> commit -> run -> verdict",
	})
	if err != nil {
		t.Fatalf("UpsertTicket acme: %v", err)
	}

	// Link two PRs to the ticket:
	// - PR #101 has two commits and two review runs (run1 with 2 verdict attempts, run2 with no verdict yet).
	// - PR #102 has no commits and no review runs yet.
	if err := s.LinkTicketToPR(ctx, "acme", tk.ID, "acme", "boop", 101); err != nil {
		t.Fatalf("LinkTicketToPR #101: %v", err)
	}
	if err := s.LinkTicketToPR(ctx, "acme", tk.ID, "acme", "boop", 102); err != nil {
		t.Fatalf("LinkTicketToPR #102: %v", err)
	}

	run1 := Run{
		ID:        "boop-review-acme-boop-run1",
		TenantID:  "acme",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  101,
		CommitSHA: "1111aaaa",
		Status:    StatusSucceeded,
		StartedAt: now,
		CreatedAt: now,
	}
	if _, err := s.UpsertRun(ctx, run1); err != nil {
		t.Fatalf("UpsertRun run1: %v", err)
	}
	// Record attempt 1 (not_met) and attempt 2 (met) for run1 — lineage must return latest (attempt 2).
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID:   run1.ID,
		Attempt: 1,
		Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{
			Met: false, Score: 0.4, Threshold: 0.8, Source: VerdictSourceJev, Reason: "missing edge",
		},
		CodeCorrectness: DimensionVerdict{
			Met: true, Score: 0.9, Threshold: 0.8, Source: VerdictSourceDeterministic,
		},
	}); err != nil {
		t.Fatalf("UpsertRunVerdict attempt 1: %v", err)
	}
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID:   run1.ID,
		Attempt: 2,
		Outcome: VerdictOutcomeMet,
		TicketCompletion: DimensionVerdict{
			Met: true, Score: 0.92, Threshold: 0.8, Source: VerdictSourceJev, Reason: "complete",
		},
		CodeCorrectness: DimensionVerdict{
			Met: true, Score: 0.95, Threshold: 0.85, Source: VerdictSourceDeterministic,
		},
	}); err != nil {
		t.Fatalf("UpsertRunVerdict attempt 2: %v", err)
	}

	run2 := Run{
		ID:        "boop-review-acme-boop-run2",
		TenantID:  "acme",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  101,
		CommitSHA: "2222bbbb",
		Status:    StatusRunning,
		StartedAt: now.Add(time.Minute),
		CreatedAt: now.Add(time.Minute),
	}
	if _, err := s.UpsertRun(ctx, run2); err != nil {
		t.Fatalf("UpsertRun run2: %v", err)
	}

	// Seed a second tenant (beta) referencing the SAME ticket ID and PR ref
	// to verify strict cross-tenant isolation.
	if err := s.LinkTicketToPR(ctx, "beta", tk.ID, "acme", "boop", 101); err != nil {
		t.Fatalf("LinkTicketToPR beta: %v", err)
	}
	betaRun := Run{
		ID:        "boop-review-beta-boop-run1",
		TenantID:  "beta",
		Owner:     "acme",
		Repo:      "boop",
		PRNumber:  101,
		CommitSHA: "9999zzzz",
		Status:    StatusFailed,
		StartedAt: now,
		CreatedAt: now,
	}
	if _, err := s.UpsertRun(ctx, betaRun); err != nil {
		t.Fatalf("UpsertRun betaRun: %v", err)
	}
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID:   betaRun.ID,
		Attempt: 1,
		Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{
			Met: false, Score: 0.1, Threshold: 0.8, Source: VerdictSourceDeterministic,
		},
		CodeCorrectness: DimensionVerdict{
			Met: false, Score: 0.2, Threshold: 0.8, Source: VerdictSourceDeterministic,
		},
	}); err != nil {
		t.Fatalf("UpsertRunVerdict betaRun: %v", err)
	}

	lineage, err := s.GetTicketLineage(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("GetTicketLineage(acme): %v", err)
	}
	if lineage.TenantID != "acme" || lineage.TicketID != tk.ID {
		t.Fatalf("lineage header = (%q, %q), want (acme, %s)", lineage.TenantID, lineage.TicketID, tk.ID)
	}
	if len(lineage.PRs) != 2 {
		t.Fatalf("lineage.PRs len = %d, want 2: %+v", len(lineage.PRs), lineage.PRs)
	}

	// PR #101 checks
	pr101 := lineage.PRs[0]
	if pr101.PRRef != "acme/boop#101" {
		t.Fatalf("PRs[0].PRRef = %q, want acme/boop#101", pr101.PRRef)
	}
	if len(pr101.Commits) != 2 || pr101.Commits[0] != "acme/boop@1111aaaa" || pr101.Commits[1] != "acme/boop@2222bbbb" {
		t.Errorf("PRs[0].Commits = %v, want [acme/boop@1111aaaa acme/boop@2222bbbb]", pr101.Commits)
	}
	if len(pr101.Runs) != 2 {
		t.Fatalf("PRs[0].Runs len = %d, want 2: %+v", len(pr101.Runs), pr101.Runs)
	}

	gotRun1 := pr101.Runs[0]
	if gotRun1.RunID != run1.ID || gotRun1.Status != StatusSucceeded || gotRun1.CommitRef != "acme/boop@1111aaaa" || gotRun1.CommitSHA != "1111aaaa" {
		t.Errorf("run1 = %+v", gotRun1)
	}
	if gotRun1.Verdict == nil {
		t.Fatalf("run1.Verdict = nil, want attempt 2 verdict")
	}
	if gotRun1.Verdict.Attempt != 2 || gotRun1.Verdict.Outcome != VerdictOutcomeMet || !gotRun1.Verdict.Passed {
		t.Errorf("run1.Verdict = %+v, want attempt=2 outcome=met passed=true", gotRun1.Verdict)
	}
	if gotRun1.Verdict.TicketCompletionScore != 0.92 || gotRun1.Verdict.CodeCorrectnessThreshold != 0.85 {
		t.Errorf("run1.Verdict scores/thresholds = %+v", gotRun1.Verdict)
	}

	gotRun2 := pr101.Runs[1]
	if gotRun2.RunID != run2.ID || gotRun2.Status != StatusRunning || gotRun2.CommitRef != "acme/boop@2222bbbb" {
		t.Errorf("run2 = %+v", gotRun2)
	}
	if gotRun2.Verdict != nil {
		t.Errorf("run2.Verdict = %+v, want nil", gotRun2.Verdict)
	}

	// PR #102 checks (no commits, no runs yet)
	pr102 := lineage.PRs[1]
	if pr102.PRRef != "acme/boop#102" {
		t.Fatalf("PRs[1].PRRef = %q, want acme/boop#102", pr102.PRRef)
	}
	if len(pr102.Commits) != 0 || len(pr102.Runs) != 0 {
		t.Errorf("PRs[1] commits=%v runs=%v, want empty", pr102.Commits, pr102.Runs)
	}

	// Beta lineage must see only beta's PR/commit/run/verdict.
	betaLineage, err := s.GetTicketLineage(ctx, "beta", tk.ID)
	if err != nil {
		t.Fatalf("GetTicketLineage(beta): %v", err)
	}
	if len(betaLineage.PRs) != 1 || len(betaLineage.PRs[0].Runs) != 1 || betaLineage.PRs[0].Runs[0].RunID != betaRun.ID {
		t.Fatalf("betaLineage = %+v, want only betaRun", betaLineage)
	}
	if betaLineage.PRs[0].Runs[0].Verdict == nil || betaLineage.PRs[0].Runs[0].Verdict.Passed {
		t.Errorf("betaLineage verdict = %+v, want not_met / passed=false", betaLineage.PRs[0].Runs[0].Verdict)
	}
}

func TestEdgesDeleteTenantCascades(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedEdgeTenant(t, s, "acme")
	seedEdgeTenant(t, s, "beta")

	if err := s.LinkTicketToPR(ctx, "acme", "tk-1", "acme", "boop", 10); err != nil {
		t.Fatalf("LinkTicketToPR acme: %v", err)
	}
	if err := s.LinkTicketToPR(ctx, "beta", "tk-2", "beta", "boop", 20); err != nil {
		t.Fatalf("LinkTicketToPR beta: %v", err)
	}

	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("DELETE FROM tenants(acme): %v", err)
	}

	var acmeCount, betaCount int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM edges WHERE tenant_id = $1`, "acme").Scan(&acmeCount); err != nil {
		t.Fatalf("count acme edges: %v", err)
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM edges WHERE tenant_id = $1`, "beta").Scan(&betaCount); err != nil {
		t.Fatalf("count beta edges: %v", err)
	}
	if acmeCount != 0 || betaCount != 1 {
		t.Errorf("after deleting acme: acme=%d beta=%d, want 0/1", acmeCount, betaCount)
	}
}
