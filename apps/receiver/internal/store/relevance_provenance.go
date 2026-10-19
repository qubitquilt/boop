package store

// relevance_provenance (BOOP-325): the "team accepted/rejected
// before" signal. One row per (tenant, finding_key) recording the
// team's prior verdict on a semantically identical finding. The
// finding_key is the line-independent identity from BOOP-301 (lens
// | path | normalized snippet). verdict is 'accepted' | 'rejected' |
// 'revised'; the finding_facts JSON stores the headline and rationale
// at decision time so a future reviewer can see what the team saw.
// This table is the substrate for the "previously addressed" nudge
// in the validator and the addressed-detection learning loop
// (BOOP-318).

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// RelevanceProvenance is one provenance record.
type RelevanceProvenance struct {
	TenantID   string `json:"tenant_id"`
	FindingKey string `json:"finding_key"`
	Verdict    string `json:"verdict"` // accepted | rejected | revised
	// FindingFacts is the raw JSON the team saw at decision time —
	// the headline, the rationale, the location. The column is
	// JSONB, so the value is carried as raw JSON rather than a
	// string every reader has to re-parse.
	FindingFacts json.RawMessage `json:"finding_facts"`
	DecidedBy    string          `json:"decided_by"` // GitHub login
	DecidedAt    time.Time       `json:"decided_at"`
}

// ErrUnknownRelevanceProvenance means the finding_key has no provenance for the tenant.
var ErrUnknownRelevanceProvenance = errors.New("store: unknown relevance provenance")

const relevanceProvenanceColumns = `tenant_id, finding_key, verdict, finding_facts, decided_by, decided_at`

// scanRelevanceProvenance scans one row.
//
// finding_facts is a JSONB column and comes off the driver as
// text; decided_at is RFC3339Nano text like every other time
// column in the store.
func scanRelevanceProvenance(row interface{ Scan(...any) error }) (RelevanceProvenance, error) {
	var r RelevanceProvenance
	var facts string
	var decidedAt string
	if err := row.Scan(&r.TenantID, &r.FindingKey, &r.Verdict, &facts, &r.DecidedBy, &decidedAt); err != nil {
		return RelevanceProvenance{}, err
	}
	r.FindingFacts = json.RawMessage(facts)
	decided, err := parseTimeCol(decidedAt)
	if err != nil {
		return RelevanceProvenance{}, fmt.Errorf("decided_at: %w", err)
	}
	r.DecidedAt = decided
	return r, nil
}

// GetRelevanceProvenance returns the provenance for a finding key, or ErrUnknownRelevanceProvenance.
func (s *Store) GetRelevanceProvenance(ctx context.Context, tenantID, findingKey string) (RelevanceProvenance, error) {
	if tenantID == "" || findingKey == "" {
		return RelevanceProvenance{}, ErrUnknownRelevanceProvenance
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+relevanceProvenanceColumns+`
		FROM relevance_provenance
		WHERE tenant_id = $1 AND finding_key = $2
	`, tenantID, findingKey)
	r, err := scanRelevanceProvenance(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RelevanceProvenance{}, ErrUnknownRelevanceProvenance
		}
		return RelevanceProvenance{}, fmt.Errorf("store: scan relevance provenance: %w", err)
	}
	return r, nil
}

// UpsertRelevanceProvenance inserts or updates a provenance record.
//
// finding_facts is written as JSONB. An empty document would be
// invalid JSONB, so the empty case is normalized to `{}` here —
// the same default the column carries.
func (s *Store) UpsertRelevanceProvenance(ctx context.Context, r RelevanceProvenance) (RelevanceProvenance, error) {
	if r.TenantID == "" || r.FindingKey == "" || r.Verdict == "" || r.DecidedBy == "" {
		return RelevanceProvenance{}, errors.New("store: UpsertRelevanceProvenance: empty key")
	}
	facts := r.FindingFacts
	if len(facts) == 0 {
		facts = json.RawMessage("{}")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO relevance_provenance (
			tenant_id, finding_key, verdict, finding_facts, decided_by, decided_at
		) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
		ON CONFLICT (tenant_id, finding_key) DO UPDATE SET
			verdict       = excluded.verdict,
			finding_facts = excluded.finding_facts,
			decided_by    = excluded.decided_by,
			decided_at    = excluded.decided_at
		RETURNING `+relevanceProvenanceColumns,
		r.TenantID, r.FindingKey, r.Verdict, string(facts), r.DecidedBy, now)
	saved, err := scanRelevanceProvenance(row)
	if err != nil {
		return RelevanceProvenance{}, fmt.Errorf("store: upsert relevance provenance: %w", err)
	}
	return saved, nil
}

// ListRelevanceProvenance returns all provenance records for a tenant.
func (s *Store) ListRelevanceProvenance(ctx context.Context, tenantID string) ([]RelevanceProvenance, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListRelevanceProvenance: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+relevanceProvenanceColumns+`
		FROM relevance_provenance
		WHERE tenant_id = $1
		ORDER BY decided_at DESC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list relevance provenance: %w", err)
	}
	defer rows.Close()

	var results []RelevanceProvenance
	for rows.Next() {
		r, err := scanRelevanceProvenance(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan relevance provenance: %w", err)
		}
		results = append(results, r)
	}
	return results, rows.Err()
}
