package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestStackVectorCanonicalRoundTrip(t *testing.T) {
	vec := store.StackVector{
		RootBaseRef: "main",
		RootBaseSHA: "1111111111111111111111111111111111111111",
		Rungs: []store.StackVectorRung{
			{
				Number:  10,
				HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				HeadRef: "feat/base",
				BaseRef: "main",
			},
			{
				Number:  11,
				HeadSHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				HeadRef: "feat/mid",
				BaseRef: "feat/base",
			},
		},
	}

	raw := vec.CanonicalJSON()
	if raw == "" {
		t.Fatalf("expected non-empty canonical JSON")
	}

	parsed, ok := store.ParseStackVector(raw)
	if !ok {
		t.Fatalf("ParseStackVector(%q) failed", raw)
	}
	if parsed.RootBaseRef != "main" || parsed.RootBaseSHA != vec.RootBaseSHA {
		t.Fatalf("root base mismatch: got %+v", parsed)
	}
	if len(parsed.Rungs) != 2 || parsed.Rungs[0].Number != 10 || parsed.Rungs[1].Number != 11 {
		t.Fatalf("rungs mismatch: got %+v", parsed.Rungs)
	}

	if rung, found := parsed.ContainsAncestor(11); !found || rung.HeadSHA != vec.Rungs[1].HeadSHA {
		t.Fatalf("ContainsAncestor(11) = (%+v, %v), want found", rung, found)
	}
	if _, found := parsed.ContainsAncestor(99); found {
		t.Fatalf("ContainsAncestor(99) = true, want false")
	}

	if key := parsed.StackRootKey("acme", "boop"); key != "acme/boop#10" {
		t.Fatalf("StackRootKey = %q, want acme/boop#10", key)
	}
	if key := store.StackRootKeyFromJSON(raw, "acme", "boop"); key != "acme/boop#10" {
		t.Fatalf("StackRootKeyFromJSON = %q, want acme/boop#10", key)
	}

	var empty store.StackVector
	if empty.CanonicalJSON() != "" {
		t.Fatalf("empty StackVector must serialize to empty string")
	}
	if _, ok := store.ParseStackVector(""); ok {
		t.Fatalf("empty string must not parse as StackVector")
	}
	if _, ok := store.ParseStackVector(`{"rungs":[]}`); ok {
		t.Fatalf("empty rungs must not parse as StackVector")
	}
	if _, ok := store.ParseStackVector(`not json`); ok {
		t.Fatalf("malformed JSON must not parse as StackVector")
	}
}

