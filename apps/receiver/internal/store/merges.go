package store

// BOOP-574 (#1084): the merge record, receiver half of BOOP-556.
//
// One durable row per foreman merge attempt: the pull request, the
// reviewed head, the verdict and goal it was judged against, the
// foreman run that acted, and the outcome. The outcome vocabulary is
// closed: `merged`, or `merge_refused_by_branch_protection` — the
// trust envelope's distinct outcome (decision 2), never a generic
// failure. Recording a refusal halts the plan and blocks the item in
// the same transaction; recording a merge marks the item done. The
// console half of BOOP-556 presents these rows; it does not own them.
import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MergeRecordOutcome is the closed vocabulary for a merge attempt's
// outcome.
type MergeRecordOutcome string

const (
	MergeOutcomeMerged  MergeRecordOutcome = "merged"
	MergeOutcomeRefused MergeRecordOutcome = "merge_refused_by_branch_protection"
)

// ValidMergeOutcome reports whether o is in the closed vocabulary.
func ValidMergeOutcome(o MergeRecordOutcome) bool {
	switch o {
	case MergeOutcomeMerged, MergeOutcomeRefused:
		return true
	}
	return false
}

// ErrInvalidMergeRecord is returned when a merge record fails input
// validation.
var ErrInvalidMergeRecord = errors.New("store: invalid merge record")

// MergeRecord is one durable foreman merge attempt.
type MergeRecord struct {
	ID                string             `json:"id"`
	TenantID          string             `json:"tenant_id"`
	PlanID            string             `json:"plan_id"`
	PlanItemID        string             `json:"plan_item_id"`
	ForemanRunID      string             `json:"foreman_run_id,omitempty"`
	GoalID            string             `json:"goal_id,omitempty"`
	Owner             string             `json:"owner"`
	Repo              string             `json:"repo"`
	PRNumber          int                `json:"pr_number"`
	PRURL             string             `json:"pr_url,omitempty"`
	HeadSHA           string             `json:"head_sha"`
	MergeCommitSHA    string             `json:"merge_commit_sha,omitempty"`
	VerdictOutcome    string             `json:"verdict_outcome,omitempty"`
	GoalThresholdsMet bool               `json:"goal_thresholds_met"`
	Outcome           MergeRecordOutcome `json:"outcome"`
	CreatedAt         time.Time          `json:"created_at"`
}

const mergeRecordSelectColumns = `id, tenant_id, plan_id, plan_item_id,
	foreman_run_id, goal_id, owner, repo, pr_number, pr_url, head_sha,
	merge_commit_sha, verdict_outcome, goal_thresholds_met, outcome,
	created_at`

func scanMergeRecord(sc rowScanner) (MergeRecord, error) {
	var (
		r       MergeRecord
		outcome string
	)
	if err := sc.Scan(
		&r.ID, &r.TenantID, &r.PlanID, &r.PlanItemID, &r.ForemanRunID,
		&r.GoalID, &r.Owner, &r.Repo, &r.PRNumber, &r.PRURL, &r.HeadSHA,
		&r.MergeCommitSHA, &r.VerdictOutcome, &r.GoalThresholdsMet, &outcome,
		&r.CreatedAt,
	); err != nil {
		return MergeRecord{}, err
	}
	r.Outcome = MergeRecordOutcome(outcome)
	return r, nil
}

// RecordMergeParams carries one reported merge attempt.
type RecordMergeParams struct {
	TenantID          string
	PlanID            string
	PlanItemID        string
	ForemanRunID      string
	GoalID            string
	Owner             string
	Repo              string
	PRNumber          int
	PRURL             string
	HeadSHA           string
	MergeCommitSHA    string
	VerdictOutcome    string
	GoalThresholdsMet bool
	Outcome           MergeRecordOutcome
}

func validateMergeRecordParams(p RecordMergeParams) error {
	if strings.TrimSpace(p.TenantID) == "" {
		return fmt.Errorf("%w: empty tenant_id", ErrInvalidMergeRecord)
	}
	if strings.TrimSpace(p.PlanID) == "" {
		return fmt.Errorf("%w: empty plan_id", ErrInvalidMergeRecord)
	}
	if strings.TrimSpace(p.PlanItemID) == "" {
		return fmt.Errorf("%w: empty plan_item_id", ErrInvalidMergeRecord)
	}
	if !ValidMergeOutcome(p.Outcome) {
		return fmt.Errorf("%w: invalid outcome %q", ErrInvalidMergeRecord, p.Outcome)
	}
	if FormatPRRef(p.Owner, p.Repo, p.PRNumber) == "" {
		return fmt.Errorf("%w: invalid pull request coordinates (%q/%q#%d)", ErrInvalidMergeRecord, p.Owner, p.Repo, p.PRNumber)
	}
	if strings.TrimSpace(p.HeadSHA) == "" {
		return fmt.Errorf("%w: empty head_sha", ErrInvalidMergeRecord)
	}
	if p.Outcome == MergeOutcomeMerged && strings.TrimSpace(p.MergeCommitSHA) == "" {
		return fmt.Errorf("%w: merged outcome requires merge_commit_sha", ErrInvalidMergeRecord)
	}
	if p.VerdictOutcome != "" && p.VerdictOutcome != VerdictOutcomeMet && p.VerdictOutcome != VerdictOutcomeNotMet {
		return fmt.Errorf("%w: invalid verdict_outcome %q", ErrInvalidMergeRecord, p.VerdictOutcome)
	}
	return nil
}

