package store

// mined_rules (BOOP-324): rules extracted from applied fixes
// across a tenant's repositories. One row per rule, tenant-scoped,
// so a rule mined in repo A can be applied in repo B.
//
// The rule_body is the markdown the runner injects as a lens;
// source_prs is the JSON array of PR numbers the rule was derived
// from; confidence is the miner's self-reported score (0.0-1.0).
// A rule with approved=false is a candidate awaiting human review
// (BOOP-324 decision: mined rules require approval).

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// MinedRule is one mined rule.
type MinedRule struct {
	ID       int64  `json:"id"`
	TenantID string `json:"tenant_id"`
	RuleBody string `json:"rule_body"`
	// SourcePRs is the JSON array of PR numbers the rule was mined
	// from. The column is JSONB (the same shape as
	// tenant_config.custom_skills), so the value is carried as raw
	// JSON rather than a string that has to be re-parsed at every
	// hop.
	SourcePRs  json.RawMessage `json:"source_prs"`
	Confidence float64         `json:"confidence"`
	Approved   bool            `json:"approved"`
	ApprovedBy string          `json:"approved_by"`
	// ApprovedAt is the zero time when the rule is a candidate. The
	// column is nullable and the row is scanned through a
	// sql.NullString so "never approved" stays distinct from
	// "approved at the epoch".
	ApprovedAt *time.Time `json:"approved_at,omitempty"`
	CreatedAt  time.Time  `json:"created_at"`
	UpdatedAt  time.Time  `json:"updated_at"`
}

// ErrUnknownMinedRule means the rule id does not exist for the tenant.
var ErrUnknownMinedRule = errors.New("store: unknown mined rule")

const minedRulesColumns = `id, tenant_id, rule_body, source_prs, confidence,
	approved, approved_by, approved_at, created_at, updated_at`

// scanMinedRule scans one row.
//
// source_prs and the timestamps come off the driver as strings: the
// JSONB column is text on the wire, and the time columns are
// RFC3339Nano text the way the rest of the store reads them
// (parseTimeCol). The nullable approved_at is scanned through
// sql.NullString so "never approved" is distinguishable from
// "approved at the zero time".
func scanMinedRule(row interface{ Scan(...any) error }) (MinedRule, error) {
	var (
		r          MinedRule
		sourcePRs  string
		approved   int64
		approvedBy sql.NullString
		approvedAt sql.NullString
		createdAt  string
		updatedAt  string
	)
	if err := row.Scan(&r.ID, &r.TenantID, &r.RuleBody, &sourcePRs, &r.Confidence,
		&approved, &approvedBy, &approvedAt, &createdAt, &updatedAt); err != nil {
		return MinedRule{}, err
	}
	r.Approved = approved == 1
	r.ApprovedBy = approvedBy.String
	r.SourcePRs = json.RawMessage(sourcePRs)
	if approvedAt.Valid && approvedAt.String != "" {
		t, err := parseTimeCol(approvedAt.String)
		if err != nil {
			return MinedRule{}, fmt.Errorf("approved_at: %w", err)
		}
		r.ApprovedAt = &t
	}
	created, err := parseTimeCol(createdAt)
	if err != nil {
		return MinedRule{}, fmt.Errorf("created_at: %w", err)
	}
	r.CreatedAt = created
	updated, err := parseTimeCol(updatedAt)
	if err != nil {
		return MinedRule{}, fmt.Errorf("updated_at: %w", err)
	}
	r.UpdatedAt = updated
	return r, nil
}

