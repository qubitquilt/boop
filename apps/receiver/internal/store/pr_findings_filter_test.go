package store

// BOOP-481 (review round 2, O1): the filtered LIST and COUNT read one
// WHERE clause — prFindingsFilteredWhere — but nothing proved it. This
// seeds mixed lifecycle/severity rows (including a legacy non-ladder
// severity) and asserts the two agree across the filter combinations
// the fix-prompt handler can produce, including the empty state the
// handler's state=all maps to.

import (
	"context"
	"testing"
)

func TestBOOP481_PRFindingsFilteredListCountAgree(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "Acme Corp", Plan: PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7, State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	// 7 rows: two open blocking, one open info, one open with a
	// legacy non-ladder severity, one resolved blocking, one
	// resolved optional, one not-verifiable info.
	seed := []struct {
		path     string
		severity string
		state    PRFindingState
	}{
		{"a.go", "blocking", PRFindingOpen},
		{"b.go", "blocking", PRFindingOpen},
		{"c.go", "info", PRFindingOpen},
		{"d.go", "high", PRFindingOpen}, // legacy row outside the ladder
		{"e.go", "blocking", PRFindingResolved},
		{"f.go", "optional", PRFindingResolved},
		{"g.go", "info", PRFindingNotVerifiable},
	}
	for _, row := range seed {
		if _, err := st.UpsertPRFinding(ctx, PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: PRFindingFingerprint("lens", row.path, 1, "seed"),
			Lens:        "lens", Severity: row.severity, Path: row.path, Line: 1,
			Headline: "seed", Rationale: "r", State: row.state,
		}); err != nil {
			t.Fatalf("seed %s: %v", row.path, err)
		}
	}

	all := append([]string{}, PRFindingSeverities...)
	combos := []struct {
		name       string
		state      PRFindingState
		severities []string
		want       int
	}{
		{"state=all, every severity", "", nil, 7},
		{"state=all, the whole ladder", "", all, 6}, // the legacy "high" row is off-ladder
		{"open, every severity", PRFindingOpen, nil, 4},
		{"open, blocking", PRFindingOpen, []string{"blocking"}, 2},
		{"open, info+optional", PRFindingOpen, []string{"info", "optional"}, 1},
		{"resolved, every severity", PRFindingResolved, nil, 2},
		{"resolved, blocking", PRFindingResolved, []string{"blocking"}, 1},
		{"not-verifiable, every severity", PRFindingNotVerifiable, nil, 1},
		{"not-verifiable, blocking", PRFindingNotVerifiable, []string{"blocking"}, 0},
	}
	for _, c := range combos {
		rows, err := st.ListPRFindingsFiltered(ctx, "acme", "acme", "boop", 7, c.state, c.severities, 200)
		if err != nil {
			t.Fatalf("%s: list: %v", c.name, err)
		}
		n, err := st.CountPRFindingsFiltered(ctx, "acme", "acme", "boop", 7, c.state, c.severities)
		if err != nil {
			t.Fatalf("%s: count: %v", c.name, err)
		}
		if len(rows) != n {
			t.Errorf("%s: list returned %d rows, count says %d", c.name, len(rows), n)
		}
		if n != c.want {
			t.Errorf("%s: counted %d, want %d", c.name, n, c.want)
		}
	}
}

// The filter boundary re-validates its inputs: the handler pre-checks
// them, but the store is the last gate (a caller that skips the
// handler must not get a silently-empty result).
func TestBOOP481_PRFindingsFilteredRejectsUnknownFilters(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.ListPRFindingsFiltered(ctx, "acme", "acme", "boop", 7, "closed", nil, 200); err == nil {
		t.Error("an unknown state must error, not filter to nothing")
	}
	if _, err := st.ListPRFindingsFiltered(ctx, "acme", "acme", "boop", 7, "", []string{"critical"}, 200); err == nil {
		t.Error("an off-ladder severity must error, not filter to nothing")
	}
	if _, err := st.CountPRFindingsFiltered(ctx, "acme", "acme", "boop", 7, "", []string{"critical"}); err == nil {
		t.Error("count must reject an off-ladder severity the same way")
	}
}
