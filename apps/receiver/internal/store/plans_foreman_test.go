package store

import (
	"context"
	"errors"
	"testing"
)

// BOOP-574 (#1084): the tenant approval transition records actor and
// time, moves ready -> approved exactly once, and the approval state
// read backs both the approved and the not-yet-approved plan.
func TestBOOP574_ApprovePlanRecordsTransitionOnce(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000201",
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
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	if recorded.Status != PlanStatusReady || recorded.ApprovedAt != nil || recorded.ApprovedBy != "" {
		t.Fatalf("fresh plan = status %q approved_at %v approved_by %q, want ready with no approval", recorded.Status, recorded.ApprovedAt, recorded.ApprovedBy)
	}
	status, found, err := s.PlanApprovalState(ctx, "acme", recorded.ID)
	if err != nil || !found || status != string(PlanStatusReady) {
		t.Fatalf("PlanApprovalState before approval = %q found=%v err=%v, want ready/true/nil", status, found, err)
	}

	approved, err := s.ApprovePlan(ctx, "acme", recorded.ID, "octocat")
	if err != nil {
		t.Fatalf("ApprovePlan: %v", err)
	}
	if approved.Status != PlanStatusApproved {
		t.Fatalf("approved plan status = %q, want %q", approved.Status, PlanStatusApproved)
	}
	if approved.ApprovedAt == nil {
		t.Fatalf("approved plan approved_at is nil, want the approval time")
	}
	if approved.ApprovedBy != "octocat" {
		t.Fatalf("approved plan approved_by = %q, want octocat", approved.ApprovedBy)
	}

	// A second approval is refused: the transition runs once.
	if _, err := s.ApprovePlan(ctx, "acme", recorded.ID, "octocat"); !errors.Is(err, ErrPlanNotAwaitingApproval) {
		t.Fatalf("second ApprovePlan err = %v, want ErrPlanNotAwaitingApproval", err)
	}
	// Another tenant's plan is unknown, not approvable.
	if _, err := s.ApprovePlan(ctx, "beta", recorded.ID, "octocat"); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("cross-tenant ApprovePlan err = %v, want ErrUnknownPlan", err)
	}
	status, found, err = s.PlanApprovalState(ctx, "acme", recorded.ID)
	if err != nil || !found || status != string(PlanStatusApproved) {
		t.Fatalf("PlanApprovalState after approval = %q found=%v err=%v, want approved/true/nil", status, found, err)
	}
	if _, found, err := s.PlanApprovalState(ctx, "acme", "no-such-plan"); err != nil || found {
		t.Fatalf("PlanApprovalState unknown = found=%v err=%v, want false/nil", found, err)
	}

	byID, err := s.GetPlanByID(ctx, "acme", recorded.ID)
	if err != nil {
		t.Fatalf("GetPlanByID: %v", err)
	}
	if byID.ID != recorded.ID || byID.Status != PlanStatusApproved || byID.ApprovedBy != "octocat" {
		t.Fatalf("GetPlanByID = %+v, want the approved plan", byID)
	}
	if _, err := s.GetPlanByID(ctx, "beta", recorded.ID); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("cross-tenant GetPlanByID err = %v, want ErrUnknownPlan", err)
	}
}

