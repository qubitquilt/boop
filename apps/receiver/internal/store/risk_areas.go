package store

// risk_areas (BOOP-326): locations in the codebase where merged
// bugs were patched. One row per (tenant, owner, repo, path,
// line_start, line_end) recording that a bug was fixed here. The
// fixing_pr is the PR that landed the fix; bug_kind is a closed
// vocabulary matching the protected-subject veto in BOOP-310.
// severity_at_fix is the finding severity that triggered the fix.
// This table feeds the "risk area" lens the runner can dispatch
// when a new change touches a known bug location.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// RiskArea is one risk area record.
type RiskArea struct {
	TenantID       string    `json:"tenant_id"`
	Owner          string    `json:"owner"`
	Repo           string    `json:"repo"`
	Path           string    `json:"path"`
	LineStart      int64     `json:"line_start"`
	LineEnd        int64     `json:"line_end"`
	FixingPR       string    `json:"fixing_pr"`
	BugKind        string    `json:"bug_kind"`        // memory-safety | concurrency | linkage | logic | security | performance | other
	SeverityAtFix  string    `json:"severity_at_fix"` // blocking | follow-up | optional | info
	CreatedAt      time.Time `json:"created_at"`
}

// ErrUnknownRiskArea means the risk area does not exist.
var ErrUnknownRiskArea = errors.New("store: unknown risk area")

const riskAreaColumns = `tenant_id, owner, repo, path, line_start, line_end,
	fixing_pr, bug_kind, severity_at_fix, created_at`

// scanRiskArea scans one row.
func scanRiskArea(row interface{ Scan(...any) error }) (RiskArea, error) {
	var r RiskArea
	var createdAt string
	if err := row.Scan(&r.TenantID, &r.Owner, &r.Repo, &r.Path, &r.LineStart, &r.LineEnd,
		&r.FixingPR, &r.BugKind, &r.SeverityAtFix, &createdAt); err != nil {
		return RiskArea{}, err
	}
	created, err := parseTimeCol(createdAt)
	if err != nil {
		return RiskArea{}, fmt.Errorf("created_at: %w", err)
	}
	r.CreatedAt = created
	return r, nil
}

// GetRiskArea returns a risk area by its composite key, or ErrUnknownRiskArea.
func (s *Store) GetRiskArea(ctx context.Context, tenantID, owner, repo, path string, lineStart, lineEnd int64) (RiskArea, error) {
	if tenantID == "" || owner == "" || repo == "" || path == "" || lineStart <= 0 || lineEnd < lineStart {
		return RiskArea{}, ErrUnknownRiskArea
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+riskAreaColumns+`
		FROM risk_areas
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND path = $4 AND line_start = $5 AND line_end = $6
	`, tenantID, owner, repo, path, lineStart, lineEnd)
	r, err := scanRiskArea(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RiskArea{}, ErrUnknownRiskArea
		}
		return RiskArea{}, fmt.Errorf("store: scan risk area: %w", err)
	}
	return r, nil
}

// ListRiskAreasForRepo returns all risk areas for a repository.
func (s *Store) ListRiskAreasForRepo(ctx context.Context, tenantID, owner, repo string) ([]RiskArea, error) {
	if tenantID == "" || owner == "" || repo == "" {
		return nil, errors.New("store: ListRiskAreasForRepo: empty key")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+riskAreaColumns+`
		FROM risk_areas
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3
		ORDER BY path, line_start
	`, tenantID, owner, repo)
	if err != nil {
		return nil, fmt.Errorf("store: list risk areas for repo: %w", err)
	}
	defer rows.Close()

	var areas []RiskArea
	for rows.Next() {
		r, err := scanRiskArea(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan risk area: %w", err)
		}
		areas = append(areas, r)
	}
	return areas, rows.Err()
}

// ListRiskAreasForTenant returns all risk areas for a tenant.
func (s *Store) ListRiskAreasForTenant(ctx context.Context, tenantID string) ([]RiskArea, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListRiskAreasForTenant: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+riskAreaColumns+`
		FROM risk_areas
		WHERE tenant_id = $1
		ORDER BY owner, repo, path, line_start
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list risk areas for tenant: %w", err)
	}
	defer rows.Close()

	var areas []RiskArea
	for rows.Next() {
		r, err := scanRiskArea(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan risk area: %w", err)
		}
		areas = append(areas, r)
	}
	return areas, rows.Err()
}

// FindRiskAreasTouchingPath returns risk areas that overlap with a given path and line range.
func (s *Store) FindRiskAreasTouchingPath(ctx context.Context, tenantID, owner, repo, path string, lineStart, lineEnd int64) ([]RiskArea, error) {
	if tenantID == "" || owner == "" || repo == "" || path == "" || lineStart <= 0 || lineEnd < lineStart {
		return nil, errors.New("store: FindRiskAreasTouchingPath: empty key")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+riskAreaColumns+`
		FROM risk_areas
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND path = $4
		  AND line_end >= $5 AND line_start <= $6
		ORDER BY line_start
	`, tenantID, owner, repo, path, lineStart, lineEnd)
	if err != nil {
		return nil, fmt.Errorf("store: find risk areas touching path: %w", err)
	}
	defer rows.Close()

	var areas []RiskArea
	for rows.Next() {
		r, err := scanRiskArea(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan risk area: %w", err)
		}
		areas = append(areas, r)
	}
	return areas, rows.Err()
}

// CreateRiskArea inserts a new risk area.
func (s *Store) CreateRiskArea(ctx context.Context, r RiskArea) (RiskArea, error) {
	if r.TenantID == "" || r.Owner == "" || r.Repo == "" || r.Path == "" ||
		r.LineStart <= 0 || r.LineEnd < r.LineStart || r.FixingPR == "" ||
		r.BugKind == "" || r.SeverityAtFix == "" {
		return RiskArea{}, errors.New("store: CreateRiskArea: empty key")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO risk_areas (
			tenant_id, owner, repo, path, line_start, line_end,
			fixing_pr, bug_kind, severity_at_fix, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (tenant_id, owner, repo, path, line_start, line_end) DO NOTHING
		RETURNING `+riskAreaColumns,
		r.TenantID, r.Owner, r.Repo, r.Path, r.LineStart, r.LineEnd,
		r.FixingPR, r.BugKind, r.SeverityAtFix, now)
	saved, err := scanRiskArea(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// Conflict means it already exists; fetch and return it.
			return s.GetRiskArea(ctx, r.TenantID, r.Owner, r.Repo, r.Path, r.LineStart, r.LineEnd)
		}
		return RiskArea{}, fmt.Errorf("store: create risk area: %w", err)
	}
	return saved, nil
}