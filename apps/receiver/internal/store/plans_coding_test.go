package store

import (
	"context"
	"errors"
	"testing"
)

// BOOP-573 (#1083): a coding outcome records cost against the plan,
// stores the PR coordinates on the item, and writes the
// plan_item_has_pr edge row; the cost state backs the dispatch cap.
func TestBOOP573_RecordCodingOutcomeRecordsCostPRAndEdge(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)

	capUSD := 2.5
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000101",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Add callback check",
				Branch:           "boop/plan-callback",
				Scope:            "Verify state parameter",
				DefinitionOfDone: "Unit tests cover mismatch",
			},
		},
		CostCapUSD: &capUSD,
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	if recorded.CostCapUSD == nil || *recorded.CostCapUSD != capUSD {
		t.Fatalf("recorded cost_cap_usd = %v, want %v", recorded.CostCapUSD, capUSD)
	}
	if recorded.CodingCostUSD != 0 {
		t.Fatalf("recorded coding_cost_usd = %v, want 0", recorded.CodingCostUSD)
	}
	if len(recorded.Items) != 1 {
		t.Fatalf("recorded items = %d, want 1", len(recorded.Items))
	}
	item := recorded.Items[0]

	// A failed-gate outcome (no PR) still records its cost.
	afterCostOnly, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   item.ID,
		CostUSD:  0.75,
	})
	if err != nil {
		t.Fatalf("RecordCodingOutcome cost-only: %v", err)
	}
	if afterCostOnly.CodingCostUSD != 0.75 {
		t.Fatalf("coding_cost_usd after cost-only outcome = %v, want 0.75", afterCostOnly.CodingCostUSD)
	}
	if len(afterCostOnly.Items) != 1 || afterCostOnly.Items[0].PRNumber != 0 {
		t.Fatalf("cost-only outcome must not stamp a PR: %+v", afterCostOnly.Items)
	}

	// The shipped outcome records the PR, moves the item to
	// in_review, accumulates cost, and writes the edge row.
	shipped, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   item.ID,
		Owner:    "acme",
		Repo:     "widget",
		PRNumber: 42,
		PRURL:    "https://github.com/acme/widget/pull/42",
		CostUSD:  1.25,
	})
	if err != nil {
		t.Fatalf("RecordCodingOutcome shipped: %v", err)
	}
	if shipped.CodingCostUSD != 2.0 {
		t.Fatalf("coding_cost_usd after shipped outcome = %v, want 2.0", shipped.CodingCostUSD)
	}
	if len(shipped.Items) != 1 {
		t.Fatalf("shipped items = %d, want 1", len(shipped.Items))
	}
	got := shipped.Items[0]
	if got.PRNumber != 42 || got.PRURL != "https://github.com/acme/widget/pull/42" {
		t.Fatalf("item PR coordinates = %d/%q, want 42 and its URL", got.PRNumber, got.PRURL)
	}
	if got.State != PlanItemStateInReview {
		t.Fatalf("item state = %q, want %q", got.State, PlanItemStateInReview)
	}

	edges, err := s.ListEdgesFrom(ctx, "acme", EdgeNodePlanItem, item.ID, EdgeKindPlanItemHasPR)
	if err != nil {
		t.Fatalf("ListEdgesFrom plan_item: %v", err)
	}
	if len(edges) != 1 {
		t.Fatalf("plan_item_has_pr edges = %d, want 1: %+v", len(edges), edges)
	}
	edge := edges[0]
	if edge.ToType != EdgeNodePR || edge.ToRef != "acme/widget#42" {
		t.Fatalf("edge target = %q/%q, want pr acme/widget#42", edge.ToType, edge.ToRef)
	}

	// The cost state reports the accumulated cost and the cap.
	recordedCost, capState, found, err := s.PlanCostState(ctx, "acme", recorded.ID)
	if err != nil {
		t.Fatalf("PlanCostState: %v", err)
	}
	if !found || recordedCost != 2.0 || capState == nil || *capState != capUSD {
		t.Fatalf("PlanCostState = (%v, %v, found=%v), want (2.0, %v, true)", recordedCost, capState, found, capUSD)
	}
	if _, _, found, err := s.PlanCostState(ctx, "acme", "no-such-plan"); err != nil || found {
		t.Fatalf("PlanCostState unknown = (found=%v, err=%v), want (false, nil)", found, err)
	}
	if _, _, found, err := s.PlanCostState(ctx, "beta", recorded.ID); err != nil || found {
		t.Fatalf("PlanCostState cross-tenant = (found=%v, err=%v), want (false, nil)", found, err)
	}

	// An outcome naming another plan's item is refused.
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   "no-such-item",
		CostUSD:  0.1,
	}); !errors.Is(err, ErrUnknownPlanItem) {
		t.Fatalf("unknown item err = %v, want ErrUnknownPlanItem", err)
	}

	// A negative cost is refused before anything is recorded, and the
	// recorded cost is unchanged afterwards (#1083 review O1a).
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   item.ID,
		CostUSD:  -1,
	}); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("negative cost err = %v, want ErrInvalidPlan", err)
	}
	recordedCost, _, found, err = s.PlanCostState(ctx, "acme", recorded.ID)
	if err != nil || !found {
		t.Fatalf("PlanCostState after refused outcome = (found=%v, err=%v)", found, err)
	}
	if recordedCost != 2.0 {
		t.Fatalf("recorded cost after negative-cost refusal = %v, want unchanged 2.0", recordedCost)
	}

	// A duplicate successful outcome yields exactly one
	// plan_item_has_pr edge row (#1083 review O1b). Cost is NOT
	// asserted here: recording appends per report by design.
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   item.ID,
		Owner:    "acme",
		Repo:     "widget",
		PRNumber: 42,
		PRURL:    "https://github.com/acme/widget/pull/42",
		CostUSD:  1.25,
	}); err != nil {
		t.Fatalf("duplicate RecordCodingOutcome: %v", err)
	}
	edges, err = s.ListEdgesFrom(ctx, "acme", EdgeNodePlanItem, item.ID, EdgeKindPlanItemHasPR)
	if err != nil {
		t.Fatalf("ListEdgesFrom after duplicate: %v", err)
	}
	if len(edges) != 1 {
		t.Fatalf("plan_item_has_pr edges after duplicate = %d, want exactly 1: %+v", len(edges), edges)
	}
}