// BOOP-574 (#1084): the widened status vocabulary admits approved and
// halted, and SetPlanStatus validates before it writes.
func TestBOOP574_PlanStatusVocabularyAndSetter(t *testing.T) {
	for _, status := range []PlanStatus{PlanStatusReady, PlanStatusApproved, PlanStatusInFlight, PlanStatusCompleted, PlanStatusSuperseded, PlanStatusHalted} {
		if !ValidPlanStatus(status) {
			t.Errorf("ValidPlanStatus(%q) = false, want true", status)
		}
	}
	if ValidPlanStatus(PlanStatus("paused")) {
		t.Errorf("ValidPlanStatus(paused) = true, want false")
	}

	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000202",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Second item",
				Branch:           "boop/plan-second",
				Scope:            "Scope",
				DefinitionOfDone: "Done when tests pass",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	if err := s.SetPlanStatus(ctx, "acme", recorded.ID, PlanStatus("paused")); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("SetPlanStatus paused err = %v, want ErrInvalidPlan", err)
	}
	if err := s.SetPlanStatus(ctx, "acme", "no-such-plan", PlanStatusHalted); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("SetPlanStatus unknown err = %v, want ErrUnknownPlan", err)
	}
	if err := s.SetPlanStatus(ctx, "acme", recorded.ID, PlanStatusHalted); err != nil {
		t.Fatalf("SetPlanStatus halted: %v", err)
	}
	status, found, err := s.PlanApprovalState(ctx, "acme", recorded.ID)
	if err != nil || !found || status != string(PlanStatusHalted) {
		t.Fatalf("status after halt = %q found=%v err=%v, want halted/true/nil", status, found, err)
	}
}

// BOOP-574 (#1084): the verdict wake-up resolves a pull request back
// to its plan item through the plan_item_has_pr edge, and the merge
// assessment finds the latest review run and verdict for a PR.
func TestBOOP574_PlanItemByPRRefAndLatestReviewRun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000203",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Third item",
				Branch:           "boop/plan-third",
				Scope:            "Scope",
				DefinitionOfDone: "Done when tests pass",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	item := recorded.Items[0]
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme",
		PlanID:   recorded.ID,
		ItemID:   item.ID,
		Owner:    "acme",
		Repo:     "widgets",
		PRNumber: 42,
		PRURL:    "https://github.com/acme/widgets/pull/42",
		CostUSD:  1,
	}); err != nil {
		t.Fatalf("RecordCodingOutcome: %v", err)
	}
	found, err := s.PlanItemByPRRef(ctx, "acme", "acme/widgets#42")
	if err != nil {
		t.Fatalf("PlanItemByPRRef: %v", err)
	}
	if found.ID != item.ID || found.PlanID != recorded.ID {
		t.Fatalf("PlanItemByPRRef = %+v, want item %s of plan %s", found, item.ID, recorded.ID)
	}
	if _, err := s.PlanItemByPRRef(ctx, "acme", "acme/widgets#99"); !errors.Is(err, ErrUnknownPlanItem) {
		t.Fatalf("PlanItemByPRRef unknown PR err = %v, want ErrUnknownPlanItem", err)
	}

	reviewRun := Run{
		ID:             "boop-review-acme-widgets-0000000042",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       42,
		CommitSHA:      "bbbbbbb2222222222222222222222222222222",
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Facet:          ProfileReview,
		Status:         StatusSucceeded,
	}
	if _, err := s.UpsertRun(ctx, reviewRun); err != nil {
		t.Fatalf("seed review run: %v", err)
	}
	latest, err := s.LatestReviewRunForPR(ctx, "acme", "acme", "widgets", 42)
	if err != nil {
		t.Fatalf("LatestReviewRunForPR: %v", err)
	}
	if latest.ID != reviewRun.ID || latest.CommitSHA != reviewRun.CommitSHA {
		t.Fatalf("LatestReviewRunForPR = %+v, want the seeded review run", latest)
	}
	if _, err := s.LatestReviewRunForPR(ctx, "acme", "acme", "widgets", 7); !errors.Is(err, ErrUnknownRun) {
		t.Fatalf("LatestReviewRunForPR unknown err = %v, want ErrUnknownRun", err)
	}
}

