package store

// BOOP-324/325/326 store tests: the three Wave 4 memory tables.
//
// The properties worth pinning are the ones the runner's adapter
// contract depends on:
//
//   - mined_rules: a candidate is created unapproved, approval
//     moves it into the approved set exactly once, and the JSONB
//     source_prs column round-trips the PR array.
//   - relevance_provenance: the row is keyed on the SEMANTIC
//     finding key, so a second decision on the same finding
//     replaces the first rather than adding a row.
//   - risk_areas: the composite key is (tenant, owner, repo, path,
//     line range), a repeat write is a no-op, and the
//     overlap query finds the areas whose range intersects a
//     changed range.

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func seedWave4Tenant(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: id, DisplayName: id, Plan: PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}

// --- BOOP-324: mined rules -----------------------------------------------

func TestMinedRules_CandidateThenApproved(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	created, err := s.CreateMinedRule(ctx, MinedRule{
		TenantID:   "acme",
		RuleBody:   "## Rule: validate input lengths",
		SourcePRs:  json.RawMessage(`[42,57]`),
		Confidence: 0.85,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Approved {
		t.Error("a new rule must be a candidate, not approved")
	}
	if created.ApprovedAt != nil {
		t.Error("a candidate has no approval time")
	}
	// The JSONB column round-trips the array.
	var prs []int
	if err := json.Unmarshal(created.SourcePRs, &prs); err != nil {
		t.Fatalf("unmarshal source_prs: %v (%s)", err, created.SourcePRs)
	}
	if len(prs) != 2 || prs[0] != 42 || prs[1] != 57 {
		t.Errorf("source_prs = %v, want [42 57]", prs)
	}

	// A candidate is NOT in the approved set.
	approved, err := s.ListApprovedMinedRules(ctx, "acme")
	if err != nil {
		t.Fatalf("list approved: %v", err)
	}
	if len(approved) != 0 {
		t.Errorf("approved list = %d rules, want 0", len(approved))
	}
	candidates, err := s.ListCandidateMinedRules(ctx, "acme")
	if err != nil {
		t.Fatalf("list candidates: %v", err)
	}
	if len(candidates) != 1 {
		t.Fatalf("candidate list = %d rules, want 1", len(candidates))
	}

	approvedRule, err := s.ApproveMinedRule(ctx, "acme", created.ID, "alice")
	if err != nil {
		t.Fatalf("approve: %v", err)
	}
	if !approvedRule.Approved {
		t.Error("the approved rule is not marked approved")
	}
	if approvedRule.ApprovedAt == nil {
		t.Error("an approved rule carries its approval time")
	}
	if approvedRule.ApprovedBy != "alice" {
		t.Errorf("approved_by = %q, want alice", approvedRule.ApprovedBy)
	}

	approved, err = s.ListApprovedMinedRules(ctx, "acme")
	if err != nil {
		t.Fatalf("list approved: %v", err)
	}
	if len(approved) != 1 {
		t.Fatalf("approved list = %d rules, want 1", len(approved))
	}
	// The rule body survived the JSONB round trip.
	if approved[0].RuleBody != "## Rule: validate input lengths" {
		t.Errorf("rule_body = %q", approved[0].RuleBody)
	}

	// Approving twice is not a second approval: the second call
	// finds no unapproved row to move.
	if _, err := s.ApproveMinedRule(ctx, "acme", created.ID, "bob"); !errors.Is(err, ErrUnknownMinedRule) {
		t.Errorf("second approve err = %v, want ErrUnknownMinedRule", err)
	}
}

func TestMinedRules_TenantIsolationAndDelete(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")
	seedWave4Tenant(t, s, "globex")

	created, err := s.CreateMinedRule(ctx, MinedRule{
		TenantID: "acme", RuleBody: "## Rule", SourcePRs: json.RawMessage(`[]`),
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	// Another tenant cannot see it, and cannot approve it.
	other, err := s.ListApprovedMinedRules(ctx, "globex")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(other) != 0 {
		t.Errorf("globex sees %d of acme's rules", len(other))
	}
	if _, err := s.ApproveMinedRule(ctx, "globex", created.ID, "bob"); !errors.Is(err, ErrUnknownMinedRule) {
		t.Errorf("cross-tenant approve err = %v, want ErrUnknownMinedRule", err)
	}

	if err := s.DeleteMinedRule(ctx, "acme", created.ID); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if err := s.DeleteMinedRule(ctx, "acme", created.ID); !errors.Is(err, ErrUnknownMinedRule) {
		t.Errorf("second delete err = %v, want ErrUnknownMinedRule", err)
	}
}

// --- BOOP-325: relevance provenance --------------------------------------

func TestRelevanceProvenance_UpsertReplacesOnSemanticKey(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	first, err := s.UpsertRelevanceProvenance(ctx, RelevanceProvenance{
		TenantID:     "acme",
		FindingKey:   "k3:abc123",
		Verdict:      "rejected",
		FindingFacts: json.RawMessage(`{"headline":"Null deref"}`),
		DecidedBy:    "alice",
	})
	if err != nil {
		t.Fatalf("first upsert: %v", err)
	}

	// The same semantic key replaces the row rather than adding
	// one. A second decision on the same finding is the latest
	// answer, not a second answer.
	second, err := s.UpsertRelevanceProvenance(ctx, RelevanceProvenance{
		TenantID:     "acme",
		FindingKey:   "k3:abc123",
		Verdict:      "accepted",
		FindingFacts: json.RawMessage(`{"headline":"Null deref","rationale":"fixed"}`),
		DecidedBy:    "bob",
	})
	if err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	if !second.DecidedAt.After(first.DecidedAt) && !second.DecidedAt.Equal(first.DecidedAt) {
		t.Errorf("decided_at went backwards: %v -> %v", first.DecidedAt, second.DecidedAt)
	}

	all, err := s.ListRelevanceProvenance(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(all) != 1 {
		t.Fatalf("list = %d rows, want 1 (the key replaces)", len(all))
	}
	if all[0].Verdict != "accepted" {
		t.Errorf("verdict = %q, want accepted (the newest decision wins)", all[0].Verdict)
	}
	if all[0].DecidedBy != "bob" {
		t.Errorf("decided_by = %q, want bob", all[0].DecidedBy)
	}

	// The facts document is JSONB, so it round-trips as an object.
	var facts map[string]any
	if err := json.Unmarshal(all[0].FindingFacts, &facts); err != nil {
		t.Fatalf("unmarshal facts: %v (%s)", err, all[0].FindingFacts)
	}
	if facts["rationale"] != "fixed" {
		t.Errorf("facts = %v, want the rationale to survive", facts)
	}
}

func TestRelevanceProvenance_UnknownKeyAndTenantIsolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")
	seedWave4Tenant(t, s, "globex")

	if _, err := s.GetRelevanceProvenance(ctx, "acme", "k3:missing"); !errors.Is(err, ErrUnknownRelevanceProvenance) {
		t.Errorf("unknown key err = %v, want ErrUnknownRelevanceProvenance", err)
	}
	if _, err := s.UpsertRelevanceProvenance(ctx, RelevanceProvenance{
		TenantID: "acme", FindingKey: "k3:abc", Verdict: "accepted", DecidedBy: "alice",
	}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// Another tenant's key does not resolve.
	if _, err := s.GetRelevanceProvenance(ctx, "globex", "k3:abc"); !errors.Is(err, ErrUnknownRelevanceProvenance) {
		t.Errorf("cross-tenant read err = %v, want ErrUnknownRelevanceProvenance", err)
	}
	globex, err := s.ListRelevanceProvenance(ctx, "globex")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(globex) != 0 {
		t.Errorf("globex sees %d of acme's rows", len(globex))
	}
}

func TestRelevanceProvenance_VerdictCheckIsAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	// The CHECK constraint is the schema's only defence against a
	// bad verdict poisoning the table, so it is enforced by the
	// database rather than only by the Go validator.
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO relevance_provenance (tenant_id, finding_key, verdict, decided_by)
		 VALUES ('acme', 'k3:x', 'maybe', 'alice')`,
	); err == nil {
		t.Fatal("the verdict CHECK constraint accepted 'maybe'")
	}
}

// --- BOOP-326: risk areas ------------------------------------------------

func TestRiskAreas_CreateAndOverlap(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	created, err := s.CreateRiskArea(ctx, RiskArea{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Path: "apps/receiver/main.go", LineStart: 10, LineEnd: 14,
		FixingPR: "qubitquilt/boop#7", BugKind: "logic", SeverityAtFix: "blocking",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Path != "apps/receiver/main.go" {
		t.Errorf("path = %q", created.Path)
	}

	// A change inside the recorded range finds it.
	found, err := s.FindRiskAreasTouchingPath(ctx, "acme", "qubitquilt", "boop", "apps/receiver/main.go", 12, 13)
	if err != nil {
		t.Fatalf("find: %v", err)
	}
	if len(found) != 1 {
		t.Fatalf("find = %d areas, want 1", len(found))
	}
	// A change far away in the same file does not.
	found, err = s.FindRiskAreasTouchingPath(ctx, "acme", "qubitquilt", "boop", "apps/receiver/main.go", 200, 205)
	if err != nil {
		t.Fatalf("find: %v", err)
	}
	if len(found) != 0 {
		t.Fatalf("find = %d areas, want 0 (no overlap)", len(found))
	}
	// Another file does not.
	found, err = s.FindRiskAreasTouchingPath(ctx, "acme", "qubitquilt", "boop", "apps/receiver/other.go", 12, 13)
	if err != nil {
		t.Fatalf("find: %v", err)
	}
	if len(found) != 0 {
		t.Fatalf("find = %d areas, want 0 (different path)", len(found))
	}
}

func TestRiskAreas_RepeatWriteIsANoOp(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	area := RiskArea{
		TenantID: "acme", Owner: "qubitquilt", Repo: "boop",
		Path: "apps/receiver/main.go", LineStart: 10, LineEnd: 14,
		FixingPR: "qubitquilt/boop#7", BugKind: "logic", SeverityAtFix: "blocking",
	}
	if _, err := s.CreateRiskArea(ctx, area); err != nil {
		t.Fatalf("create: %v", err)
	}
	// The composite key is the area's identity; a second write of
	// the same area does not create a second row.
	again, err := s.CreateRiskArea(ctx, area)
	if err != nil {
		t.Fatalf("second create: %v", err)
	}
	if again.Path != area.Path || again.LineStart != area.LineStart {
		t.Errorf("second create returned %v", again)
	}
	all, err := s.ListRiskAreasForRepo(ctx, "acme", "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(all) != 1 {
		t.Fatalf("list = %d areas, want 1", len(all))
	}
}

func TestRiskAreas_BugKindAndSeverityChecksAreAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")

	// The closed vocabularies are the schema's defence against a
	// bad label poisoning the registry, so the database enforces
	// them.
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO risk_areas (tenant_id, owner, repo, path, line_start, line_end, fixing_pr, bug_kind, severity_at_fix)
		 VALUES ('acme', 'o', 'r', 'p', 1, 2, 'pr', 'not-a-kind', 'blocking')`,
	); err == nil {
		t.Error("the bug_kind CHECK constraint accepted 'not-a-kind'")
	}
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO risk_areas (tenant_id, owner, repo, path, line_start, line_end, fixing_pr, bug_kind, severity_at_fix)
		 VALUES ('acme', 'o', 'r', 'p', 1, 2, 'pr', 'logic', 'catastrophic')`,
	); err == nil {
		t.Error("the severity_at_fix CHECK constraint accepted 'catastrophic'")
	}
}

func TestRiskAreas_TenantIsolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedWave4Tenant(t, s, "acme")
	seedWave4Tenant(t, s, "globex")

	if _, err := s.CreateRiskArea(ctx, RiskArea{
		TenantID: "acme", Owner: "o", Repo: "r", Path: "p",
		LineStart: 1, LineEnd: 2, FixingPR: "pr", BugKind: "logic", SeverityAtFix: "info",
	}); err != nil {
		t.Fatalf("create: %v", err)
	}
	globex, err := s.ListRiskAreasForRepo(ctx, "globex", "o", "r")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(globex) != 0 {
		t.Errorf("globex sees %d of acme's areas", len(globex))
	}
}
