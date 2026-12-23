package store

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

func repoRootFromStoreTest(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	// file is apps/receiver/internal/store/goals_test.go -> go up 5 levels
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", ".."))
}

func TestBOOP551_CriterionDimensionsMatchRunnerAndStyleguide(t *testing.T) {
	root := repoRootFromStoreTest(t)

	// 1. Check against apps/runner/src/lib/decisions/criteria.ts
	runnerPath := filepath.Join(root, "apps", "runner", "src", "lib", "decisions", "criteria.ts")
	runnerBytes, err := os.ReadFile(runnerPath)
	if err != nil {
		t.Fatalf("read %s: %v", runnerPath, err)
	}
	blockRe := regexp.MustCompile(`(?s)export const CRITERION_DIMENSIONS = \[(.*?)\] as const;`)
	blockMatch := blockRe.FindSubmatch(runnerBytes)
	if blockMatch == nil {
		t.Fatalf("could not find CRITERION_DIMENSIONS in %s", runnerPath)
	}
	itemRe := regexp.MustCompile(`"([a-z-]+)"`)
	itemMatches := itemRe.FindAllSubmatch(blockMatch[1], -1)
	runnerDims := make([]string, 0, len(itemMatches))
	for _, m := range itemMatches {
		runnerDims = append(runnerDims, string(m[1]))
	}

	// 2. Check against docs/design/styleguide.md §7.4
	stylePath := filepath.Join(root, "docs", "design", "styleguide.md")
	styleBytes, err := os.ReadFile(stylePath)
	if err != nil {
		t.Fatalf("read %s: %v", stylePath, err)
	}
	lines := strings.Split(string(styleBytes), "\n")
	headerIdx := -1
	for i, line := range lines {
		if strings.HasPrefix(line, "| Dimension") {
			headerIdx = i
			break
		}
	}
	if headerIdx < 0 {
		t.Fatalf("could not find Dimension table in %s", stylePath)
	}
	styleDims := make([]string, 0)
	for _, line := range lines[headerIdx+2:] {
		if !strings.HasPrefix(line, "|") {
			break
		}
		parts := strings.Split(line, "|")
		if len(parts) < 2 {
			break
		}
		cell := strings.Trim(strings.TrimSpace(parts[1]), "`")
		if cell == "" {
			break
		}
		styleDims = append(styleDims, cell)
	}

	// 3. Check against apps/api/openapi.yaml CriterionDimension enum
	openapiPath := filepath.Join(root, "apps", "api", "openapi.yaml")
	openapiBytes, err := os.ReadFile(openapiPath)
	if err != nil {
		t.Fatalf("read %s: %v", openapiPath, err)
	}
	openapiRe := regexp.MustCompile(`(?s)    CriterionDimension:\n      type: string\n      enum:\n((?:        - [a-z-]+\n)+)`)
	openapiMatch := openapiRe.FindSubmatch(openapiBytes)
	if openapiMatch == nil {
		t.Fatalf("could not find CriterionDimension enum in %s", openapiPath)
	}
	openapiItemRe := regexp.MustCompile(`- ([a-z-]+)`)
	openapiDims := make([]string, 0)
	for _, m := range openapiItemRe.FindAllSubmatch(openapiMatch[1], -1) {
		openapiDims = append(openapiDims, string(m[1]))
	}

	storeDims := make([]string, len(CriterionDimensions))
	for i, d := range CriterionDimensions {
		storeDims[i] = string(d)
	}

	if !reflect.DeepEqual(storeDims, runnerDims) {
		t.Errorf("CriterionDimensions drift vs runner:\nstore:  %v\nrunner: %v", storeDims, runnerDims)
	}
	if !reflect.DeepEqual(storeDims, styleDims) {
		t.Errorf("CriterionDimensions drift vs styleguide:\nstore:      %v\nstyleguide: %v", storeDims, styleDims)
	}
	if !reflect.DeepEqual(storeDims, openapiDims) {
		t.Errorf("CriterionDimensions drift vs openapi:\nstore:   %v\nopenapi: %v", storeDims, openapiDims)
	}
}