// RecordMerge inserts one merge attempt and applies its effect in the
// same transaction: a merge marks the item done; a protection refusal
// halts the plan and blocks the item (trust envelope decision 2). An
// unknown plan is ErrUnknownPlan; an item outside the plan is
// ErrUnknownPlanItem.
func (s *Store) RecordMerge(ctx context.Context, p RecordMergeParams) (MergeRecord, error) {
	if err := validateMergeRecordParams(p); err != nil {
		return MergeRecord{}, err
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return MergeRecord{}, fmt.Errorf("store: record merge begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	var planRunID string
	err = tx.QueryRowContext(ctx, `
		SELECT run_id FROM plans WHERE id = $1 AND tenant_id = $2 FOR UPDATE
	`, p.PlanID, p.TenantID).Scan(&planRunID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return MergeRecord{}, ErrUnknownPlan
		}
		return MergeRecord{}, fmt.Errorf("store: record merge lock plan: %w", err)
	}
	var itemID string
	err = tx.QueryRowContext(ctx, `
		SELECT id FROM plan_items
		WHERE id = $1 AND plan_id = $2 AND tenant_id = $3 FOR UPDATE
	`, p.PlanItemID, p.PlanID, p.TenantID).Scan(&itemID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return MergeRecord{}, fmt.Errorf("%w: %q in plan %q", ErrUnknownPlanItem, p.PlanItemID, p.PlanID)
		}
		return MergeRecord{}, fmt.Errorf("store: record merge lock item: %w", err)
	}
	rec := MergeRecord{
		ID:                uuid.NewString(),
		TenantID:          p.TenantID,
		PlanID:            p.PlanID,
		PlanItemID:        p.PlanItemID,
		ForemanRunID:      strings.TrimSpace(p.ForemanRunID),
		GoalID:            strings.TrimSpace(p.GoalID),
		Owner:             strings.TrimSpace(p.Owner),
		Repo:              strings.TrimSpace(p.Repo),
		PRNumber:          p.PRNumber,
		PRURL:             strings.TrimSpace(p.PRURL),
		HeadSHA:           strings.TrimSpace(p.HeadSHA),
		MergeCommitSHA:    strings.TrimSpace(p.MergeCommitSHA),
		VerdictOutcome:    strings.TrimSpace(p.VerdictOutcome),
		GoalThresholdsMet: p.GoalThresholdsMet,
		Outcome:           p.Outcome,
		CreatedAt:         now,
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO merge_records (
			id, tenant_id, plan_id, plan_item_id, foreman_run_id, goal_id,
			owner, repo, pr_number, pr_url, head_sha, merge_commit_sha,
			verdict_outcome, goal_thresholds_met, outcome, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
	`, rec.ID, rec.TenantID, rec.PlanID, rec.PlanItemID, rec.ForemanRunID,
		rec.GoalID, rec.Owner, rec.Repo, rec.PRNumber, rec.PRURL, rec.HeadSHA,
		rec.MergeCommitSHA, rec.VerdictOutcome, rec.GoalThresholdsMet,
		string(rec.Outcome), rec.CreatedAt); err != nil {
		return MergeRecord{}, fmt.Errorf("store: record merge insert: %w", err)
	}
	if p.Outcome == MergeOutcomeMerged {
		if _, err := tx.ExecContext(ctx, `
			UPDATE plan_items SET state = $4, updated_at = $5
			WHERE id = $1 AND plan_id = $2 AND tenant_id = $3
		`, p.PlanItemID, p.PlanID, p.TenantID, string(PlanItemStateDone), now); err != nil {
			return MergeRecord{}, fmt.Errorf("store: record merge mark item done: %w", err)
		}
	} else {
		if _, err := tx.ExecContext(ctx, `
			UPDATE plan_items SET state = $4, updated_at = $5
			WHERE id = $1 AND plan_id = $2 AND tenant_id = $3
		`, p.PlanItemID, p.PlanID, p.TenantID, string(PlanItemStateBlocked), now); err != nil {
			return MergeRecord{}, fmt.Errorf("store: record merge block item: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE plans SET status = $3, updated_at = $4
			WHERE id = $1 AND tenant_id = $2
		`, p.PlanID, p.TenantID, string(PlanStatusHalted), now); err != nil {
			return MergeRecord{}, fmt.Errorf("store: record merge halt plan: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return MergeRecord{}, fmt.Errorf("store: record merge commit: %w", err)
	}
	return rec, nil
}

// ListMergeRecordsForPlan returns a plan's merge attempts in recording
// order (the tenant-readable half of the record's surface).
func (s *Store) ListMergeRecordsForPlan(ctx context.Context, tenantID, planID string) ([]MergeRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+mergeRecordSelectColumns+`
		FROM merge_records
		WHERE tenant_id = $1 AND plan_id = $2
		ORDER BY created_at ASC, id ASC
	`, tenantID, planID)
	if err != nil {
		return nil, fmt.Errorf("store: list merge records: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []MergeRecord{}
	for rows.Next() {
		rec, err := scanMergeRecord(rows)
		if err != nil {
			return nil, fmt.Errorf("store: list merge records scan: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list merge records rows: %w", err)
	}
	return out, nil
}

// ListMergeRecordsForPR returns the merge attempts recorded for one
// pull request in recording order (BOOP-556, #1066).
func (s *Store) ListMergeRecordsForPR(ctx context.Context, tenantID, owner, repo string, prNumber int) ([]MergeRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+mergeRecordSelectColumns+`
		FROM merge_records
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
		ORDER BY created_at ASC, id ASC
	`, tenantID, owner, repo, prNumber)
	if err != nil {
		return nil, fmt.Errorf("store: list merge records for pr: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []MergeRecord{}
	for rows.Next() {
		rec, err := scanMergeRecord(rows)
		if err != nil {
			return nil, fmt.Errorf("store: list merge records for pr scan: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list merge records for pr rows: %w", err)
	}
	return out, nil
}
