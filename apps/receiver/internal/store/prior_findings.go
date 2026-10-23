package store

// Prior-findings classification (BOOP-96).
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
// KNOWN DEFECT (BOOP-67, not fixed here): the classifier is mechanical and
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
	return s.RecordPriorFindingsWithTransitions(ctx, runID, rows, nil)
}

// PriorFindingTransition is one classification-driven state
// change (BOOP-123): the runner's verdict for a prior finding it
// could match to a pr_findings fingerprint. Rows without a
// fingerprint make no transition — the safe direction to be
// wrong in, per the ticket's no-auto-resolve-on-fingerprint-match
// rule inverted: a match is a candidate, the verdict is the act.
type PriorFindingTransition struct {
	FindingID   string
	Fingerprint string
	Status      string
}

// RecordPriorFindingsWithTransitions persists the runner's
// classification (BOOP-96's prior_findings rows, ON CONFLICT DO
// NOTHING) and, in the same transaction, applies BOOP-123's
// pr_findings state transitions for the rows that are NEW in
// this batch.
//
// The claim gate is the idempotency mechanism: only a finding whose
// classification row this transaction actually inserted (INSERT ...
// ON CONFLICT DO NOTHING RETURNING) drives its state transition. A
// retried POST re-inserts nothing, so it re-transitions nothing; two
// concurrent POSTs of the same run conflict on the (run_id,
// finding_id) key, so exactly one of them claims each finding; and a
// finding repeated inside one payload is claimed — and therefore
// transitioned — once. Both counter paths need that
// once-per-(run, finding) bar: a still-open verdict leaves no
// row-state mark of its own, so without the claim a repeat would bump
// ignored_count twice. A batch that fails mid-way rolls both halves
// back, so the runner's retry re-applies the whole thing.
// Out-of-order deliveries cannot re-open a finding a newer run
// resolved, because the stale batch's rows already exist by then. A
// transition whose FindingID never appears in the batch's rows is
// ignored: the signature reads rows plus independent transitions, but
// both lists derive from one payload, and the gate deliberately
// refuses to transition a finding the batch did not classify.
//
// The transition keeps a stricter bar than the retrospective
// signal: only a `fixed` verdict resolves (stamping
// resolved_run_id + resolved_at) and `still-open` re-opens
// (clearing the resolution anchors — a stale "resolved by run X"
// on an open row would lie); `not-verifiable` leaves state
// untouched and bumps nothing, because an unknown verdict is not
// a resolution and a classifier bug must not close a customer's
// finding. resolve_attempts bumps once per applied transition so
// BOOP-125's retry machinery and an operator can see a thread
// that will not resolve.
func (s *Store) RecordPriorFindingsWithTransitions(ctx context.Context, runID string, rows []PriorFinding, transitions []PriorFindingTransition) error {
	if runID == "" {
		return fmt.Errorf("store: RecordPriorFindings: empty run_id")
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

	// The claim: insert the batch's classification rows first and keep
	// the findings this transaction actually inserted (ON CONFLICT
	// DO NOTHING RETURNING). Only a claimed finding drives its state
	// transition below — see the function comment for why the gate is
	// an insert, not a probe.
	claimed := make(map[string]bool, len(rows))
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO prior_findings (run_id, finding_id, status, rationale)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT(run_id, finding_id) DO NOTHING
		RETURNING finding_id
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
		var inserted string
		switch err := stmt.QueryRowContext(ctx,
			runID, r.FindingID, r.Status, nullStringPtr(r.Rationale),
		).Scan(&inserted); {
		case err == nil:
			claimed[r.FindingID] = true
		case errors.Is(err, sql.ErrNoRows):
			// Already landed: not claimed, so its transition is
			// skipped too.
		default:
			return fmt.Errorf("store: insert prior_finding %s/%s: %w", runID, r.FindingID, err)
		}
	}

	// The transitions' tenant scope comes from the run row: the
	// pr_findings key is (tenant_id, owner, repo, pr_number).
	if len(transitions) > 0 {
		var tenantID, owner, repo string
		var prNumber int64
		if err := tx.QueryRowContext(ctx,
			`SELECT COALESCE(tenant_id, ''), owner, repo, pr_number FROM runs WHERE id = $1`,
			runID,
		).Scan(&tenantID, &owner, &repo, &prNumber); err != nil {
			return fmt.Errorf("store: prior findings run scope: %w", err)
		}
		// The claim is per (run, finding) row, but a payload can carry
		// the same finding twice; each entry would pass the claim check
		// and bump its counter. One verdict per finding per batch.
		handled := make(map[string]bool, len(transitions))
		for _, tr := range transitions {
			if !claimed[tr.FindingID] || tr.Fingerprint == "" || handled[tr.FindingID] {
				continue
			}
			handled[tr.FindingID] = true
			switch tr.Status {
			case PriorStatusFixed:
				if _, err := tx.ExecContext(ctx, `
					UPDATE pr_findings SET
						state = 'resolved', resolved_run_id = $5, resolved_at = $6,
						resolve_attempts = resolve_attempts + 1,
						addressed_count = addressed_count + 1
					WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
					  AND `+prFindingIdentityMatch(7)+`
					  AND NOT (state = 'resolved' AND resolved_run_id = $5)
				`, tenantID, owner, repo, prNumber,
					runID, time.Now().UTC().Format(time.RFC3339Nano), tr.Fingerprint,
				); err != nil {
					return fmt.Errorf("store: pr_finding resolve %s: %w", tr.FindingID, err)
				}
			case PriorStatusStillOpen:
				if _, err := tx.ExecContext(ctx, `
					UPDATE pr_findings SET
						state = 'open', resolved_run_id = NULL, resolved_at = NULL,
						-- BOOP-318: every still-open verdict is an ignore,
						-- but resolve_attempts keeps its old meaning: one
						-- bump per real state transition, not per report.
						-- The verdict-per-report side is deduped by the
						-- claim gate above: one bump per (run, finding),
						-- so a redelivered or duplicated batch cannot
						-- push a lens past the floor early. The state
						-- write and the counters share one statement on
						-- purpose — a verdict is one event, and a split
						-- write would let a later edit advance the state
						-- without its counters.
						resolve_attempts = resolve_attempts +
							CASE WHEN state <> 'open' THEN 1 ELSE 0 END,
						ignored_count = ignored_count + 1
					WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
					  AND `+prFindingIdentityMatch(5)+`
				`, tenantID, owner, repo, prNumber, tr.Fingerprint,
				); err != nil {
					return fmt.Errorf("store: pr_finding reopen %s: %w", tr.FindingID, err)
				}
			default:
				// not-verifiable: no transition, no bump. An
				// unknown verdict is not a resolution.
			}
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
// stratum selects on (BOOP-99): `fixed = 0 AND still_open >= 1`.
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
// validate.ts. It exists so a runner built before BOOP-96 still populates
// a populated column — a retrospective filtering on reject_stage must not
// see a hole just because the Job predates the field.
//
// An unrecognized prefix returns "" (column stays NULL). Guessing would
// poison the rollup, which is the one thing BOOP-98's CHECK constraints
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
	case strings.HasPrefix(reason, "adversary:"):
		return RejectStageAdversary
	}
	return ""
}

// The six reject_stage values. These are the join keys a retrospective
// groups by; treat them as an enum even though the column carries no CHECK
// (a NULL is legitimate — a runner may post a rejection with no stage).
const (
	RejectStageNoAnchor          = "kill_filter.no_anchor"
	RejectStageTooShort          = "kill_filter.too_short"
	RejectStageValidatorRejected = "validator.rejected"
	RejectStageNotInDiff         = "validator.not_in_diff"
	RejectStageReGate            = "repag.re_gate"
	// BOOP-317: the independent adversary pass, distinct from the
	// validator so a retrospective can tell the two opinions apart.
	RejectStageAdversary = "adversary.rejected"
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