func TestBOOP551_InitiativeCRUDAndOneLevelNesting(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}

	// Top-level initiative.
	parent, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID:    "acme",
		Title:       "Acme Platform",
		Description: "Core platform goals",
	})
	if err != nil {
		t.Fatalf("CreateInitiative parent: %v", err)
	}
	if parent.ParentID != nil {
		t.Fatalf("parent.ParentID = %v, want nil", parent.ParentID)
	}

	// Child initiative (1 level of nesting) succeeds.
	child, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID:    "acme",
		ParentID:    &parent.ID,
		Title:       "Authentication",
		Description: "SSO and session security",
	})
	if err != nil {
		t.Fatalf("CreateInitiative child: %v", err)
	}
	if child.ParentID == nil || *child.ParentID != parent.ID {
		t.Fatalf("child.ParentID = %v, want %q", child.ParentID, parent.ID)
	}

	// Grandchild (3rd level) MUST fail with ErrInitiativeNestingExceeded.
	if _, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "acme",
		ParentID: &child.ID,
		Title:    "Grandchild",
	}); !errors.Is(err, ErrInitiativeNestingExceeded) {
		t.Fatalf("grandchild create err = %v, want ErrInitiativeNestingExceeded", err)
	}

	// Second top-level initiative; trying to move `parent` (which already has a child)
	// under `otherTop` MUST fail with ErrInitiativeNestingExceeded.
	otherTop, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "acme",
		Title:    "Billing",
	})
	if err != nil {
		t.Fatalf("CreateInitiative otherTop: %v", err)
	}
	if _, err := s.UpdateInitiative(ctx, "acme", parent.ID, UpdateInitiativeParams{
		ParentID: &otherTop.ID,
	}); !errors.Is(err, ErrInitiativeNestingExceeded) {
		t.Fatalf("move parent with children under otherTop err = %v, want ErrInitiativeNestingExceeded", err)
	}

	// Cross-tenant parent is rejected with ErrInvalidInitiative.
	betaInit, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "beta",
		Title:    "Beta Platform",
	})
	if err != nil {
		t.Fatalf("CreateInitiative beta: %v", err)
	}
	if _, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "acme",
		ParentID: &betaInit.ID,
		Title:    "Cross-tenant child",
	}); !errors.Is(err, ErrInvalidInitiative) {
		t.Fatalf("cross-tenant parent err = %v, want ErrInvalidInitiative", err)
	}

	// Self-parenting is rejected.
	if _, err := s.UpdateInitiative(ctx, "acme", otherTop.ID, UpdateInitiativeParams{
		ParentID: &otherTop.ID,
	}); !errors.Is(err, ErrInvalidInitiative) {
		t.Fatalf("self-parent err = %v, want ErrInvalidInitiative", err)
	}

	// Empty title is rejected.
	if _, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "acme",
		Title:    "   ",
	}); !errors.Is(err, ErrInvalidInitiative) {
		t.Fatalf("empty title err = %v, want ErrInvalidInitiative", err)
	}

	// Update title, description, and clear parent on child.
	newTitle := "Auth & Identity"
	newDesc := "Updated description"
	updated, err := s.UpdateInitiative(ctx, "acme", child.ID, UpdateInitiativeParams{
		Title:       &newTitle,
		Description: &newDesc,
		ClearParent: true,
	})
	if err != nil {
		t.Fatalf("UpdateInitiative child: %v", err)
	}
	if updated.Title != newTitle || updated.Description != newDesc || updated.ParentID != nil {
		t.Fatalf("updated child = %+v, want cleared parent and updated title/desc", updated)
	}

	// Now that `parent` has no children, it CAN be moved under `otherTop`.
	movedParent, err := s.UpdateInitiative(ctx, "acme", parent.ID, UpdateInitiativeParams{
		ParentID: &otherTop.ID,
	})
	if err != nil {
		t.Fatalf("move childless parent under otherTop: %v", err)
	}
	if movedParent.ParentID == nil || *movedParent.ParentID != otherTop.ID {
		t.Fatalf("movedParent.ParentID = %v, want %q", movedParent.ParentID, otherTop.ID)
	}

	// Tenant isolation on ListInitiatives and GetInitiative.
	acmeList, err := s.ListInitiatives(ctx, "acme")
	if err != nil {
		t.Fatalf("ListInitiatives acme: %v", err)
	}
	if len(acmeList) != 3 {
		t.Fatalf("acme initiatives count = %d, want 3", len(acmeList))
	}
	if _, err := s.GetInitiative(ctx, "acme", betaInit.ID); !errors.Is(err, ErrUnknownInitiative) {
		t.Fatalf("cross-tenant GetInitiative err = %v, want ErrUnknownInitiative", err)
	}
}

