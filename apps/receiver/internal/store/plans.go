package store

// BOOP-572 (#1082): durable development plans and theme-grouped plan items.
//
// A plan is produced as data by the planning runner (or coding foreman) and
// stored durably in Postgres keyed by run_id so pod deaths lose nothing and
// at-least-once runner retries are idempotent.
//
// Every plan item MUST name a confirmed theme belonging to the same tenant
// (`themes.state = 'confirmed'`) and a ticket belonging to the same tenant.
// An item with no theme is refused with ErrPlanItemThemeRequired; an item
// referencing a proposed, archived, unknown, or cross-tenant theme is refused
// with ErrThemeNotConfirmed. Unconfirmed themes live separately in
// proposed_themes_json (and as state='proposed' rows in themes for tenant
// confirmation) and never become plan groups until the tenant confirms them.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
)

// PlanStatus is the closed lifecycle vocabulary for a development plan.
type PlanStatus string

const (
	PlanStatusReady      PlanStatus = "ready"
	PlanStatusApproved   PlanStatus = "approved"
	PlanStatusInFlight   PlanStatus = "in_flight"
	PlanStatusCompleted  PlanStatus = "completed"
	PlanStatusSuperseded PlanStatus = "superseded"
	PlanStatusHalted     PlanStatus = "halted"
)

// PlanItemState is the closed lifecycle vocabulary for one item in a plan.
type PlanItemState string

const (
	PlanItemStatePlanned  PlanItemState = "planned"
	PlanItemStateInFlight PlanItemState = "in_flight"
	PlanItemStateInReview PlanItemState = "in_review"
	PlanItemStateDone     PlanItemState = "done"
	PlanItemStateBlocked  PlanItemState = "blocked"
)

// ValidPlanStatus reports whether s is in the closed plan status vocabulary.
func ValidPlanStatus(s PlanStatus) bool {
	switch s {
	case PlanStatusReady, PlanStatusApproved, PlanStatusInFlight, PlanStatusCompleted, PlanStatusSuperseded, PlanStatusHalted:
		return true
	}
	return false
}

// ValidPlanItemState reports whether s is in the closed plan item state vocabulary.
func ValidPlanItemState(s PlanItemState) bool {
	switch s {
	case PlanItemStatePlanned, PlanItemStateInFlight, PlanItemStateInReview, PlanItemStateDone, PlanItemStateBlocked:
		return true
	}
	return false
}

// Sentinel errors for plan operations.
var (
	ErrInvalidPlan           = errors.New("store: invalid plan")
	ErrPlanItemThemeRequired = errors.New("store: plan item theme is required")
	ErrThemeNotConfirmed     = errors.New("store: plan item theme is not confirmed")
	ErrUnknownPlan           = errors.New("store: unknown plan")
)

const planSelectColumns = `id, tenant_id, goal_id, run_id, status,
	input_ticket_digest, input_repo_ref, input_repo_sha,
	proposed_themes_json, cost_cap_usd, coding_cost_usd,
	approved_at, approved_by,
	created_at, updated_at`

const planItemSelectColumns = `id, plan_id, tenant_id, theme_id, ticket_id,
	title, branch, pr_number, pr_url, scope, definition_of_done,
	state, position, created_at, updated_at`

