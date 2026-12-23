package store

// BOOP-551 (#1061): initiatives, goals, and per-goal acceptance criteria.
//
// An initiative groups goals and supports at most one level of nesting
// (a top-level initiative may have children, and a child cannot be a parent).
//
// A goal carries tenant-controlled state (draft, active, blocked, met,
// abandoned) and zero or more acceptance criteria. Each criterion binds one
// platform-fixed dimension (unique per goal, per ADR-WORKFLOW-B-04 §5) to a
// tenant-editable question and a threshold within [0.5, 0.95].
//
// Editing or removing a goal's criteria updates only goal_criteria rows;
// historical run_verdicts rows are never mutated.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// GoalState is the closed tenant-controlled vocabulary for a goal's state.
type GoalState string

const (
	GoalStateDraft     GoalState = "draft"
	GoalStateActive    GoalState = "active"
	GoalStateBlocked   GoalState = "blocked"
	GoalStateMet       GoalState = "met"
	GoalStateAbandoned GoalState = "abandoned"
)

// GoalStates lists every valid goal state in canonical display order.
var GoalStates = []GoalState{
	GoalStateDraft,
	GoalStateActive,
	GoalStateBlocked,
	GoalStateMet,
	GoalStateAbandoned,
}

// ValidGoalState reports whether s is in the closed goal state vocabulary.
func ValidGoalState(s GoalState) bool {
	switch s {
	case GoalStateDraft, GoalStateActive, GoalStateBlocked, GoalStateMet, GoalStateAbandoned:
		return true
	}
	return false
}

// CriterionDimension is the closed platform-fixed vocabulary for criterion
// evaluation dimensions. Must stay in step with
// apps/runner/src/lib/decisions/criteria.ts and docs/design/styleguide.md §7.4.
type CriterionDimension string

const (
	CriterionDimensionTicketCompletion CriterionDimension = "ticket-completion"
	CriterionDimensionCodeCorrectness  CriterionDimension = "code-correctness"
	CriterionDimensionChangeClarity    CriterionDimension = "change-clarity"
	CriterionDimensionContextReadiness CriterionDimension = "context-readiness"
	CriterionDimensionReviewCoverage   CriterionDimension = "review-coverage"
	CriterionDimensionFindingSeverity  CriterionDimension = "finding-severity"
)

// CriterionDimensions lists the closed platform-fixed criterion dimensions in
// canonical order. Checked by a drift test against the runner and styleguide.
var CriterionDimensions = []CriterionDimension{
	CriterionDimensionTicketCompletion,
	CriterionDimensionCodeCorrectness,
	CriterionDimensionChangeClarity,
	CriterionDimensionContextReadiness,
	CriterionDimensionReviewCoverage,
	CriterionDimensionFindingSeverity,
}

// ValidCriterionDimension reports whether d is one of the 6 closed dimensions.
func ValidCriterionDimension(d CriterionDimension) bool {
	switch d {
	case CriterionDimensionTicketCompletion,
		CriterionDimensionCodeCorrectness,
		CriterionDimensionChangeClarity,
		CriterionDimensionContextReadiness,
		CriterionDimensionReviewCoverage,
		CriterionDimensionFindingSeverity:
		return true
	}
	return false
}

// Sentinel errors for initiatives and goals.
var (
	ErrUnknownInitiative         = errors.New("store: unknown initiative")
	ErrInvalidInitiative         = errors.New("store: invalid initiative")
	ErrInitiativeNestingExceeded = errors.New("store: initiative nesting exceeded")
	ErrUnknownGoal               = errors.New("store: unknown goal")
	ErrInvalidGoal               = errors.New("store: invalid goal")
)