func TestStackAncestorDeltaRoundTrip(t *testing.T) {
	delta := store.StackAncestorDelta{
		AncestorPR: 10,
		BeforeSHA:  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		AfterSHA:   "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	}
	raw := delta.CanonicalJSON()
	if raw == "" {
		t.Fatalf("expected non-empty delta JSON")
	}
	parsed, ok := store.ParseStackAncestorDelta(raw)
	if !ok || parsed != delta {
		t.Fatalf("ParseStackAncestorDelta = (%+v, %v), want (%+v, true)", parsed, ok, delta)
	}

	bad := store.StackAncestorDelta{AncestorPR: 10, BeforeSHA: "not-a-sha", AfterSHA: "bbbbbbb"}
	if bad.CanonicalJSON() != "" {
		t.Fatalf("invalid SHA must serialize to empty string")
	}
}

func TestStackVectorStalenessRepairAndSerialization(t *testing.T) {
	ctx := context.Background()
	s := storetest.Open(t)

	if _, err := s.UpsertTenant(ctx, store.Tenant{
		ID:          "acme",
		DisplayName: "Acme",
		Plan:        store.PlanTeam,
	}); err != nil {
		t.Fatalf("UpsertTenant: %v", err)
	}
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 4); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	vec := store.StackVector{
		RootBaseRef: "main",
		RootBaseSHA: "1111111111111111111111111111111111111111",
		Rungs: []store.StackVectorRung{
			{Number: 10, HeadSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", HeadRef: "feat/a", BaseRef: "main"},
		},
	}
	vecJSON := vec.CanonicalJSON()

	// 1. Same-stack serialization in isolated mode: first stacked PR admitted,
	// second member of the same stack denied with ReserveDenyStack, while a
	// non-stacked PR is still admitted concurrently.
	admitted, reason, err := s.ReserveRunWithinBudgetWithReason(ctx, store.Run{
		ID:             "run-pr11-active",
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       11,
		CommitSHA:      "cccccccccccccccccccccccccccccccccccccccc",
		BaseRef:        "feat/a",
		ReviewNumber:   1,
		InstallationID: 42,
		Status:         store.StatusRunning,
		StartedAt:      time.Now().UTC(),
		StackVector:    vecJSON,
	})
	if err != nil || !admitted || reason != store.ReserveDenyNone {
		t.Fatalf("first stacked reserve = (%v, %q, %v), want (true, '', nil)", admitted, reason, err)
	}

	admitted, reason, err = s.ReserveRunWithinBudgetWithReason(ctx, store.Run{
		ID:             "run-pr12-same-stack",
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       12,
		CommitSHA:      "dddddddddddddddddddddddddddddddddddddddd",
		BaseRef:        "feat/b",
		ReviewNumber:   1,
		InstallationID: 42,
		Status:         store.StatusPending,
		StartedAt:      time.Now().UTC(),
		StackVector:    vecJSON,
	})
	if err != nil || admitted || reason != store.ReserveDenyStack {
		t.Fatalf("same-stack reserve = (%v, %q, %v), want (false, stack, nil)", admitted, reason, err)
	}

	admitted, reason, err = s.ReserveRunWithinBudgetWithReason(ctx, store.Run{
		ID:             "run-pr99-unstacked",
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       99,
		CommitSHA:      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 42,
		Status:         store.StatusRunning,
		StartedAt:      time.Now().UTC(),
	})
	if err != nil || !admitted || reason != store.ReserveDenyNone {
		t.Fatalf("non-stacked reserve = (%v, %q, %v), want (true, '', nil)", admitted, reason, err)
	}

	// Mark run-pr11-active succeeded and seed a pr_findings dedupe row for it.
	now := time.Now().UTC()
	if _, err := s.UpdateRunStatus(ctx, "run-pr11-active", store.StatusSucceeded, &now, nil, ""); err != nil {
		t.Fatalf("UpdateRunStatus: %v", err)
	}
	if _, err := s.UpsertPRFinding(ctx, store.PRFinding{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       11,
		Fingerprint:    "fp-stale-1",
		Lens:           "correctness",
		Severity:       "blocking",
		Path:           "a.go",
		Line:           10,
		Headline:       "bug",
		Rationale:      "details",
		FirstSeenRunID: "run-pr11-active",
		LastSeenRunID:  "run-pr11-active",
	}); err != nil {
		t.Fatalf("UpsertPRFinding: %v", err)
	}

	// 2. Ancestor PR #10 moves aaaa... -> bbbb...: descendant PR #11 is marked
	// stale and its pr_findings dedupe row is invalidated; non-stacked PR #99
	// is untouched.
	descendants, err := s.MarkDescendantsStaleForAncestor(
		ctx, "acme", "acme", "boop", 10,
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	)
	if err != nil {
		t.Fatalf("MarkDescendantsStaleForAncestor: %v", err)
	}
	if len(descendants) != 1 || descendants[0].PRNumber != 11 {
		t.Fatalf("descendants = %+v, want [PR #11]", descendants)
	}

	gotDesc, err := s.GetRun(ctx, "run-pr11-active")
	if err != nil {
		t.Fatalf("GetRun(pr11): %v", err)
	}
	if !gotDesc.Stale || gotDesc.StaleAt == nil || gotDesc.StaleReason == "" {
		t.Fatalf("expected run-pr11-active to be marked stale, got %+v", gotDesc)
	}
	if gotDesc.StackVector != vecJSON {
		t.Fatalf("StackVector = %q, want %q", gotDesc.StackVector, vecJSON)
	}

	gotUnstacked, err := s.GetRun(ctx, "run-pr99-unstacked")
	if err != nil {
		t.Fatalf("GetRun(pr99): %v", err)
	}
	if gotUnstacked.Stale {
		t.Fatalf("non-stacked run must not be marked stale")
	}

	openFindings, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 11, 50)
	if err != nil {
		t.Fatalf("ListOpenPRFindings: %v", err)
	}
	if len(openFindings) != 0 {
		t.Fatalf("expected stale descendant pr_findings to be invalidated, got %d", len(openFindings))
	}
}
