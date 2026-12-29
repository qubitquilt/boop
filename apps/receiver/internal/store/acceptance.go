package store

// BOOP-556 (#1066): tenant-readable acceptance results.
//
// The runner's durable two-dimension review verdict (BOOP-534) is the
// authority for a review's answers, confidences, and evidence. This
// package projects those rows onto the closed criterion vocabulary,
// using the goal's criterion wording and thresholds when a run belongs
// to a planned goal and the platform defaults otherwise. It never
// invents a measurement for an unscored criterion: unmeasured is not met.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// AcceptanceResult is one criterion's answer on one review.
type AcceptanceResult struct {
	RunID      string             `json:"run_id"`
	Attempt    int                `json:"attempt"`
	Dimension  CriterionDimension `json:"dimension"`
	Question   string             `json:"question"`
	Threshold  float64            `json:"threshold"`
	Answer     string             `json:"answer"`
	Confidence *float64           `json:"confidence,omitempty"`
	Met        bool               `json:"met"`
	Evidence   []string           `json:"evidence"`
	Source     string             `json:"source,omitempty"`
	RecordedAt time.Time          `json:"recorded_at"`
}

// The platform's default wording for the two verdict-scored dimensions,
// mirroring the goal form's defaults (apps/web-tenant/src/lib/goals.ts)
// and docs/design/styleguide.md §7.4.
var defaultCriterionQuestions = map[CriterionDimension]string{
	CriterionDimensionTicketCompletion: "Does the change deliver what the ticket asked for?",
	CriterionDimensionCodeCorrectness:  "Is the change correct and safe to merge?",
}

func defaultCriterionQuestion(dimension CriterionDimension) string {
	if q, ok := defaultCriterionQuestions[dimension]; ok {
		return q
	}
	return string(dimension)
}

// unmeasuredAcceptanceResult is one goal criterion with no verdict behind it.
func unmeasuredAcceptanceResult(runID string, criterion GoalCriterion) AcceptanceResult {
	return AcceptanceResult{
		RunID:     runID,
		Dimension: criterion.Dimension,
		Question:  criterion.Question,
		Threshold: criterion.Threshold,
		Answer:    "Not measured",
		Evidence:  []string{},
	}
}

// acceptanceResultForDimension projects one dimension of a durable verdict.
// The question and threshold come from the goal's criterion when known,
// otherwise from the platform defaults. `met` is derived solely from the
// measured confidence against the criterion's threshold, matching the
// console's acceptanceOutcome and docs/receiver.md. `answer` carries the
// verdict's reason; `evidence` carries the missing findings that decided
// it, without repeating the answer.
func acceptanceResultForDimension(
	v RunVerdict,
	dimension CriterionDimension,
	question string,
	threshold float64,
	d DimensionVerdict,
) AcceptanceResult {
	confidence := d.Score
	evidence := append([]string{}, v.Missing...)
	if evidence == nil {
		evidence = []string{}
	}
	return AcceptanceResult{
		RunID:      v.RunID,
		Attempt:    v.Attempt,
		Dimension:  dimension,
		Question:   question,
		Threshold:  threshold,
		Answer:     d.Reason,
		Confidence: &confidence,
		Met:        confidence >= threshold,
		Evidence:   evidence,
		Source:     d.Source,
		RecordedAt: v.RecordedAt,
	}
}

// acceptanceResultsForVerdict builds both verdict-scored acceptance
// results, applying the goal criterion's wording and threshold when the
// caller supplies them.
func acceptanceResultsForVerdict(v RunVerdict, criteria []GoalCriterion) []AcceptanceResult {
	byDimension := make(map[CriterionDimension]GoalCriterion, len(criteria))
	for _, c := range criteria {
		byDimension[c.Dimension] = c
	}
	resultFor := func(dimension CriterionDimension, d DimensionVerdict) AcceptanceResult {
		question := defaultCriterionQuestion(dimension)
		threshold := CriterionThresholdDefault
		if c, ok := byDimension[dimension]; ok {
			question = c.Question
			threshold = c.Threshold
		}
		return acceptanceResultForDimension(v, dimension, question, threshold, d)
	}
	return []AcceptanceResult{
		resultFor(CriterionDimensionTicketCompletion, v.TicketCompletion),
		resultFor(CriterionDimensionCodeCorrectness, v.CodeCorrectness),
	}
}

// criteriaForRunPR resolves the goal criteria that measure a run's PR,
// when the PR belongs to a plan item. Ordinary PRs have no goal criteria
// and use the platform defaults.
func (s *Store) criteriaForRunPR(ctx context.Context, tenantID, owner, repo string, prNumber int) ([]GoalCriterion, error) {
	item, err := s.PlanItemByPRRef(ctx, tenantID, FormatPRRef(owner, repo, prNumber))
	if err != nil {
		if errors.Is(err, ErrUnknownPlanItem) {
			return nil, nil
		}
		return nil, err
	}
	plan, err := s.GetPlanByID(ctx, tenantID, item.PlanID)
	if err != nil {
		if errors.Is(err, ErrUnknownPlan) {
			return nil, nil
		}
		return nil, err
	}
	goal, err := s.GetGoal(ctx, tenantID, plan.GoalID)
	if err != nil {
		if errors.Is(err, ErrUnknownGoal) {
			return nil, nil
		}
		return nil, err
	}
	return goal.Criteria, nil
}

