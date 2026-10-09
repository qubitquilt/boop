package store

// Prior-findings classification (BOOP-347).
//
// "Did the author act on what Boop flagged?" is the recall-and-action half
// of review effectiveness. The runner's classifyPriorFindings has always
// computed exactly this and then dropped it: the result reached
// prior-findings.json in the local bundle only, so a retrospective in
// production could not see it. These helpers make it a column.
//
// One row per (run_id, finding_id), where finding_id names a finding from a
// PRIOR run — not a row this run created. It is deliberately not a FK:
// the prior run may have been pruned by the 365-day retention sweep, and a
// FK would turn that into a write failure.
//
// KNOWN DEFECT (BOOP-317, not fixed here): the classifier is mechanical and
// line-anchored. A line-anchored in-place fix falls outside its ±5 window
// and is recorded as still-open even though the author fixed it. This
// ticket starts persisting the signal; it does not correct it. Until 317
// lands, read `fixed` as a floor, not a count.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// PriorFindingStatus is the runner's three-bucket vocabulary
// (PriorFindingStatus in apps/runner/src/types.ts).
const (
	PriorStatusFixed         = "fixed"
	PriorStatusStillOpen     = "still-open"
	PriorStatusNotVerifiable = "not-verifiable"
)

// PriorFinding is one classified prior finding for a run.
type PriorFinding struct {
	ID        int64     `json:"id"`
	RunID     string    `json:"run_id"`
	FindingID string    `json:"finding_id"`
	Status    string    `json:"status"`
	Rationale *string   `json:"rationale,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

// ValidPriorStatus reports whether s is one of the three buckets. An
// unrecognized status is dropped at the store boundary rather than coerced:
// the same discipline parseFeatureFlags uses in the runner, because a
// retrospective must never read a bucket the classifier did not produce.
func ValidPriorStatus(s string) bool {
	switch s {
	case PriorStatusFixed, PriorStatusStillOpen, PriorStatusNotVerifiable:
		return true
	}
	return false
}

// PriorFindingsSummary is the run-level rollup the runner POSTs alongside
// the rows, so the retrospective packet carries the denominator without
// aggregating.
type PriorFindingsSummary struct {
	Total         int `json:"total"`
	Fixed         int `json:"fixed"`
	StillOpen     int `json:"still_open"`
	NotVerifiable int `json:"not_verifiable"`
}

// ReplacePriorFindings atomically replaces the per-run classification.
//
// ON CONFLICT DO NOTHING rather than DO UPDATE: the runner POSTs this once
// per re-review, and a retried POST is a no-op rather than a second row.
// DELETE-first would be wrong here — unlike findings, a partial re-post
// should not erase a classification that already landed.
func (s *Store) ReplacePriorFindings(ctx context.Context, runID string, rows []PriorFinding) error {
	if runID == "" {
		return fmt.Errorf("store: ReplacePriorFindings: empty run_id")
	}
	if len(rows) == 0 {
		return nil
	}
	// The parent run must exist before the child row can reference it. An
	// explicit point-lookup rather than mapping the FK violation, matching
	// RecordTelemetry: the handler needs the ErrUnknownRun sentinel to
	// answer 202 so the runner retries, and a FK error message does not
	// carry that sentinel reliably across drivers.
	var exists int
	if err := s.db.QueryRowContext(ctx, `SELECT 1 FROM runs WHERE id = $1`, runID).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("store: prior findings for run %q: %w", runID, ErrUnknownRun)
		}
		return fmt.Errorf("store: prior findings run lookup: %w", err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin prior_findings tx: %w", err)
	}
	defer tx.Rollback()

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO prior_findings (run_id, finding_id, status, rationale)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT(run_id, finding_id) DO NOTHING
	`)
	if err != nil {
		return fmt.Errorf("store: prepare prior_findings: %w", err)
	}
	defer stmt.Close()
	for _, r := range rows {
		if r.FindingID == "" {
			return fmt.Errorf("store: insert prior_finding: empty finding_id")
		}
		if !ValidPriorStatus(r.Status) {
			// Dropped, not coerced — see ValidPriorStatus.
			continue
		}
		if _, err := stmt.ExecContext(ctx,
			runID, r.FindingID, r.Status, nullStringPtr(r.Rationale),
		); err != nil {
			return fmt.Errorf("store: insert prior_finding %s/%s: %w", runID, r.FindingID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit prior_findings: %w", err)
	}
	return nil
}

// PriorFindingsForRun returns the classification for one run, newest
// finding first within the run (deterministic ordering so a diff of two
// fetches is readable).
func (s *Store) PriorFindingsForRun(ctx context.Context, runID string) ([]PriorFinding, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, run_id, finding_id, status, rationale, created_at
		FROM prior_findings
		WHERE run_id = $1
		ORDER BY finding_id ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list prior_findings: %w", err)
	}
	defer rows.Close()
	var out []PriorFinding
	for rows.Next() {
		var p PriorFinding
		var rationale sql.NullString
		if err := rows.Scan(&p.ID, &p.RunID, &p.FindingID, &p.Status, &rationale, &p.CreatedAt); err != nil {
			return nil, fmt.Errorf("store: scan prior_finding: %w", err)
		}
		p.Rationale = nullStringFrom(rationale)
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: prior_findings rows: %w", err)
	}
	return out, nil
}