// PlanProposedTheme represents a theme proposal surfaced by the planner that
// awaits tenant confirmation before it can group plan items.
type PlanProposedTheme struct {
	ThemeID     string `json:"theme_id,omitempty"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
}

// PlanItem is one unit of work inside a development plan.
type PlanItem struct {
	ID               string        `json:"id"`
	PlanID           string        `json:"plan_id"`
	TenantID         string        `json:"tenant_id"`
	ThemeID          string        `json:"theme_id"`
	TicketID         string        `json:"ticket_id"`
	Title            string        `json:"title"`
	Branch           string        `json:"branch"`
	PRNumber         int           `json:"pr_number"`
	PRURL            string        `json:"pr_url"`
	Scope            string        `json:"scope"`
	DefinitionOfDone string        `json:"definition_of_done"`
	State            PlanItemState `json:"state"`
	Position         int           `json:"position"`
	CreatedAt        time.Time     `json:"created_at"`
	UpdatedAt        time.Time     `json:"updated_at"`
}

// PlanThemeGroup groups a plan's items under one confirmed theme.
type PlanThemeGroup struct {
	ThemeID     string     `json:"theme_id"`
	Title       string     `json:"title"`
	Description string     `json:"description"`
	Items       []PlanItem `json:"items"`
}

// Plan is one durable development plan carrying its goal, confirmed theme
// groups, ordered items, frozen input coordinates, and any proposed themes
// awaiting tenant confirmation.
type Plan struct {
	ID                string              `json:"id"`
	TenantID          string              `json:"tenant_id"`
	GoalID            string              `json:"goal_id"`
	RunID             string              `json:"run_id"`
	Status            PlanStatus          `json:"status"`
	InputTicketDigest string              `json:"input_ticket_digest"`
	InputRepoRef      string              `json:"input_repo_ref"`
	InputRepoSHA      string              `json:"input_repo_sha"`
	ThemeGroups       []PlanThemeGroup    `json:"theme_groups"`
	Items             []PlanItem          `json:"items"`
	ProposedThemes    []PlanProposedTheme `json:"proposed_themes"`
	// CostCapUSD is the plan's own coding cost cap (BOOP-573, #1083),
	// set at plan creation. Nil means record-only: coding costs are
	// still recorded in CodingCostUSD, but no dispatch refusal fires.
	// There is no global default amount.
	CostCapUSD *float64 `json:"cost_cap_usd,omitempty"`
	// CodingCostUSD is the accumulated coding cost recorded against
	// this plan by coding runs (BOOP-573, #1083).
	CodingCostUSD float64 `json:"coding_cost_usd"`
	// ApprovedAt and ApprovedBy record the tenant's approval of the
	// grouped plan (BOOP-574, #1084; trust envelope decision 3). Both
	// are empty until the plan is approved; no coder dispatch happens
	// before that transition.
	ApprovedAt *time.Time `json:"approved_at,omitempty"`
	ApprovedBy string     `json:"approved_by,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// PlanItemInput carries one item submitted in RecordPlanParams.
type PlanItemInput struct {
	ID               string
	ThemeID          string
	TicketID         string
	Title            string
	Branch           string
	PRNumber         int
	PRURL            string
	Scope            string
	DefinitionOfDone string
	State            PlanItemState
}

// RecordPlanParams carries all inputs for RecordPlan.
type RecordPlanParams struct {
	ID                string
	TenantID          string
	GoalID            string
	RunID             string
	Status            PlanStatus
	InputTicketDigest string
	InputRepoRef      string
	InputRepoSHA      string
	Items             []PlanItemInput
	ProposedThemes    []PlanProposedTheme
	// CostCapUSD optionally sets the plan's coding cost cap at
	// creation (BOOP-573, #1083). Nil leaves any existing cap in
	// place on an idempotent re-record. No global default exists.
	CostCapUSD *float64
}

func scanPlan(sc rowScanner) (Plan, error) {
	var (
		p             Plan
		status        string
		proposedBytes []byte
		costCap       sql.NullFloat64
		codingCost    float64
		approvedAt    sql.NullTime
		createdAt     time.Time
		updatedAt     time.Time
	)
	if err := sc.Scan(
		&p.ID, &p.TenantID, &p.GoalID, &p.RunID, &status,
		&p.InputTicketDigest, &p.InputRepoRef, &p.InputRepoSHA,
		&proposedBytes, &costCap, &codingCost, &approvedAt, &p.ApprovedBy,
		&createdAt, &updatedAt,
	); err != nil {
		return Plan{}, err
	}
	if costCap.Valid {
		capValue := costCap.Float64
		p.CostCapUSD = &capValue
	}
	if approvedAt.Valid {
		at := approvedAt.Time
		p.ApprovedAt = &at
	}
	p.CodingCostUSD = codingCost
	p.Status = PlanStatus(status)
	if len(proposedBytes) > 0 {
		if err := json.Unmarshal(proposedBytes, &p.ProposedThemes); err != nil {
			return Plan{}, fmt.Errorf("parse proposed_themes_json: %w", err)
		}
	}
	if p.ProposedThemes == nil {
		p.ProposedThemes = []PlanProposedTheme{}
	}
	p.Items = []PlanItem{}
	p.ThemeGroups = []PlanThemeGroup{}
	p.CreatedAt = createdAt.UTC()
	p.UpdatedAt = updatedAt.UTC()
	return p, nil
}

func scanPlanItem(sc rowScanner) (PlanItem, error) {
	var (
		item      PlanItem
		state     string
		createdAt time.Time
		updatedAt time.Time
	)
	if err := sc.Scan(
		&item.ID, &item.PlanID, &item.TenantID, &item.ThemeID, &item.TicketID,
		&item.Title, &item.Branch, &item.PRNumber, &item.PRURL, &item.Scope,
		&item.DefinitionOfDone, &state, &item.Position, &createdAt, &updatedAt,
	); err != nil {
		return PlanItem{}, err
	}
	item.State = PlanItemState(state)
	item.CreatedAt = createdAt.UTC()
	item.UpdatedAt = updatedAt.UTC()
	return item, nil
}

type validatedPlanItem struct {
	ID               string
	ThemeID          string
	TicketID         string
	Title            string
	Branch           string
	PRNumber         int
	PRURL            string
	Scope            string
	DefinitionOfDone string
	State            PlanItemState
	Position         int
}

func validateRecordPlanParams(p RecordPlanParams) (RecordPlanParams, []validatedPlanItem, []PlanProposedTheme, error) {
	p.TenantID = strings.TrimSpace(p.TenantID)
	p.GoalID = strings.TrimSpace(p.GoalID)
	p.RunID = strings.TrimSpace(p.RunID)
	p.InputTicketDigest = strings.TrimSpace(p.InputTicketDigest)
	p.InputRepoRef = strings.TrimSpace(p.InputRepoRef)
	p.InputRepoSHA = strings.TrimSpace(p.InputRepoSHA)

	if p.TenantID == "" {
		return p, nil, nil, fmt.Errorf("%w: empty tenant_id", ErrInvalidPlan)
	}
	if p.GoalID == "" {
		return p, nil, nil, fmt.Errorf("%w: empty goal_id", ErrInvalidPlan)
	}
	if p.RunID == "" {
		return p, nil, nil, fmt.Errorf("%w: empty run_id", ErrInvalidPlan)
	}
	if p.Status == "" {
		p.Status = PlanStatusReady
	}
	if !ValidPlanStatus(p.Status) {
		return p, nil, nil, fmt.Errorf("%w: invalid status %q", ErrInvalidPlan, p.Status)
	}
	if p.CostCapUSD != nil && (*p.CostCapUSD < 0 || math.IsNaN(*p.CostCapUSD) || math.IsInf(*p.CostCapUSD, 0)) {
		return p, nil, nil, fmt.Errorf("%w: invalid cost_cap_usd %v", ErrInvalidPlan, *p.CostCapUSD)
	}
	if len(p.Items) == 0 && len(p.ProposedThemes) == 0 {
		return p, nil, nil, fmt.Errorf("%w: plan must contain at least one item or proposed theme", ErrInvalidPlan)
	}

	items := make([]validatedPlanItem, 0, len(p.Items))
	for i, raw := range p.Items {
		themeID := strings.TrimSpace(raw.ThemeID)
		if themeID == "" {
			return p, nil, nil, fmt.Errorf("%w: %w: item %d has empty theme_id", ErrInvalidPlan, ErrPlanItemThemeRequired, i)
		}
		ticketID := strings.TrimSpace(raw.TicketID)
		if ticketID == "" {
			return p, nil, nil, fmt.Errorf("%w: item %d has empty ticket_id", ErrInvalidPlan, i)
		}
		title := strings.TrimSpace(raw.Title)
		if title == "" {
			return p, nil, nil, fmt.Errorf("%w: item %d has empty title", ErrInvalidPlan, i)
		}
		scope := strings.TrimSpace(raw.Scope)
		if scope == "" {
			return p, nil, nil, fmt.Errorf("%w: item %d has empty scope", ErrInvalidPlan, i)
		}
		dod := strings.TrimSpace(raw.DefinitionOfDone)
		if dod == "" {
			return p, nil, nil, fmt.Errorf("%w: item %d has empty definition_of_done", ErrInvalidPlan, i)
		}
		if raw.PRNumber < 0 {
			return p, nil, nil, fmt.Errorf("%w: item %d has negative pr_number", ErrInvalidPlan, i)
		}
		state := raw.State
		if state == "" {
			state = PlanItemStatePlanned
		}
		if !ValidPlanItemState(state) {
			return p, nil, nil, fmt.Errorf("%w: item %d has invalid state %q", ErrInvalidPlan, i, state)
		}
		itemID := strings.TrimSpace(raw.ID)
		if itemID == "" {
			itemID = uuid.NewString()
		}
		items = append(items, validatedPlanItem{
			ID:               itemID,
			ThemeID:          themeID,
			TicketID:         ticketID,
			Title:            title,
			Branch:           strings.TrimSpace(raw.Branch),
			PRNumber:         raw.PRNumber,
			PRURL:            strings.TrimSpace(raw.PRURL),
			Scope:            scope,
			DefinitionOfDone: dod,
			State:            state,
			Position:         i,
		})
	}

	seenProposals := make(map[string]struct{}, len(p.ProposedThemes))
	proposals := make([]PlanProposedTheme, 0, len(p.ProposedThemes))
	for i, raw := range p.ProposedThemes {
		title := strings.TrimSpace(raw.Title)
		if title == "" {
			return p, nil, nil, fmt.Errorf("%w: proposed theme %d has empty title", ErrInvalidPlan, i)
		}
		key := strings.ToLower(title)
		if _, dup := seenProposals[key]; dup {
			continue
		}
		seenProposals[key] = struct{}{}
		proposals = append(proposals, PlanProposedTheme{
			ThemeID:     strings.TrimSpace(raw.ThemeID),
			Title:       title,
			Description: strings.TrimSpace(raw.Description),
		})
	}

	return p, items, proposals, nil
}

type themeMeta struct {
	ID          string
	Title       string
	Description string
	State       string
}

func buildPlanThemeGroups(items []PlanItem, themesByID map[string]themeMeta) []PlanThemeGroup {
	groups := make([]PlanThemeGroup, 0)
	idxByTheme := make(map[string]int)
	for _, item := range items {
		idx, ok := idxByTheme[item.ThemeID]
		if !ok {
			meta := themesByID[item.ThemeID]
			idx = len(groups)
			idxByTheme[item.ThemeID] = idx
			groups = append(groups, PlanThemeGroup{
				ThemeID:     item.ThemeID,
				Title:       meta.Title,
				Description: meta.Description,
				Items:       []PlanItem{},
			})
		}
		groups[idx].Items = append(groups[idx].Items, item)
	}
	return groups
}

// RecordPlan atomically persists (or idempotently updates on run_id) a
// development plan and its theme-grouped items.
//
// Invariants enforced inside the transaction:
//   - goal_id must exist for tenant_id (else ErrUnknownGoal).
//   - Every item's theme_id must be non-empty (else ErrPlanItemThemeRequired)
//     and refer to a theme owned by tenant_id in state 'confirmed' (else
//     ErrThemeNotConfirmed). Unconfirmed themes never become plan groups.
//   - Every item's ticket_id must exist for tenant_id (else ErrTicketNotFound).
//   - Proposed themes are recorded in proposed_themes_json and ensured as
//     state='proposed' rows in themes for tenant confirmation without being
//     added to plan_items.
//   - A run_id collision across different tenants or goals is refused with
//     ErrInvalidPlan.
//   - goals.state transitions from 'draft' -> 'active' (leaving 'met' and
//     'abandoned' untouched); referenced tickets transition from
//     'new'/'not_run'/'triaged' -> 'planned' (leaving 'in_review'/'done'/'closed'
//     untouched).
func (s *Store) RecordPlan(ctx context.Context, p RecordPlanParams) (Plan, error) {
	p, items, proposals, err := validateRecordPlanParams(p)
	if err != nil {
		return Plan{}, err
	}
	planID := strings.TrimSpace(p.ID)
	if planID == "" {
		planID = uuid.NewString()
	}
	now := time.Now().UTC().Truncate(time.Microsecond)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Plan{}, fmt.Errorf("store: record plan begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 1. Lock and verify goal belongs to tenant.
	var goalState string
	if err := tx.QueryRowContext(ctx, `
		SELECT state
		FROM goals
		WHERE tenant_id = $1 AND id = $2
		FOR UPDATE
	`, p.TenantID, p.GoalID).Scan(&goalState); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownGoal
		}
		return Plan{}, fmt.Errorf("store: lock goal for plan: %w", err)
	}

	// 2. Verify every referenced theme belongs to tenant and is confirmed.
	themesByID := make(map[string]themeMeta, len(items))
	if len(items) > 0 {
		uniqueThemeIDs := make([]string, 0, len(items))
		seenTheme := make(map[string]struct{}, len(items))
		for _, item := range items {
			if _, ok := seenTheme[item.ThemeID]; !ok {
				seenTheme[item.ThemeID] = struct{}{}
				uniqueThemeIDs = append(uniqueThemeIDs, item.ThemeID)
			}
		}
		placeholders := make([]string, len(uniqueThemeIDs))
		args := make([]any, 0, len(uniqueThemeIDs)+1)
		args = append(args, p.TenantID)
		for i, tid := range uniqueThemeIDs {
			placeholders[i] = fmt.Sprintf("$%d", i+2)
			args = append(args, tid)
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT id, title, description, state
			FROM themes
			WHERE tenant_id = $1 AND id IN (`+strings.Join(placeholders, ",")+`)
		`, args...)
		if err != nil {
			return Plan{}, fmt.Errorf("store: verify plan item themes: %w", err)
		}
		for rows.Next() {
			var tm themeMeta
			if err := rows.Scan(&tm.ID, &tm.Title, &tm.Description, &tm.State); err != nil {
				rows.Close()
				return Plan{}, fmt.Errorf("store: scan theme for plan: %w", err)
			}
			themesByID[tm.ID] = tm
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return Plan{}, fmt.Errorf("store: theme rows for plan: %w", err)
		}
		rows.Close()

		for _, item := range items {
			tm, ok := themesByID[item.ThemeID]
			if !ok {
				return Plan{}, fmt.Errorf("%w: %w: theme %q not found for tenant", ErrInvalidPlan, ErrThemeNotConfirmed, item.ThemeID)
			}
			if tm.State != ThemeStateConfirmed {
				return Plan{}, fmt.Errorf("%w: %w: theme %q is %q, must be confirmed", ErrInvalidPlan, ErrThemeNotConfirmed, item.ThemeID, tm.State)
			}
		}
	}

	// 3. Verify every referenced ticket belongs to tenant.
	uniqueTicketIDs := make([]string, 0, len(items))
	if len(items) > 0 {
		seenTicket := make(map[string]struct{}, len(items))
		for _, item := range items {
			if _, ok := seenTicket[item.TicketID]; !ok {
				seenTicket[item.TicketID] = struct{}{}
				uniqueTicketIDs = append(uniqueTicketIDs, item.TicketID)
			}
		}
		placeholders := make([]string, len(uniqueTicketIDs))
		args := make([]any, 0, len(uniqueTicketIDs)+1)
		args = append(args, p.TenantID)
		for i, tkID := range uniqueTicketIDs {
			placeholders[i] = fmt.Sprintf("$%d", i+2)
			args = append(args, tkID)
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT id
			FROM tickets
			WHERE tenant_id = $1 AND id IN (`+strings.Join(placeholders, ",")+`)
			FOR UPDATE
		`, args...)
		if err != nil {
			return Plan{}, fmt.Errorf("store: verify plan item tickets: %w", err)
		}
		foundTickets := make(map[string]struct{}, len(uniqueTicketIDs))
		for rows.Next() {
			var tkID string
			if err := rows.Scan(&tkID); err != nil {
				rows.Close()
				return Plan{}, fmt.Errorf("store: scan ticket id for plan: %w", err)
			}
			foundTickets[tkID] = struct{}{}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return Plan{}, fmt.Errorf("store: ticket rows for plan: %w", err)
		}
		rows.Close()
		for _, tkID := range uniqueTicketIDs {
			if _, ok := foundTickets[tkID]; !ok {
				return Plan{}, fmt.Errorf("%w: %s", ErrTicketNotFound, tkID)
			}
		}
	}

	// 4. Ensure proposed themes exist in themes (state='proposed') so the
	// tenant sees them under Knowledge -> Needs confirmation, without ever
	// grouping plan items under them.
	resolvedProposals := make([]PlanProposedTheme, 0, len(proposals))
	nowRFC := now.UTC().Format(time.RFC3339Nano)
	for _, prop := range proposals {
		var existingID string
		err := tx.QueryRowContext(ctx, `
			SELECT id
			FROM themes
			WHERE tenant_id = $1 AND lower(title) = lower($2) AND state IN ('proposed', 'confirmed')
			ORDER BY CASE state WHEN 'confirmed' THEN 0 ELSE 1 END, id ASC
			LIMIT 1
		`, p.TenantID, prop.Title).Scan(&existingID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return Plan{}, fmt.Errorf("store: lookup proposed theme %q: %w", prop.Title, err)
		}
		if errors.Is(err, sql.ErrNoRows) {
			existingID = prop.ThemeID
			if existingID == "" {
				existingID = uuid.NewString()
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO themes (
					id, tenant_id, title, description, state, goal_id,
					created_at, updated_at
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			`, existingID, p.TenantID, prop.Title, prop.Description, ThemeStateProposed, p.GoalID, nowRFC, nowRFC); err != nil {
				return Plan{}, fmt.Errorf("store: insert proposed theme %q: %w", prop.Title, err)
			}
		}
		prop.ThemeID = existingID
		resolvedProposals = append(resolvedProposals, prop)
	}

	proposedBytes, err := json.Marshal(resolvedProposals)
	if err != nil {
		return Plan{}, fmt.Errorf("store: marshal proposed themes: %w", err)
	}

	// 5. Upsert plans row idempotently on run_id (rejecting cross-tenant or
	// cross-goal run_id collision).
	planRow := tx.QueryRowContext(ctx, `
		INSERT INTO plans (
			id, tenant_id, goal_id, run_id, status,
			input_ticket_digest, input_repo_ref, input_repo_sha,
			proposed_themes_json, cost_cap_usd, created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
		ON CONFLICT (run_id) DO UPDATE SET
			status               = excluded.status,
			input_ticket_digest  = excluded.input_ticket_digest,
			input_repo_ref       = excluded.input_repo_ref,
			input_repo_sha       = excluded.input_repo_sha,
			proposed_themes_json = excluded.proposed_themes_json,
			cost_cap_usd         = COALESCE(excluded.cost_cap_usd, plans.cost_cap_usd),
			updated_at           = excluded.updated_at
		WHERE plans.tenant_id = excluded.tenant_id
		  AND plans.goal_id = excluded.goal_id
		RETURNING `+planSelectColumns,
		planID, p.TenantID, p.GoalID, p.RunID, string(p.Status),
		p.InputTicketDigest, p.InputRepoRef, p.InputRepoSHA,
		string(proposedBytes), p.CostCapUSD, now, now,
	)
	stored, err := scanPlan(planRow)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, fmt.Errorf("%w: run_id %q already recorded for a different goal or tenant", ErrInvalidPlan, p.RunID)
		}
		return Plan{}, fmt.Errorf("store: upsert plan: %w", err)
	}

	// 6. Replace plan_items atomically for stored.ID.
	if _, err := tx.ExecContext(ctx, `DELETE FROM plan_items WHERE plan_id = $1`, stored.ID); err != nil {
		return Plan{}, fmt.Errorf("store: clear plan items: %w", err)
	}
	storedItems := make([]PlanItem, 0, len(items))
	for _, item := range items {
		itemRow := tx.QueryRowContext(ctx, `
			INSERT INTO plan_items (
				id, plan_id, tenant_id, theme_id, ticket_id,
				title, branch, pr_number, pr_url, scope, definition_of_done,
				state, position, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
			RETURNING `+planItemSelectColumns,
			item.ID, stored.ID, p.TenantID, item.ThemeID, item.TicketID,
			item.Title, item.Branch, item.PRNumber, item.PRURL, item.Scope,
			item.DefinitionOfDone, string(item.State), item.Position, now, now,
		)
		created, err := scanPlanItem(itemRow)
		if err != nil {
			return Plan{}, fmt.Errorf("store: insert plan item: %w", err)
		}
		storedItems = append(storedItems, created)
	}

	// 7. Transition draft goal -> active (never overwriting met or abandoned).
	if GoalState(goalState) == GoalStateDraft {
		if _, err := tx.ExecContext(ctx, `
			UPDATE goals
			SET state = 'active', updated_at = $3
			WHERE tenant_id = $1 AND id = $2 AND state = 'draft'
		`, p.TenantID, p.GoalID, now); err != nil {
			return Plan{}, fmt.Errorf("store: activate goal from plan: %w", err)
		}
	}

	// 8. Transition referenced tickets from new/not_run/triaged -> planned.
	for _, tkID := range uniqueTicketIDs {
		if _, err := tx.ExecContext(ctx, `
			UPDATE tickets
			SET state = 'planned', updated_at = $3
			WHERE tenant_id = $1 AND id = $2 AND state IN ('new', 'not_run', 'triaged')
		`, p.TenantID, tkID, now); err != nil {
			return Plan{}, fmt.Errorf("store: transition ticket %q to planned: %w", tkID, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return Plan{}, fmt.Errorf("store: record plan commit: %w", err)
	}

	stored.Items = storedItems
	stored.ThemeGroups = buildPlanThemeGroups(storedItems, themesByID)
	return stored, nil
}

func (s *Store) hydratePlan(ctx context.Context, plan Plan) (Plan, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT pi.id, pi.plan_id, pi.tenant_id, pi.theme_id, pi.ticket_id,
		       pi.title, pi.branch, pi.pr_number, pi.pr_url, pi.scope,
		       pi.definition_of_done, pi.state, pi.position, pi.created_at, pi.updated_at,
		       t.title, t.description, t.state
		FROM plan_items pi
		JOIN themes t ON t.id = pi.theme_id AND t.tenant_id = pi.tenant_id
		WHERE pi.plan_id = $1 AND pi.tenant_id = $2
		ORDER BY pi.position ASC, pi.id ASC
	`, plan.ID, plan.TenantID)
	if err != nil {
		return Plan{}, fmt.Errorf("store: hydrate plan items: %w", err)
	}
	defer rows.Close()

	items := make([]PlanItem, 0)
	themesByID := make(map[string]themeMeta)
	for rows.Next() {
		var (
			item      PlanItem
			state     string
			createdAt time.Time
			updatedAt time.Time
			tm        themeMeta
		)
		if err := rows.Scan(
			&item.ID, &item.PlanID, &item.TenantID, &item.ThemeID, &item.TicketID,
			&item.Title, &item.Branch, &item.PRNumber, &item.PRURL, &item.Scope,
			&item.DefinitionOfDone, &state, &item.Position, &createdAt, &updatedAt,
			&tm.Title, &tm.Description, &tm.State,
		); err != nil {
			return Plan{}, fmt.Errorf("store: scan hydrated plan item: %w", err)
		}
		item.State = PlanItemState(state)
		item.CreatedAt = createdAt.UTC()
		item.UpdatedAt = updatedAt.UTC()
		tm.ID = item.ThemeID
		themesByID[item.ThemeID] = tm
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return Plan{}, fmt.Errorf("store: hydrate plan items rows: %w", err)
	}
	plan.Items = items
	plan.ThemeGroups = buildPlanThemeGroups(items, themesByID)
	return plan, nil
}

// GetPlanByRunID returns the durable plan recorded for runID, hydrated with
// its confirmed theme groups and items, or ErrUnknownPlan if none exists.
func (s *Store) GetPlanByRunID(ctx context.Context, runID string) (Plan, error) {
	if strings.TrimSpace(runID) == "" {
		return Plan{}, ErrUnknownPlan
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+planSelectColumns+`
		FROM plans
		WHERE run_id = $1
	`, runID)
	plan, err := scanPlan(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownPlan
		}
		return Plan{}, fmt.Errorf("store: get plan by run_id: %w", err)
	}
	return s.hydratePlan(ctx, plan)
}

// GetLatestPlanForGoal returns the most recent durable plan for
// (tenantID, goalID), hydrated with its confirmed theme groups and items, or
// ErrUnknownPlan if none exists.
func (s *Store) GetLatestPlanForGoal(ctx context.Context, tenantID, goalID string) (Plan, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(goalID) == "" {
		return Plan{}, ErrUnknownPlan
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+planSelectColumns+`
		FROM plans
		WHERE tenant_id = $1 AND goal_id = $2
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`, tenantID, goalID)
	plan, err := scanPlan(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Plan{}, ErrUnknownPlan
		}
		return Plan{}, fmt.Errorf("store: get latest plan for goal: %w", err)
	}
	return s.hydratePlan(ctx, plan)
}