// AcceptanceResultsForRun returns the acceptance results of a run's
// latest verdict. A run with no verdict returns ErrUnknownRunVerdict;
// an unknown or cross-tenant run returns ErrUnknownRun.
func (s *Store) AcceptanceResultsForRun(ctx context.Context, tenantID, runID string) ([]AcceptanceResult, error) {
	run, err := s.GetRun(ctx, runID)
	if err != nil {
		return nil, err
	}
	if run.TenantID != tenantID {
		return nil, ErrUnknownRun
	}
	v, err := s.GetLatestRunVerdict(ctx, runID)
	if err != nil {
		return nil, err
	}
	criteria, err := s.criteriaForRunPR(ctx, tenantID, run.Owner, run.Repo, run.PRNumber)
	if err != nil {
		return nil, fmt.Errorf("store: acceptance results criteria for run: %w", err)
	}
	return acceptanceResultsForVerdict(v, criteria), nil
}

// AcceptanceResultsForPR returns the acceptance results of the newest
// recorded review verdict on a pull request. An in-flight review run
// without a verdict does not hide an earlier verdict; ErrUnknownRunVerdict
// means no review verdict has been recorded on this PR at all.
func (s *Store) AcceptanceResultsForPR(ctx context.Context, tenantID, owner, repo string, prNumber int) ([]AcceptanceResult, error) {
	var runID string
	err := s.db.QueryRowContext(ctx, `
		SELECT r.id
		FROM runs r
		JOIN run_verdicts rv ON rv.run_id = r.id
		WHERE r.tenant_id = $1 AND r.owner = $2 AND r.repo = $3 AND r.pr_number = $4
			AND r.facet = $5
		ORDER BY rv.recorded_at DESC, r.created_at DESC, r.id DESC, rv.attempt DESC
		LIMIT 1
	`, tenantID, owner, repo, prNumber, ProfileReview).Scan(&runID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrUnknownRunVerdict
		}
		return nil, fmt.Errorf("store: acceptance results for pr: %w", err)
	}
	return s.AcceptanceResultsForRun(ctx, tenantID, runID)
}

// AcceptanceResultsForGoal returns the latest acceptance result for each
// of a goal's criteria, in criterion order. Verdicts reach the goal
// through its plans' items and their linked pull requests. A criterion
// with no verdict is returned unmeasured, never as met.
func (s *Store) AcceptanceResultsForGoal(ctx context.Context, tenantID, goalID string) ([]AcceptanceResult, error) {
	goal, err := s.GetGoal(ctx, tenantID, goalID)
	if err != nil {
		return nil, err
	}
	// Project through the shared run-verdict column list so a reorder in
	// verdicts.go cannot silently mis-scan these rows.
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+runVerdictSelectColumns+`
		FROM (
			SELECT rv.*
			FROM plans p
			JOIN plan_items pi ON pi.plan_id = p.id AND pi.tenant_id = p.tenant_id
			JOIN edges e ON e.from_type = 'plan_item'
				AND e.from_ref = pi.id
				AND e.to_type = 'pr'
				AND e.kind = 'plan_item_has_pr'
				AND e.tenant_id = p.tenant_id
			JOIN runs r ON r.tenant_id = p.tenant_id
				AND r.owner || '/' || r.repo || '#' || r.pr_number::text = e.to_ref
			JOIN run_verdicts rv ON rv.run_id = r.id
			WHERE p.tenant_id = $1 AND p.goal_id = $2
			ORDER BY rv.recorded_at DESC, rv.run_id DESC, rv.attempt DESC
			LIMIT 200
		) AS latest
	`, tenantID, goalID)
	if err != nil {
		return nil, fmt.Errorf("store: acceptance results for goal: %w", err)
	}
	defer rows.Close()

	latest := make(map[CriterionDimension]AcceptanceResult, len(goal.Criteria))
	for rows.Next() {
		v, err := scanRunVerdict(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan goal acceptance verdict: %w", err)
		}
		for _, result := range acceptanceResultsForVerdict(v, goal.Criteria) {
			if _, seen := latest[result.Dimension]; !seen {
				latest[result.Dimension] = result
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: goal acceptance verdict rows: %w", err)
	}

	out := make([]AcceptanceResult, 0, len(goal.Criteria))
	for _, c := range goal.Criteria {
		if result, ok := latest[c.Dimension]; ok {
			out = append(out, result)
		} else {
			out = append(out, unmeasuredAcceptanceResult("", c))
		}
	}
	return out, nil
}