// Initiative is one row in the initiatives table.
type Initiative struct {
	ID          string
	TenantID    string
	ParentID    *string
	Title       string
	Description string
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// CreateInitiativeParams carries inputs for CreateInitiative.
type CreateInitiativeParams struct {
	ID          string
	TenantID    string
	ParentID    *string
	Title       string
	Description string
}

// UpdateInitiativeParams carries partial update inputs for UpdateInitiative.
type UpdateInitiativeParams struct {
	Title       *string
	Description *string
	ParentID    *string
	ClearParent bool
}

// GoalCriterion is one row in the goal_criteria table.
type GoalCriterion struct {
	ID        string
	GoalID    string
	TenantID  string
	Dimension CriterionDimension
	Question  string
	Threshold float64
	Position  int
	CreatedAt time.Time
	UpdatedAt time.Time
}

// GoalCriterionInput carries one criterion definition on goal create/update.
type GoalCriterionInput struct {
	Dimension CriterionDimension
	Question  string
	Threshold *float64
}

// Goal is one row in the goals table with its ordered acceptance criteria.
type Goal struct {
	ID           string
	TenantID     string
	InitiativeID *string
	Title        string
	Why          string
	Deadline     *time.Time
	State        GoalState
	Criteria     []GoalCriterion
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// CreateGoalParams carries inputs for CreateGoal.
type CreateGoalParams struct {
	ID           string
	TenantID     string
	InitiativeID *string
	Title        string
	Why          string
	Deadline     *time.Time
	State        GoalState
	Criteria     []GoalCriterionInput
}

// UpdateGoalParams carries partial update inputs for UpdateGoal.
// When Criteria is nil, existing criteria are left untouched. When Criteria is
// non-nil (including an empty slice), the goal's criteria are atomically
// replaced inside a transaction without mutating historical run_verdicts.
type UpdateGoalParams struct {
	Title           *string
	Why             *string
	InitiativeID    *string
	ClearInitiative bool
	Deadline        *time.Time
	ClearDeadline   bool
	State           *GoalState
	Criteria        *[]GoalCriterionInput
}

const initiativeSelectColumns = `id, tenant_id, parent_id, title, description, created_at, updated_at`
const goalSelectColumns = `id, tenant_id, initiative_id, title, why, deadline, state, created_at, updated_at`
const goalCriterionSelectColumns = `id, goal_id, tenant_id, dimension, question, threshold, position, created_at, updated_at`

func scanInitiative(sc rowScanner) (Initiative, error) {
	var (
		init      Initiative
		parentID  sql.NullString
		createdAt time.Time
		updatedAt time.Time
	)
	if err := sc.Scan(
		&init.ID, &init.TenantID, &parentID, &init.Title, &init.Description,
		&createdAt, &updatedAt,
	); err != nil {
		return Initiative{}, err
	}
	if parentID.Valid {
		v := parentID.String
		init.ParentID = &v
	}
	init.CreatedAt = createdAt.UTC()
	init.UpdatedAt = updatedAt.UTC()
	return init, nil
}

func scanGoal(sc rowScanner) (Goal, error) {
	var (
		g            Goal
		initiativeID sql.NullString
		deadline     sql.NullTime
		state        string
		createdAt    time.Time
		updatedAt    time.Time
	)
	if err := sc.Scan(
		&g.ID, &g.TenantID, &initiativeID, &g.Title, &g.Why, &deadline, &state,
		&createdAt, &updatedAt,
	); err != nil {
		return Goal{}, err
	}
	if initiativeID.Valid {
		v := initiativeID.String
		g.InitiativeID = &v
	}
	if deadline.Valid {
		t := deadline.Time.UTC()
		g.Deadline = &t
	}
	g.State = GoalState(state)
	g.Criteria = make([]GoalCriterion, 0)
	g.CreatedAt = createdAt.UTC()
	g.UpdatedAt = updatedAt.UTC()
	return g, nil
}

func scanGoalCriterion(sc rowScanner) (GoalCriterion, error) {
	var (
		c         GoalCriterion
		dimension string
		createdAt time.Time
		updatedAt time.Time
	)
	if err := sc.Scan(
		&c.ID, &c.GoalID, &c.TenantID, &dimension, &c.Question, &c.Threshold,
		&c.Position, &createdAt, &updatedAt,
	); err != nil {
		return GoalCriterion{}, err
	}
	c.Dimension = CriterionDimension(dimension)
	c.CreatedAt = createdAt.UTC()
	c.UpdatedAt = updatedAt.UTC()
	return c, nil
}

type validatedCriterion struct {
	Dimension CriterionDimension
	Question  string
	Threshold float64
	Position  int
}

func validateGoalCriteria(inputs []GoalCriterionInput) ([]validatedCriterion, error) {
	out := make([]validatedCriterion, 0, len(inputs))
	seen := make(map[CriterionDimension]struct{}, len(inputs))
	for i, c := range inputs {
		if !ValidCriterionDimension(c.Dimension) {
			return nil, fmt.Errorf("%w: unknown criterion dimension %q", ErrInvalidGoal, c.Dimension)
		}
		if _, dup := seen[c.Dimension]; dup {
			return nil, fmt.Errorf("%w: duplicate criterion dimension %q; each goal allows at most one criterion per dimension", ErrInvalidGoal, c.Dimension)
		}
		seen[c.Dimension] = struct{}{}
		q := strings.TrimSpace(c.Question)
		if q == "" {
			return nil, fmt.Errorf("%w: criterion %q question is required", ErrInvalidGoal, c.Dimension)
		}
		th := CriterionThresholdDefault
		if c.Threshold != nil {
			th = *c.Threshold
		}
		if err := ValidateCriterionThreshold(th); err != nil {
			return nil, fmt.Errorf("%w: criterion %q: %w", ErrInvalidGoal, c.Dimension, err)
		}
		out = append(out, validatedCriterion{
			Dimension: c.Dimension,
			Question:  q,
			Threshold: th,
			Position:  i,
		})
	}
	return out, nil
}

func validateInitiativeParentTx(ctx context.Context, tx *sql.Tx, tenantID, selfID, parentID string) error {
	if selfID != "" && parentID == selfID {
		return fmt.Errorf("%w: an initiative cannot be its own parent", ErrInvalidInitiative)
	}
	var grandParent sql.NullString
	err := tx.QueryRowContext(ctx, `
		SELECT parent_id
		FROM initiatives
		WHERE tenant_id = $1 AND id = $2
		FOR SHARE
	`, tenantID, parentID).Scan(&grandParent)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: parent initiative %q not found", ErrInvalidInitiative, parentID)
		}
		return fmt.Errorf("store: lookup parent initiative: %w", err)
	}
	if grandParent.Valid && grandParent.String != "" {
		return fmt.Errorf("%w: one level of nesting is allowed; initiative %q already has a parent", ErrInitiativeNestingExceeded, parentID)
	}
	return nil
}

