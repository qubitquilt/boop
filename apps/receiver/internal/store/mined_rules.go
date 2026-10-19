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
	"errors"
	"fmt"
	"time"
)

// MinedRule is one mined rule.
type MinedRule struct {
	ID          int64     `json:"id"`
	TenantID    string    `json:"tenant_id"`
	RuleBody    string    `json:"rule_body"`
	SourcePRs   string    `json:"source_prs"` // JSON array of PR numbers
	Confidence  float64   `json:"confidence"`
	Approved    bool      `json:"approved"`
	ApprovedBy  string    `json:"approved_by"`
	ApprovedAt  time.Time `json:"approved_at"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// ErrUnknownMinedRule means the rule id does not exist for the tenant.
var ErrUnknownMinedRule = errors.New("store: unknown mined rule")

const minedRulesColumns = `id, tenant_id, rule_body, source_prs, confidence,
	approved, approved_by, approved_at, created_at, updated_at`

// scanMinedRule scans one row.
func scanMinedRule(row interface{ Scan(...any) error }) (MinedRule, error) {
	var (
		r         MinedRule
		approved  int64
		approvedAt string
		createdAt  string
		updatedAt  string
	)
	if err := row.Scan(&r.ID, &r.TenantID, &r.RuleBody, &r.SourcePRs, &r.Confidence,
		&approved, &r.ApprovedBy, &approvedAt, &createdAt, &updatedAt); err != nil {
		return MinedRule{}, err
	}
	r.Approved = approved == 1
	if approvedAt != "" {
		t, err := parseTimeCol(approvedAt)
		if err != nil {
			return MinedRule{}, fmt.Errorf("approved_at: %w", err)
		}
		r.ApprovedAt = t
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
func (s *Store) CreateMinedRule(ctx context.Context, r MinedRule) (MinedRule, error) {
	if r.TenantID == "" || r.RuleBody == "" {
		return MinedRule{}, errors.New("store: CreateMinedRule: empty key or body")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO mined_rules (
			tenant_id, rule_body, source_prs, confidence, approved, created_at, updated_at
		) VALUES ($1, $2, $3, $4, 0, $5, $5)
		RETURNING `+minedRulesColumns,
		r.TenantID, r.RuleBody, r.SourcePRs, r.Confidence, now)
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