// BOOP-574 (#1084): a merged record marks the item done; a
// protection refusal halts the plan and blocks the item; invalid
// outcomes and unknown plans are refused.
func TestBOOP574_RecordMergeOutcomesAndEffects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000204",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Merge me",
				Branch:           "boop/plan-merge",
				Scope:            "Scope",
				DefinitionOfDone: "Done when tests pass",
			},
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Refuse me",
				Branch:           "boop/plan-refuse",
				Scope:            "Scope",
				DefinitionOfDone: "Done when tests pass",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	mergeItem, refuseItem := recorded.Items[0], recorded.Items[1]
	base := RecordMergeParams{
		TenantID:          "acme",
		PlanID:            recorded.ID,
		PlanItemID:        mergeItem.ID,
		ForemanRunID:      "boop-coding-foreman-acme-widgets-0000000001",
		GoalID:            goal.ID,
		Owner:             "acme",
		Repo:              "widgets",
		PRNumber:          42,
		HeadSHA:           "bbbbbbb2222222222222222222222222222222",
		VerdictOutcome:    VerdictOutcomeMet,
		GoalThresholdsMet: true,
	}

	bad := base
	bad.Outcome = MergeOutcomeMerged
	if _, err := s.RecordMerge(ctx, bad); !errors.Is(err, ErrInvalidMergeRecord) {
		t.Fatalf("merged without commit sha err = %v, want ErrInvalidMergeRecord", err)
	}
	bad = base
	bad.Outcome = MergeRecordOutcome("closed")
	if _, err := s.RecordMerge(ctx, bad); !errors.Is(err, ErrInvalidMergeRecord) {
		t.Fatalf("unknown outcome err = %v, want ErrInvalidMergeRecord", err)
	}
	bad = base
	bad.PlanID = "no-such-plan"
	bad.Outcome = MergeOutcomeMerged
	bad.MergeCommitSHA = "ccccccc3333333333333333333333333333333"
	if _, err := s.RecordMerge(ctx, bad); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("unknown plan err = %v, want ErrUnknownPlan", err)
	}

	mergedParams := base
	mergedParams.Outcome = MergeOutcomeMerged
	mergedParams.MergeCommitSHA = "ccccccc3333333333333333333333333333333"
	merged, err := s.RecordMerge(ctx, mergedParams)
	if err != nil {
		t.Fatalf("RecordMerge merged: %v", err)
	}
	if merged.Outcome != MergeOutcomeMerged || merged.HeadSHA != base.HeadSHA || merged.MergeCommitSHA != mergedParams.MergeCommitSHA {
		t.Fatalf("merged record = %+v, want the merged attempt as reported", merged)
	}
	plan, err := s.GetPlanByID(ctx, "acme", recorded.ID)
	if err != nil {
		t.Fatalf("GetPlanByID after merge: %v", err)
	}
	if plan.Items[0].State != PlanItemStateDone {
		t.Fatalf("item state after merge = %q, want done", plan.Items[0].State)
	}
	if plan.Status == PlanStatusHalted {
		t.Fatalf("plan halted by a successful merge, want it untouched")
	}

	refusedParams := base
	refusedParams.PlanItemID = refuseItem.ID
	refusedParams.PRNumber = 43
	refusedParams.Outcome = MergeOutcomeRefused
	refused, err := s.RecordMerge(ctx, refusedParams)
	if err != nil {
		t.Fatalf("RecordMerge refused: %v", err)
	}
	if refused.Outcome != MergeOutcomeRefused {
		t.Fatalf("refused record outcome = %q, want %q", refused.Outcome, MergeOutcomeRefused)
	}
	plan, err = s.GetPlanByID(ctx, "acme", recorded.ID)
	if err != nil {
		t.Fatalf("GetPlanByID after refusal: %v", err)
	}
	if plan.Status != PlanStatusHalted {
		t.Fatalf("plan status after refusal = %q, want halted", plan.Status)
	}
	if plan.Items[1].State != PlanItemStateBlocked {
		t.Fatalf("item state after refusal = %q, want blocked", plan.Items[1].State)
	}

	listed, err := s.ListMergeRecordsForPlan(ctx, "acme", recorded.ID)
	if err != nil {
		t.Fatalf("ListMergeRecordsForPlan: %v", err)
	}
	if len(listed) != 2 || listed[0].Outcome != MergeOutcomeMerged || listed[1].Outcome != MergeOutcomeRefused {
		t.Fatalf("listed merge records = %+v, want merged then refused", listed)
	}
}