// ListApprovedMinedRules returns all approved rules for a tenant.
func (s *Store) ListApprovedMinedRules(ctx context.Context, tenantID string) ([]MinedRule, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListApprovedMinedRules: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+minedRulesColumns+`
		FROM mined_rules
		WHERE tenant_id = $1 AND approved = 1
		ORDER BY confidence DESC, created_at DESC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list approved mined rules: %w", err)
	}
	defer rows.Close()

	var rules []MinedRule
	for rows.Next() {
		r, err := scanMinedRule(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan mined rule: %w", err)
		}
		rules = append(rules, r)
	}
	return rules, rows.Err()
}

// ListCandidateMinedRules returns all unapproved (candidate) rules for a tenant.
func (s *Store) ListCandidateMinedRules(ctx context.Context, tenantID string) ([]MinedRule, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListCandidateMinedRules: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+minedRulesColumns+`
		FROM mined_rules
		WHERE tenant_id = $1 AND approved = 0
		ORDER BY confidence DESC, created_at DESC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list candidate mined rules: %w", err)
	}
	defer rows.Close()

	var rules []MinedRule
	for rows.Next() {
		r, err := scanMinedRule(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan mined rule: %w", err)
		}
		rules = append(rules, r)
	}
	return rules, rows.Err()
}

// GetMinedRule returns a rule by ID, or ErrUnknownMinedRule.
func (s *Store) GetMinedRule(ctx context.Context, tenantID string, id int64) (MinedRule, error) {
	if tenantID == "" || id <= 0 {
		return MinedRule{}, ErrUnknownMinedRule
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+minedRulesColumns+`
		FROM mined_rules
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, id)
	r, err := scanMinedRule(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return MinedRule{}, ErrUnknownMinedRule
		}
		return MinedRule{}, fmt.Errorf("store: scan mined rule: %w", err)
	}
	return r, nil
}

// CreateMinedRule inserts a new candidate rule and returns it.
//
// source_prs is written as JSONB, so the caller hands over the
// marshalled array. An empty document would be invalid JSONB, so
// the empty case is normalized to `[]` here rather than at the
// call site — the column's default is the same shape.
func (s *Store) CreateMinedRule(ctx context.Context, r MinedRule) (MinedRule, error) {
	if r.TenantID == "" || r.RuleBody == "" {
		return MinedRule{}, errors.New("store: CreateMinedRule: empty key or body")
	}
	sourcePRs := r.SourcePRs
	if len(sourcePRs) == 0 {
		sourcePRs = json.RawMessage("[]")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO mined_rules (
			tenant_id, rule_body, source_prs, confidence, approved, created_at, updated_at
		) VALUES ($1, $2, $3::jsonb, $4, 0, $5, $5)
		RETURNING `+minedRulesColumns,
		r.TenantID, r.RuleBody, string(sourcePRs), r.Confidence, now)
	saved, err := scanMinedRule(row)
	if err != nil {
		return MinedRule{}, fmt.Errorf("store: create mined rule: %w", err)
	}
	return saved, nil
}

// ApproveMinedRule marks a candidate rule as approved.
func (s *Store) ApproveMinedRule(ctx context.Context, tenantID string, id int64, approvedBy string) (MinedRule, error) {
	if tenantID == "" || id <= 0 || approvedBy == "" {
		return MinedRule{}, errors.New("store: ApproveMinedRule: empty key or actor")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		UPDATE mined_rules
		SET approved = 1, approved_by = $1, approved_at = $2, updated_at = $2
		WHERE tenant_id = $3 AND id = $4 AND approved = 0
		RETURNING `+minedRulesColumns,
		approvedBy, now, tenantID, id)
	saved, err := scanMinedRule(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return MinedRule{}, ErrUnknownMinedRule
		}
		return MinedRule{}, fmt.Errorf("store: approve mined rule: %w", err)
	}
	return saved, nil
}

// DeleteMinedRule removes a rule (candidate or approved).
func (s *Store) DeleteMinedRule(ctx context.Context, tenantID string, id int64) error {
	if tenantID == "" || id <= 0 {
		return errors.New("store: DeleteMinedRule: empty key")
	}
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM mined_rules
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, id)
	if err != nil {
		return fmt.Errorf("store: delete mined rule: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: delete mined rule rows affected: %w", err)
	}
	if n == 0 {
		return ErrUnknownMinedRule
	}
	return nil
}
