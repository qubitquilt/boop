package store

// BOOP-573 (#1083): coding-run outcomes recorded against a plan.
//
// A coding run reports its outcome once, after its ship stage (or
// after a failed gate): the cost it spent is added to the plan's
// accumulated coding cost, and when the run opened a pull request the
// plan item records the PR coordinates and a plan_item_has_pr edge row
// links the item to the pull request. The cost-cap check at dispatch
// reads the same accumulated column (PlanCostState), so recording and
// enforcement cannot drift apart.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

// ErrUnknownPlanItem is returned when a coding outcome names a plan
// item that does not belong to the named plan and tenant.
var ErrUnknownPlanItem = errors.New("store: unknown plan item")

// CodingOutcomeParams carries one coding run's reported outcome.
type CodingOutcomeParams struct {
	TenantID string
	PlanID   string
	ItemID   string
	// Owner and Repo locate the pull request for the edge row's PR
	// reference. Required when PRNumber is positive.
	Owner string
	Repo  string
	// PRNumber and PRURL record the opened pull request. Zero means
	// the run opened no pull request (a failed gate); the cost is
	// still recorded.
	PRNumber int
	PRURL    string
	// CostUSD is the coding run's recorded cost. Zero is allowed; a
	// negative or non-finite cost is refused.
	CostUSD float64
}

func validateCodingOutcomeParams(p CodingOutcomeParams) error {
	if strings.TrimSpace(p.TenantID) == "" {
		return fmt.Errorf("%w: empty tenant_id", ErrInvalidPlan)
	}
	if strings.TrimSpace(p.PlanID) == "" {
		return fmt.Errorf("%w: empty plan_id", ErrInvalidPlan)
	}
	if strings.TrimSpace(p.ItemID) == "" {
		return fmt.Errorf("%w: empty plan_item_id", ErrInvalidPlan)
	}
	if p.PRNumber < 0 {
		return fmt.Errorf("%w: negative pr_number", ErrInvalidPlan)
	}
	if p.PRNumber > 0 && FormatPRRef(p.Owner, p.Repo, p.PRNumber) == "" {
		return fmt.Errorf("%w: invalid pull request coordinates (%q/%q#%d)", ErrInvalidPlan, p.Owner, p.Repo, p.PRNumber)
	}
	if p.CostUSD < 0 || math.IsNaN(p.CostUSD) || math.IsInf(p.CostUSD, 0) {
		return fmt.Errorf("%w: invalid cost_usd %v", ErrInvalidPlan, p.CostUSD)
	}
	return nil
}

// RecordCodingOutcome records one coding run's outcome against its
// plan in a single transaction: the plan's accumulated coding cost
// grows by CostUSD, and when the run opened a pull request the plan
// item stores its coordinates, moves to in_review, and gains a
// plan_item_has_pr edge row. Recording is idempotent at the edge
// level (the edges unique tuple), so a runner retry of the same
// outcome does not duplicate the link; the cost addition is a
// deliberate append — the runner reports each run's cost once.
func (s *Store) RecordCodingOutcome(ctx context.Context, p CodingOutcomeParams) (Plan, error) {
	if err := validateCodingOutcomeParams(p); err != nil {
		return Plan{}, err
	}
	now := time.Now().UTC().Truncate(time.Microsecond)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Plan{}, fmt.Errorf("store: record coding outcome begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var runID string
	err = tx.QueryRowContext(ctx, `
		SELECT run_id FROM plans WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, p.PlanID, p.TenantID).Scan(&runID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownPlan
		}
		return Plan{}, fmt.Errorf("store: record coding outcome lock plan: %w", err)
	}

	var itemID string
	err = tx.QueryRowContext(ctx, `
		SELECT id FROM plan_items
		WHERE id = $1 AND plan_id = $2 AND tenant_id = $3 FOR UPDATE
	`, p.ItemID, p.PlanID, p.TenantID).Scan(&itemID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, fmt.Errorf("%w: %q in plan %q", ErrUnknownPlanItem, p.ItemID, p.PlanID)
		}
		return Plan{}, fmt.Errorf("store: record coding outcome lock item: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE plans
		SET coding_cost_usd = coding_cost_usd + $3, updated_at = $4
		WHERE id = $1 AND tenant_id = $2
	`, p.PlanID, p.TenantID, p.CostUSD, now); err != nil {
		return Plan{}, fmt.Errorf("store: record coding outcome add cost: %w", err)
	}

	if p.PRNumber > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE plan_items
			SET pr_number = $4, pr_url = $5, state = $6, updated_at = $7
			WHERE id = $1 AND plan_id = $2 AND tenant_id = $3
		`, p.ItemID, p.PlanID, p.TenantID, p.PRNumber, strings.TrimSpace(p.PRURL), string(PlanItemStateInReview), now); err != nil {
			return Plan{}, fmt.Errorf("store: record coding outcome update item: %w", err)
		}
		prRef := FormatPRRef(p.Owner, p.Repo, p.PRNumber)
		if err := insertEdgeTx(ctx, tx, InsertEdgeParams{
			TenantID: p.TenantID,
			FromType: EdgeNodePlanItem,
			FromRef:  p.ItemID,
			ToType:   EdgeNodePR,
			ToRef:    prRef,
			Kind:     EdgeKindPlanItemHasPR,
		}); err != nil {
			return Plan{}, fmt.Errorf("store: record coding outcome insert edge: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return Plan{}, fmt.Errorf("store: record coding outcome commit: %w", err)
	}
	return s.GetPlanByRunID(ctx, runID)
}

// PlanCostState returns the plan's accumulated coding cost and its
// cap (nil when unset) for the dispatch-time cost-cap check. found is
// false when no plan carries the id for the tenant.
func (s *Store) PlanCostState(ctx context.Context, tenantID, planID string) (recorded float64, capUSD *float64, found bool, err error) {
	var (
		recordedCost    float64
		capValue        sql.NullFloat64
	)
	err = s.db.QueryRowContext(ctx, `
		SELECT coding_cost_usd, cost_cap_usd FROM plans
		WHERE id = $1 AND tenant_id = $2
	`, planID, tenantID).Scan(&recordedCost, &capValue)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil, false, nil
		}
		return 0, nil, false, fmt.Errorf("store: plan cost state: %w", err)
	}
	if capValue.Valid {
		v := capValue.Float64
		capUSD = &v
	}
	return recordedCost, capUSD, true, nil
}