func TestBOOP551_GoalCRUDValidationCriteriaAndVerdictPreservation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}

	initAcme, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "acme",
		Title:    "Identity",
	})
	if err != nil {
		t.Fatalf("seed initiative: %v", err)
	}
	initBeta, err := s.CreateInitiative(ctx, CreateInitiativeParams{
		TenantID: "beta",
		Title:    "Beta Init",
	})
	if err != nil {
		t.Fatalf("seed beta initiative: %v", err)
	}

	// 1. Goal with zero criteria is explicitly allowed.
	emptyGoal, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID: "acme",
		Title:    "Explore cache strategy",
	})
	if err != nil {
		t.Fatalf("CreateGoal with 0 criteria: %v", err)
	}
	if emptyGoal.State != GoalStateDraft {
		t.Errorf("default state = %q, want %q", emptyGoal.State, GoalStateDraft)
	}
	if len(emptyGoal.Criteria) != 0 {
		t.Errorf("criteria len = %d, want 0", len(emptyGoal.Criteria))
	}

	// 2. Goal with initiative, deadline, why, and 2 criteria (one omitted threshold -> default 0.8).
	deadline := time.Date(2027, 2, 1, 18, 0, 0, 0, time.UTC)
	thCustom := 0.9
	goal, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID:     "acme",
		InitiativeID: &initAcme.ID,
		Title:        "Support SSO login",
		Why:          "Enterprise workspaces require SAML sign-in.",
		Deadline:     &deadline,
		Criteria: []GoalCriterionInput{
			{
				Dimension: CriterionDimensionTicketCompletion,
				Question:  "Does the change deliver what the ticket asked for?",
			},
			{
				Dimension: CriterionDimensionCodeCorrectness,
				Question:  "Is the change correct and safe to merge?",
				Threshold: &thCustom,
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateGoal with criteria: %v", err)
	}
	if len(goal.Criteria) != 2 {
		t.Fatalf("criteria len = %d, want 2", len(goal.Criteria))
	}
	if goal.Criteria[0].Threshold != CriterionThresholdDefault {
		t.Errorf("default threshold = %v, want %v", goal.Criteria[0].Threshold, CriterionThresholdDefault)
	}
	if goal.Criteria[1].Threshold != 0.9 {
		t.Errorf("custom threshold = %v, want 0.9", goal.Criteria[1].Threshold)
	}
	if goal.Deadline == nil || !goal.Deadline.Equal(deadline) {
		t.Errorf("deadline = %v, want %v", goal.Deadline, deadline)
	}

	// 3. Threshold validation rejects out-of-bounds values wrapping BOTH ErrInvalidGoal & ErrThresholdOutOfBounds.
	for _, bad := range []float64{0.49, 0.96, math.NaN(), math.Inf(1)} {
		b := bad
		_, err := s.CreateGoal(ctx, CreateGoalParams{
			TenantID: "acme",
			Title:    "Bad threshold",
			Criteria: []GoalCriterionInput{
				{
					Dimension: CriterionDimensionCodeCorrectness,
					Question:  "Valid question?",
					Threshold: &b,
				},
			},
		})
		if !errors.Is(err, ErrInvalidGoal) || !errors.Is(err, ErrThresholdOutOfBounds) {
			t.Errorf("threshold %v err = %v, want ErrInvalidGoal + ErrThresholdOutOfBounds", bad, err)
		}
	}

	// 4. Rejects duplicate dimensions, unknown dimensions, empty question, cross-tenant initiative, invalid state.
	if _, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID: "acme",
		Title:    "Duplicate dim",
		Criteria: []GoalCriterionInput{
			{Dimension: CriterionDimensionCodeCorrectness, Question: "Q1?"},
			{Dimension: CriterionDimensionCodeCorrectness, Question: "Q2?"},
		},
	}); !errors.Is(err, ErrInvalidGoal) {
		t.Errorf("duplicate dimension err = %v, want ErrInvalidGoal", err)
	}
	if _, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID: "acme",
		Title:    "Unknown dim",
		Criteria: []GoalCriterionInput{
			{Dimension: CriterionDimension("made-up"), Question: "Q1?"},
		},
	}); !errors.Is(err, ErrInvalidGoal) {
		t.Errorf("unknown dimension err = %v, want ErrInvalidGoal", err)
	}
	if _, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID: "acme",
		Title:    "Blank question",
		Criteria: []GoalCriterionInput{
			{Dimension: CriterionDimensionChangeClarity, Question: "   "},
		},
	}); !errors.Is(err, ErrInvalidGoal) {
		t.Errorf("blank question err = %v, want ErrInvalidGoal", err)
	}
	if _, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID:     "acme",
		InitiativeID: &initBeta.ID,
		Title:        "Cross-tenant init",
	}); !errors.Is(err, ErrInvalidGoal) {
		t.Errorf("cross-tenant initiative err = %v, want ErrInvalidGoal", err)
	}

	// 5. Seed a historical run + run_verdicts row, then edit and remove criteria on the goal.
	//    Verify the historical verdict is completely untouched and edited criterion keeps its ID.
	runID := "run-boop551-hist"
	if _, err := s.UpsertRun(ctx, Run{
		ID:        runID,
		TenantID:  "acme",
		Owner:     "acme",
		Repo:      "app",
		PRNumber:  12,
		CommitSHA: "abcdef123456",
		Status:    StatusSucceeded,
		StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID:   runID,
		Attempt: 1,
		Outcome: "met",
		TicketCompletion: DimensionVerdict{
			Met:       true,
			Score:     0.88,
			Threshold: 0.8,
			Source:    "jev",
			Reason:    "Original ticket check passed",
		},
		CodeCorrectness: DimensionVerdict{
			Met:       true,
			Score:     0.92,
			Threshold: 0.9,
			Source:    "jev",
			Reason:    "Original correctness check passed",
		},
	}); err != nil {
		t.Fatalf("seed run verdict: %v", err)
	}

	origCritID := goal.Criteria[0].ID
	newThreshold := 0.75
	activeState := GoalStateActive
	nextCriteria := []GoalCriterionInput{
		{
			Dimension: CriterionDimensionTicketCompletion,
			Question:  "Does the change deliver every acceptance item in the ticket?",
			Threshold: &newThreshold,
		},
		{
			Dimension: CriterionDimensionChangeClarity,
			Question:  "Can a reviewer follow the change without asking what it does?",
		},
	}
	updated, err := s.UpdateGoal(ctx, "acme", goal.ID, UpdateGoalParams{
		State:    &activeState,
		Criteria: &nextCriteria,
	})
	if err != nil {
		t.Fatalf("UpdateGoal: %v", err)
	}
	if updated.State != GoalStateActive {
		t.Errorf("updated state = %q, want %q", updated.State, GoalStateActive)
	}
	if len(updated.Criteria) != 2 {
		t.Fatalf("updated criteria len = %d, want 2", len(updated.Criteria))
	}
	if updated.Criteria[0].ID != origCritID {
		t.Errorf("edited criterion ID changed from %q to %q", origCritID, updated.Criteria[0].ID)
	}
	if updated.Criteria[0].Threshold != 0.75 {
		t.Errorf("edited threshold = %v, want 0.75", updated.Criteria[0].Threshold)
	}
	if updated.Criteria[1].Dimension != CriterionDimensionChangeClarity {
		t.Errorf("added criterion dimension = %q, want %q", updated.Criteria[1].Dimension, CriterionDimensionChangeClarity)
	}

	// Historical run_verdicts row MUST stay intact.
	verdict, err := s.GetRunVerdict(ctx, runID, 1)
	if err != nil {
		t.Fatalf("GetRunVerdict: %v", err)
	}
	if verdict.TicketCompletion.Threshold != 0.8 || verdict.TicketCompletion.Reason != "Original ticket check passed" {
		t.Errorf("historical verdict mutated: %+v", verdict.TicketCompletion)
	}
	if verdict.CodeCorrectness.Threshold != 0.9 || !verdict.CodeCorrectness.Met {
		t.Errorf("removed criterion mutated historical verdict: %+v", verdict.CodeCorrectness)
	}

	// 6. Cross-tenant isolation.
	if _, err := s.GetGoal(ctx, "beta", goal.ID); !errors.Is(err, ErrUnknownGoal) {
		t.Errorf("cross-tenant GetGoal err = %v, want ErrUnknownGoal", err)
	}
	betaGoals, err := s.ListGoals(ctx, "beta")
	if err != nil {
		t.Fatalf("ListGoals beta: %v", err)
	}
	if len(betaGoals) != 0 {
		t.Errorf("beta goals len = %d, want 0", len(betaGoals))
	}

	// 7. Tenant deletion cascades cleanly through initiatives, goals, and goal_criteria.
	if _, err := s.DB().ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("DELETE FROM tenants acme: %v", err)
	}
	for _, table := range []string{"initiatives", "goals", "goal_criteria"} {
		var count int
		if err := s.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM `+table+` WHERE tenant_id = $1`, "acme").Scan(&count); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		if count != 0 {
			t.Errorf("%s rows remaining after tenant delete = %d, want 0", table, count)
		}
	}
}