// PriorFindingsSummaryForRun aggregates the stored rows. Recomputed rather
// than read from a stored summary: the rows are the source of truth, and a
// stored counter that drifts from them is worse than a cheap GROUP BY.
func (s *Store) PriorFindingsSummaryForRun(ctx context.Context, runID string) (PriorFindingsSummary, error) {
	var out PriorFindingsSummary
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COUNT(*) FILTER (WHERE status = 'fixed'),
			COUNT(*) FILTER (WHERE status = 'still-open'),
			COUNT(*) FILTER (WHERE status = 'not-verifiable')
		FROM prior_findings
		WHERE run_id = $1
	`, runID).Scan(&out.Total, &out.Fixed, &out.StillOpen, &out.NotVerifiable)
	if err != nil {
		if err == sql.ErrNoRows {
			return PriorFindingsSummary{}, nil
		}
		return PriorFindingsSummary{}, fmt.Errorf("store: prior_findings summary: %w", err)
	}
	return out, nil
}

// PriorRollup is the per-run aggregate the sampler's prior_still_open
// stratum selects on (BOOP-350): `fixed = 0 AND still_open >= 1`.
type PriorRollup struct {
	RunID      string `json:"run_id"`
	Total      int    `json:"total"`
	Fixed      int    `json:"fixed"`
	StillOpen  int    `json:"still_open"`
	NotVerif   int    `json:"not_verifiable"`
	HasOpenFix bool   `json:"has_open_no_fixed"`
}

// HasPriorStillOpen reports whether run_id has at least one still-open prior
// finding and zero fixed ones — the prior_still_open eligibility rule, kept
// in one place so the sampler query and its tests cannot drift apart.
func (s *Store) HasPriorStillOpen(ctx context.Context, runID string) (bool, error) {
	var fixed, stillOpen int
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*) FILTER (WHERE status = 'fixed'),
			COUNT(*) FILTER (WHERE status = 'still-open')
		FROM prior_findings
		WHERE run_id = $1
	`, runID).Scan(&fixed, &stillOpen)
	if err != nil {
		return false, fmt.Errorf("store: prior still-open check: %w", err)
	}
	return fixed == 0 && stillOpen >= 1, nil
}

// RejectStageFromReason derives the machine-readable death stage from the
// free-text rejected_reason a runner sends.
//
// The runner stamps these prefixes at the point of death, so this mapping is
// the inverse of a set of literals that live in kill_filter.ts and
// validate.ts. It exists so a runner built before BOOP-347 still populates
// a populated column — a retrospective filtering on reject_stage must not
// see a hole just because the Job predates the field.
//
// An unrecognized prefix returns "" (column stays NULL). Guessing would
// poison the rollup, which is the one thing BOOP-349's CHECK constraints
// cannot catch.
func RejectStageFromReason(reason string) string {
	switch {
	case reason == "":
		return ""
	case reason == "no path:line":
		return RejectStageNoAnchor
	case strings.HasPrefix(reason, "body under ") &&
		digitsThenSuffix(reason[len("body under "):], " words"):
		return RejectStageTooShort
	case strings.HasPrefix(reason, "validator: "):
		return RejectStageValidatorRejected
	case reason == "path not in diff":
		return RejectStageNotInDiff
	case strings.HasPrefix(reason, "meta-review re-gate"), strings.HasPrefix(reason, "re-gate"):
		return RejectStageReGate
	}
	return ""
}

// The five reject_stage values. These are the join keys a retrospective
// groups by; treat them as an enum even though the column carries no CHECK
// (a NULL is legitimate — a runner may post a rejection with no stage).
const (
	RejectStageNoAnchor          = "kill_filter.no_anchor"
	RejectStageTooShort          = "kill_filter.too_short"
	RejectStageValidatorRejected = "validator.rejected"
	RejectStageNotInDiff         = "validator.not_in_diff"
	RejectStageReGate            = "repag.re_gate"
)

// digitsThenSuffix matches the "<N> words" tail of the kill filter's
// `body under 5 words` reason, which carries the configured minimum rather
// than a literal.
func digitsThenSuffix(s, suffix string) bool {
	if !strings.HasSuffix(s, suffix) {
		return false
	}
	digits := strings.TrimSuffix(s, suffix)
	if digits == "" {
		return false
	}
	for _, r := range digits {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}