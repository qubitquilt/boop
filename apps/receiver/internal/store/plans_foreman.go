package store

// BOOP-574 (#1084): coding-foreman plan lifecycle on the receiver.
//
// The tenant approves the grouped plan once (ApprovePlan: ready ->
// approved, recording actor and time) before the foreman dispatches
// any coder; the dispatch-time check reads PlanApprovalState and
// refuses fail-closed without it (trust envelope decision 3). The
// foreman workflow moves the plan approved -> in_flight -> completed
// via SetPlanStatus; a branch-protection refusal moves it to halted
// inside RecordMerge (merges.go, decision 2). PlanItemByPRRef and
// LatestReviewRunForPR back the verdict wake-up and the foreman's
// merge assessment.
import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrPlanNotAwaitingApproval is returned when an approval names a plan
// that is not in the ready state: only a freshly recorded plan can be
// approved, and approving twice or approving a halted plan is refused
// the same way confirming a non-proposed theme is.
var ErrPlanNotAwaitingApproval = errors.New("store: plan is not awaiting approval")

// GetPlanByID returns the durable plan with the given id in the given
// tenant, hydrated with its theme groups and items, or ErrUnknownPlan.
func (s *Store) GetPlanByID(ctx context.Context, tenantID, planID string) (Plan, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(planID) == "" {
		return Plan{}, ErrUnknownPlan
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+planSelectColumns+`
		FROM plans
		WHERE id = $1 AND tenant_id = $2
	`, planID, tenantID)
	plan, err := scanPlan(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownPlan
		}
		return Plan{}, fmt.Errorf("store: get plan by id: %w", err)
	}
	return s.hydratePlan(ctx, plan)
}

// ApprovePlan records the tenant's approval of a ready plan: the
// ready -> approved transition with the approving actor and the time.
// Any other starting status is refused with
// ErrPlanNotAwaitingApproval; an unknown plan (or another tenant's)
// is ErrUnknownPlan.
func (s *Store) ApprovePlan(ctx context.Context, tenantID, planID, actor string) (Plan, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(planID) == "" {
		return Plan{}, ErrUnknownPlan
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Plan{}, fmt.Errorf("store: approve plan begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	var status string
	err = tx.QueryRowContext(ctx, `
		SELECT status FROM plans WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, planID, tenantID).Scan(&status)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownPlan
		}
		return Plan{}, fmt.Errorf("store: approve plan lock: %w", err)
	}
	if PlanStatus(status) != PlanStatusReady {
		return Plan{}, fmt.Errorf("%w: plan %q is %q", ErrPlanNotAwaitingApproval, planID, status)
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE plans
		SET status = $3, approved_at = $4, approved_by = $5, updated_at = $4
		WHERE id = $1 AND tenant_id = $2
	`, planID, tenantID, string(PlanStatusApproved), now, strings.TrimSpace(actor)); err != nil {
		return Plan{}, fmt.Errorf("store: approve plan update: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return Plan{}, fmt.Errorf("store: approve plan commit: %w", err)
	}
	return s.GetPlanByID(ctx, tenantID, planID)
}

// SetPlanStatus moves a plan to the given lifecycle status after
// validating it against the closed vocabulary. Callers own the
// transition rules (the foreman workflow's approved -> in_flight ->
// completed); this setter refuses unknown statuses and unknown plans.
func (s *Store) SetPlanStatus(ctx context.Context, tenantID, planID string, status PlanStatus) error {
	if !ValidPlanStatus(status) {
		return fmt.Errorf("%w: invalid status %q", ErrInvalidPlan, status)
	}
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(planID) == "" {
		return ErrUnknownPlan
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	res, err := s.db.ExecContext(ctx, `
		UPDATE plans SET status = $3, updated_at = $4
		WHERE id = $1 AND tenant_id = $2
	`, planID, tenantID, string(status), now)
	if err != nil {
		return fmt.Errorf("store: set plan status: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: set plan status rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPlan
	}
	return nil
}

// PlanApprovalState reports a plan's lifecycle status for the
// dispatch-time approval check. found is false when no plan with the
// id exists in the tenant; the caller fails closed on it.
func (s *Store) PlanApprovalState(ctx context.Context, tenantID, planID string) (status string, found bool, err error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(planID) == "" {
		return "", false, nil
	}
	err = s.db.QueryRowContext(ctx, `
		SELECT status FROM plans WHERE id = $1 AND tenant_id = $2
	`, planID, tenantID).Scan(&status)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("store: plan approval state: %w", err)
	}
	return status, true, nil
}

// PlanItemByPRRef returns the plan item linked to a pull request by a
// plan_item_has_pr edge (BOOP-574: the review-verdict wake-up finds
// the foreman plan a verdict belongs to through it).
func (s *Store) PlanItemByPRRef(ctx context.Context, tenantID, prRef string) (PlanItem, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(prRef) == "" {
		return PlanItem{}, ErrUnknownPlanItem
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT plan_items.id, plan_items.plan_id, plan_items.tenant_id,
			plan_items.theme_id, plan_items.ticket_id, plan_items.title,
			plan_items.branch, plan_items.pr_number, plan_items.pr_url,
			plan_items.scope, plan_items.definition_of_done, plan_items.state,
			plan_items.position, plan_items.created_at, plan_items.updated_at
		FROM plan_items
		JOIN edges ON edges.from_type = 'plan_item'
			AND edges.from_ref = plan_items.id
			AND edges.to_type = 'pr'
			AND edges.to_ref = $2
			AND edges.kind = 'plan_item_has_pr'
		WHERE plan_items.tenant_id = $1 AND edges.tenant_id = $1
		ORDER BY edges.created_at DESC, edges.id DESC
		LIMIT 1
	`, tenantID, prRef)
	item, err := scanPlanItem(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PlanItem{}, ErrUnknownPlanItem
		}
		return PlanItem{}, fmt.Errorf("store: plan item by pr ref: %w", err)
	}
	return item, nil
}

// LatestReviewRunForPR returns the most recent run under the review
// profile for a pull request: the run whose verdict the foreman's
// merge assessment reads, and whose commit SHA is the reviewed head.
func (s *Store) LatestReviewRunForPR(ctx context.Context, tenantID, owner, repo string, prNumber int) (Run, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+runSelectColumns+`
		FROM runs
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
			AND facet = $5
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`, tenantID, owner, repo, prNumber, ProfileReview)
	r, err := scanRun(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Run{}, ErrUnknownRun
		}
		return Run{}, fmt.Errorf("store: latest review run for pr: %w", err)
	}
	return r, nil
}