// CreateInitiative inserts a new tenant-scoped initiative, enforcing at most
// one level of nesting.
func (s *Store) CreateInitiative(ctx context.Context, p CreateInitiativeParams) (Initiative, error) {
	if strings.TrimSpace(p.TenantID) == "" {
		return Initiative{}, fmt.Errorf("%w: empty tenant_id", ErrInvalidInitiative)
	}
	title := strings.TrimSpace(p.Title)
	if title == "" {
		return Initiative{}, fmt.Errorf("%w: title is required", ErrInvalidInitiative)
	}
	id := strings.TrimSpace(p.ID)
	if id == "" {
		id = uuid.NewString()
	}
	var parentID *string
	if p.ParentID != nil {
		trimmed := strings.TrimSpace(*p.ParentID)
		if trimmed != "" {
			parentID = &trimmed
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Initiative{}, fmt.Errorf("store: create initiative begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if parentID != nil {
		if err := validateInitiativeParentTx(ctx, tx, p.TenantID, id, *parentID); err != nil {
			return Initiative{}, err
		}
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	row := tx.QueryRowContext(ctx, `
		INSERT INTO initiatives (
			id, tenant_id, parent_id, title, description, created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7)
		RETURNING `+initiativeSelectColumns,
		id, p.TenantID, nullNonEmptyStringPtr(parentID), title, strings.TrimSpace(p.Description), now, now,
	)
	out, err := scanInitiative(row)
	if err != nil {
		return Initiative{}, fmt.Errorf("store: insert initiative: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return Initiative{}, fmt.Errorf("store: create initiative commit: %w", err)
	}
	return out, nil
}

// ListInitiatives returns all initiatives for tenantID ordered newest-first.
func (s *Store) ListInitiatives(ctx context.Context, tenantID string) ([]Initiative, error) {
	if strings.TrimSpace(tenantID) == "" {
		return nil, fmt.Errorf("%w: empty tenant_id", ErrInvalidInitiative)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+initiativeSelectColumns+`
		FROM initiatives
		WHERE tenant_id = $1
		ORDER BY created_at DESC, id DESC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list initiatives: %w", err)
	}
	defer rows.Close()

	out := make([]Initiative, 0)
	for rows.Next() {
		init, err := scanInitiative(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan initiative: %w", err)
		}
		out = append(out, init)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list initiatives rows: %w", err)
	}
	return out, nil
}

// GetInitiative returns the initiative matching (tenantID, id), or ErrUnknownInitiative.
func (s *Store) GetInitiative(ctx context.Context, tenantID, id string) (Initiative, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(id) == "" {
		return Initiative{}, ErrUnknownInitiative
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+initiativeSelectColumns+`
		FROM initiatives
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, id)
	out, err := scanInitiative(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Initiative{}, ErrUnknownInitiative
		}
		return Initiative{}, fmt.Errorf("store: get initiative: %w", err)
	}
	return out, nil
}

// UpdateInitiative updates an initiative's title, description, or parent while
// enforcing the 1-level nesting invariant (a child cannot become a parent, and
// an initiative that already has children cannot be placed under a parent).
func (s *Store) UpdateInitiative(ctx context.Context, tenantID, id string, p UpdateInitiativeParams) (Initiative, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(id) == "" {
		return Initiative{}, ErrUnknownInitiative
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Initiative{}, fmt.Errorf("store: update initiative begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `
		SELECT `+initiativeSelectColumns+`
		FROM initiatives
		WHERE tenant_id = $1 AND id = $2
		FOR UPDATE
	`, tenantID, id)
	existing, err := scanInitiative(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Initiative{}, ErrUnknownInitiative
		}
		return Initiative{}, fmt.Errorf("store: lock initiative: %w", err)
	}

	title := existing.Title
	if p.Title != nil {
		title = strings.TrimSpace(*p.Title)
		if title == "" {
			return Initiative{}, fmt.Errorf("%w: title is required", ErrInvalidInitiative)
		}
	}
	description := existing.Description
	if p.Description != nil {
		description = strings.TrimSpace(*p.Description)
	}
	parentID := existing.ParentID
	if p.ClearParent {
		parentID = nil
	} else if p.ParentID != nil {
		trimmed := strings.TrimSpace(*p.ParentID)
		if trimmed == "" {
			parentID = nil
		} else {
			if err := validateInitiativeParentTx(ctx, tx, tenantID, id, trimmed); err != nil {
				return Initiative{}, err
			}
			var hasChildren bool
			if err := tx.QueryRowContext(ctx, `
				SELECT EXISTS (
					SELECT 1 FROM initiatives WHERE tenant_id = $1 AND parent_id = $2
				)
			`, tenantID, id).Scan(&hasChildren); err != nil {
				return Initiative{}, fmt.Errorf("store: check initiative children: %w", err)
			}
			if hasChildren {
				return Initiative{}, fmt.Errorf("%w: one level of nesting is allowed; initiative %q already has child initiatives", ErrInitiativeNestingExceeded, id)
			}
			parentID = &trimmed
		}
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	updatedRow := tx.QueryRowContext(ctx, `
		UPDATE initiatives
		SET title = $3,
		    description = $4,
		    parent_id = $5,
		    updated_at = $6
		WHERE tenant_id = $1 AND id = $2
		RETURNING `+initiativeSelectColumns,
		tenantID, id, title, description, nullNonEmptyStringPtr(parentID), now,
	)
	out, err := scanInitiative(updatedRow)
	if err != nil {
		return Initiative{}, fmt.Errorf("store: update initiative: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return Initiative{}, fmt.Errorf("store: update initiative commit: %w", err)
	}
	return out, nil
}

func validateGoalInitiativeTx(ctx context.Context, tx *sql.Tx, tenantID, initiativeID string) error {
	var exists bool
	if err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM initiatives WHERE tenant_id = $1 AND id = $2
		)
	`, tenantID, initiativeID).Scan(&exists); err != nil {
		return fmt.Errorf("store: verify goal initiative: %w", err)
	}
	if !exists {
		return fmt.Errorf("%w: initiative %q not found", ErrInvalidGoal, initiativeID)
	}
	return nil
}

func loadCriteriaByGoalTx(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, tenantID, goalID string) ([]GoalCriterion, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT `+goalCriterionSelectColumns+`
		FROM goal_criteria
		WHERE tenant_id = $1 AND goal_id = $2
		ORDER BY position ASC, created_at ASC, id ASC
	`, tenantID, goalID)
	if err != nil {
		return nil, fmt.Errorf("store: list goal criteria: %w", err)
	}
	defer rows.Close()

	out := make([]GoalCriterion, 0)
	for rows.Next() {
		c, err := scanGoalCriterion(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan goal criterion: %w", err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: goal criteria rows: %w", err)
	}
	return out, nil
}

// CreateGoal creates a tenant-scoped goal with zero or more validated
// acceptance criteria in a single transaction.
func (s *Store) CreateGoal(ctx context.Context, p CreateGoalParams) (Goal, error) {
	if strings.TrimSpace(p.TenantID) == "" {
		return Goal{}, fmt.Errorf("%w: empty tenant_id", ErrInvalidGoal)
	}
	title := strings.TrimSpace(p.Title)
	if title == "" {
		return Goal{}, fmt.Errorf("%w: title is required", ErrInvalidGoal)
	}
	state := p.State
	if state == "" {
		state = GoalStateDraft
	}
	if !ValidGoalState(state) {
		return Goal{}, fmt.Errorf("%w: unknown state %q", ErrInvalidGoal, state)
	}
	criteria, err := validateGoalCriteria(p.Criteria)
	if err != nil {
		return Goal{}, err
	}
	id := strings.TrimSpace(p.ID)
	if id == "" {
		id = uuid.NewString()
	}
	var initiativeID *string
	if p.InitiativeID != nil {
		trimmed := strings.TrimSpace(*p.InitiativeID)
		if trimmed != "" {
			initiativeID = &trimmed
		}
	}
	var deadline any
	if p.Deadline != nil {
		deadline = p.Deadline.UTC().Truncate(time.Microsecond)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Goal{}, fmt.Errorf("store: create goal begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if initiativeID != nil {
		if err := validateGoalInitiativeTx(ctx, tx, p.TenantID, *initiativeID); err != nil {
			return Goal{}, err
		}
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	goalRow := tx.QueryRowContext(ctx, `
		INSERT INTO goals (
			id, tenant_id, initiative_id, title, why, deadline, state, created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		RETURNING `+goalSelectColumns,
		id, p.TenantID, nullNonEmptyStringPtr(initiativeID), title, strings.TrimSpace(p.Why),
		deadline, string(state), now, now,
	)
	goal, err := scanGoal(goalRow)
	if err != nil {
		return Goal{}, fmt.Errorf("store: insert goal: %w", err)
	}

	for _, c := range criteria {
		critID := uuid.NewString()
		critRow := tx.QueryRowContext(ctx, `
			INSERT INTO goal_criteria (
				id, goal_id, tenant_id, dimension, question, threshold, position, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
			RETURNING `+goalCriterionSelectColumns,
			critID, goal.ID, p.TenantID, string(c.Dimension), c.Question, c.Threshold, c.Position, now, now,
		)
		created, err := scanGoalCriterion(critRow)
		if err != nil {
			return Goal{}, fmt.Errorf("store: insert goal criterion: %w", err)
		}
		goal.Criteria = append(goal.Criteria, created)
	}

	if err := tx.Commit(); err != nil {
		return Goal{}, fmt.Errorf("store: create goal commit: %w", err)
	}
	return goal, nil
}

// ListGoals returns all goals for tenantID ordered newest-first by
// (updated_at DESC, id DESC), with each goal's acceptance criteria attached.
func (s *Store) ListGoals(ctx context.Context, tenantID string) ([]Goal, error) {
	if strings.TrimSpace(tenantID) == "" {
		return nil, fmt.Errorf("%w: empty tenant_id", ErrInvalidGoal)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+goalSelectColumns+`
		FROM goals
		WHERE tenant_id = $1
		ORDER BY updated_at DESC, id DESC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list goals: %w", err)
	}
	defer rows.Close()

	goals := make([]Goal, 0)
	indexByID := make(map[string]int)
	for rows.Next() {
		g, err := scanGoal(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan goal: %w", err)
		}
		indexByID[g.ID] = len(goals)
		goals = append(goals, g)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list goals rows: %w", err)
	}
	if len(goals) == 0 {
		return goals, nil
	}

	critRows, err := s.db.QueryContext(ctx, `
		SELECT `+goalCriterionSelectColumns+`
		FROM goal_criteria
		WHERE tenant_id = $1
		ORDER BY position ASC, created_at ASC, id ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list all goal criteria: %w", err)
	}
	defer critRows.Close()

	for critRows.Next() {
		c, err := scanGoalCriterion(critRows)
		if err != nil {
			return nil, fmt.Errorf("store: scan goal criterion: %w", err)
		}
		if idx, ok := indexByID[c.GoalID]; ok {
			goals[idx].Criteria = append(goals[idx].Criteria, c)
		}
	}
	if err := critRows.Err(); err != nil {
		return nil, fmt.Errorf("store: list all goal criteria rows: %w", err)
	}
	return goals, nil
}

// GetGoal returns the goal matching (tenantID, id) with its criteria, or ErrUnknownGoal.
func (s *Store) GetGoal(ctx context.Context, tenantID, id string) (Goal, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(id) == "" {
		return Goal{}, ErrUnknownGoal
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+goalSelectColumns+`
		FROM goals
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, id)
	goal, err := scanGoal(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Goal{}, ErrUnknownGoal
		}
		return Goal{}, fmt.Errorf("store: get goal: %w", err)
	}
	criteria, err := loadCriteriaByGoalTx(ctx, s.db, tenantID, goal.ID)
	if err != nil {
		return Goal{}, err
	}
	goal.Criteria = criteria
	return goal, nil
}

// UpdateGoal updates a goal's fields and/or replaces its acceptance criteria
// in a single transaction. Existing criterion IDs are preserved for dimensions
// edited in place, and historical run_verdicts are never modified.
func (s *Store) UpdateGoal(ctx context.Context, tenantID, id string, p UpdateGoalParams) (Goal, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(id) == "" {
		return Goal{}, ErrUnknownGoal
	}
	var validatedCriteria []validatedCriterion
	if p.Criteria != nil {
		var err error
		validatedCriteria, err = validateGoalCriteria(*p.Criteria)
		if err != nil {
			return Goal{}, err
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Goal{}, fmt.Errorf("store: update goal begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `
		SELECT `+goalSelectColumns+`
		FROM goals
		WHERE tenant_id = $1 AND id = $2
		FOR UPDATE
	`, tenantID, id)
	existing, err := scanGoal(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Goal{}, ErrUnknownGoal
		}
		return Goal{}, fmt.Errorf("store: lock goal: %w", err)
	}

	title := existing.Title
	if p.Title != nil {
		title = strings.TrimSpace(*p.Title)
		if title == "" {
			return Goal{}, fmt.Errorf("%w: title is required", ErrInvalidGoal)
		}
	}
	why := existing.Why
	if p.Why != nil {
		why = strings.TrimSpace(*p.Why)
	}
	initiativeID := existing.InitiativeID
	if p.ClearInitiative {
		initiativeID = nil
	} else if p.InitiativeID != nil {
		trimmed := strings.TrimSpace(*p.InitiativeID)
		if trimmed == "" {
			initiativeID = nil
		} else {
			if err := validateGoalInitiativeTx(ctx, tx, tenantID, trimmed); err != nil {
				return Goal{}, err
			}
			initiativeID = &trimmed
		}
	}
	deadline := existing.Deadline
	if p.ClearDeadline {
		deadline = nil
	} else if p.Deadline != nil {
		d := p.Deadline.UTC().Truncate(time.Microsecond)
		deadline = &d
	}
	state := existing.State
	if p.State != nil {
		if !ValidGoalState(*p.State) {
			return Goal{}, fmt.Errorf("%w: unknown state %q", ErrInvalidGoal, *p.State)
		}
		state = *p.State
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	var deadlineArg any
	if deadline != nil {
		deadlineArg = *deadline
	}
	updatedRow := tx.QueryRowContext(ctx, `
		UPDATE goals
		SET title = $3,
		    why = $4,
		    initiative_id = $5,
		    deadline = $6,
		    state = $7,
		    updated_at = $8
		WHERE tenant_id = $1 AND id = $2
		RETURNING `+goalSelectColumns,
		tenantID, id, title, why, nullNonEmptyStringPtr(initiativeID), deadlineArg, string(state), now,
	)
	goal, err := scanGoal(updatedRow)
	if err != nil {
		return Goal{}, fmt.Errorf("store: update goal: %w", err)
	}

	if p.Criteria != nil {
		current, err := loadCriteriaByGoalTx(ctx, tx, tenantID, goal.ID)
		if err != nil {
			return Goal{}, err
		}
		existingByDim := make(map[CriterionDimension]GoalCriterion, len(current))
		for _, c := range current {
			existingByDim[c.Dimension] = c
		}
		nextDims := make(map[CriterionDimension]struct{}, len(validatedCriteria))
		for _, c := range validatedCriteria {
			nextDims[c.Dimension] = struct{}{}
		}
		for dim, old := range existingByDim {
			if _, keep := nextDims[dim]; !keep {
				if _, err := tx.ExecContext(ctx, `
					DELETE FROM goal_criteria WHERE id = $1 AND tenant_id = $2
				`, old.ID, tenantID); err != nil {
					return Goal{}, fmt.Errorf("store: delete goal criterion: %w", err)
				}
			}
		}
		for _, c := range validatedCriteria {
			if old, exists := existingByDim[c.Dimension]; exists {
				if _, err := tx.ExecContext(ctx, `
					UPDATE goal_criteria
					SET question = $3, threshold = $4, position = $5, updated_at = $6
					WHERE id = $1 AND tenant_id = $2
				`, old.ID, tenantID, c.Question, c.Threshold, c.Position, now); err != nil {
					return Goal{}, fmt.Errorf("store: update goal criterion: %w", err)
				}
			} else {
				if _, err := tx.ExecContext(ctx, `
					INSERT INTO goal_criteria (
						id, goal_id, tenant_id, dimension, question, threshold, position, created_at, updated_at
					) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
				`, uuid.NewString(), goal.ID, tenantID, string(c.Dimension), c.Question, c.Threshold, c.Position, now, now); err != nil {
					return Goal{}, fmt.Errorf("store: insert goal criterion: %w", err)
				}
			}
		}
	}

	criteria, err := loadCriteriaByGoalTx(ctx, tx, tenantID, goal.ID)
	if err != nil {
		return Goal{}, err
	}
	goal.Criteria = criteria

	if err := tx.Commit(); err != nil {
		return Goal{}, fmt.Errorf("store: update goal commit: %w", err)
	}
	return goal, nil
}
