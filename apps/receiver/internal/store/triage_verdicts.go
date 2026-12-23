package store

// BOOP-571 (#1081): durable triage verdicts keyed by run_id and linked
// to a tenant's ticket.
//
// Each triage verdict is a machine-readable outcome (`triaged` or
// `not_run`) with explicit reproduction, bug, and actionability flags,
// a non-empty reason, supporting evidence strings, and an optional
// next_profile handoff (e.g. `planning`).
//
// RecordTriageVerdict runs in one transaction: it verifies the target
// ticket exists under the same tenant, upserts the verdict idempotently
// on run_id, and transitions the ticket's state to the verdict outcome
// when the ticket is still in an intake/triage state (`new`, `not_run`,
// `triaged`), preserving advanced or terminal states (`planned`,
// `in_review`, `done`, `closed`).

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Closed triage verdict outcome vocabulary. Every value is a valid
// TicketState (`triaged` or `not_run`).
const (
	TriageOutcomeTriaged = string(TicketStateTriaged)
	TriageOutcomeNotRun  = string(TicketStateNotRun)
)

// Sentinel errors for triage verdict operations.
var (
	ErrInvalidTriageVerdict = errors.New("store: invalid triage verdict")
	ErrUnknownTriageVerdict = errors.New("store: unknown triage verdict")
)

// triageVerdictSelectColumns is the shared 12-column projection read by
// scanTriageVerdict across every query and RETURNING clause.
const triageVerdictSelectColumns = `id, tenant_id, ticket_id, run_id, outcome,
	reproducible, is_bug, is_actionable, reason, evidence_json, next_profile, recorded_at`

// TriageVerdict is one row in ticket_triage_verdicts.
type TriageVerdict struct {
	ID           string    `json:"id"`
	TenantID     string    `json:"tenant_id"`
	TicketID     string    `json:"ticket_id"`
	RunID        string    `json:"run_id"`
	Outcome      string    `json:"outcome"`
	Reproducible bool      `json:"reproducible"`
	IsBug        bool      `json:"is_bug"`
	IsActionable bool      `json:"is_actionable"`
	Reason       string    `json:"reason"`
	Evidence     []string  `json:"evidence"`
	NextProfile  string    `json:"next_profile,omitempty"`
	RecordedAt   time.Time `json:"recorded_at"`
}

// ValidTriageOutcome reports whether outcome is in the closed triage
// verdict outcome vocabulary (`triaged` or `not_run`).
func ValidTriageOutcome(outcome string) bool {
	return outcome == TriageOutcomeTriaged || outcome == TriageOutcomeNotRun
}

func validateTriageVerdict(v TriageVerdict) error {
	if strings.TrimSpace(v.TenantID) == "" {
		return fmt.Errorf("%w: empty tenant_id", ErrInvalidTriageVerdict)
	}
	if strings.TrimSpace(v.TicketID) == "" {
		return fmt.Errorf("%w: empty ticket_id", ErrInvalidTriageVerdict)
	}
	if strings.TrimSpace(v.RunID) == "" {
		return fmt.Errorf("%w: empty run_id", ErrInvalidTriageVerdict)
	}
	if !ValidTriageOutcome(v.Outcome) {
		return fmt.Errorf("%w: invalid outcome %q (want triaged or not_run)", ErrInvalidTriageVerdict, v.Outcome)
	}
	if strings.TrimSpace(v.Reason) == "" {
		return fmt.Errorf("%w: empty reason", ErrInvalidTriageVerdict)
	}
	if v.NextProfile != "" && !ValidFacet(v.NextProfile) {
		return fmt.Errorf("%w: unknown next_profile %q", ErrInvalidTriageVerdict, v.NextProfile)
	}
	return nil
}

func scanTriageVerdict(sc rowScanner) (TriageVerdict, error) {
	var (
		v            TriageVerdict
		evidenceJSON []byte
		recordedAt   time.Time
	)
	if err := sc.Scan(
		&v.ID, &v.TenantID, &v.TicketID, &v.RunID, &v.Outcome,
		&v.Reproducible, &v.IsBug, &v.IsActionable, &v.Reason,
		&evidenceJSON, &v.NextProfile, &recordedAt,
	); err != nil {
		return TriageVerdict{}, err
	}
	if len(evidenceJSON) > 0 {
		if err := json.Unmarshal(evidenceJSON, &v.Evidence); err != nil {
			return TriageVerdict{}, fmt.Errorf("parse evidence_json: %w", err)
		}
	}
	if v.Evidence == nil {
		v.Evidence = []string{}
	}
	v.RecordedAt = recordedAt.UTC()
	return v, nil
}

// RecordTriageVerdict atomically persists (or idempotently updates on
// run_id) a triage verdict and transitions the linked ticket's state to
// v.Outcome (`triaged` or `not_run`) when the ticket is still in an
// intake or triage state.
//
// Returns ErrInvalidTriageVerdict on malformed input or if run_id is
// already bound to a different (tenant_id, ticket_id), and
// ErrTicketNotFound when the target ticket does not exist under
// v.TenantID.
func (s *Store) RecordTriageVerdict(ctx context.Context, v TriageVerdict) (TriageVerdict, error) {
	v.TenantID = strings.TrimSpace(v.TenantID)
	v.TicketID = strings.TrimSpace(v.TicketID)
	v.RunID = strings.TrimSpace(v.RunID)
	v.Outcome = strings.TrimSpace(v.Outcome)
	v.Reason = strings.TrimSpace(v.Reason)
	v.NextProfile = strings.TrimSpace(v.NextProfile)
	if err := validateTriageVerdict(v); err != nil {
		return TriageVerdict{}, err
	}
	id := strings.TrimSpace(v.ID)
	if id == "" {
		id = uuid.NewString()
	}
	evidence := make([]string, 0, len(v.Evidence))
	for _, item := range v.Evidence {
		if trimmed := strings.TrimSpace(item); trimmed != "" {
			evidence = append(evidence, trimmed)
		}
	}
	evidenceBytes, err := json.Marshal(evidence)
	if err != nil {
		return TriageVerdict{}, fmt.Errorf("store: marshal triage evidence: %w", err)
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	recordedAt := now
	if !v.RecordedAt.IsZero() {
		recordedAt = v.RecordedAt.UTC().Truncate(time.Microsecond)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return TriageVerdict{}, fmt.Errorf("store: record triage verdict begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var currentState string
	if err := tx.QueryRowContext(ctx, `
		SELECT state
		FROM tickets
		WHERE tenant_id = $1 AND id = $2
		FOR UPDATE
	`, v.TenantID, v.TicketID).Scan(&currentState); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TriageVerdict{}, ErrTicketNotFound
		}
		return TriageVerdict{}, fmt.Errorf("store: lock ticket for triage verdict: %w", err)
	}

	row := tx.QueryRowContext(ctx, `
		INSERT INTO ticket_triage_verdicts (
			id, tenant_id, ticket_id, run_id, outcome,
			reproducible, is_bug, is_actionable, reason,
			evidence_json, next_profile, recorded_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
		ON CONFLICT (run_id) DO UPDATE SET
			outcome       = excluded.outcome,
			reproducible  = excluded.reproducible,
			is_bug        = excluded.is_bug,
			is_actionable = excluded.is_actionable,
			reason        = excluded.reason,
			evidence_json = excluded.evidence_json,
			next_profile  = excluded.next_profile,
			recorded_at   = excluded.recorded_at
		WHERE ticket_triage_verdicts.tenant_id = excluded.tenant_id
		  AND ticket_triage_verdicts.ticket_id = excluded.ticket_id
		RETURNING `+triageVerdictSelectColumns,
		id, v.TenantID, v.TicketID, v.RunID, v.Outcome,
		v.Reproducible, v.IsBug, v.IsActionable, v.Reason,
		string(evidenceBytes), v.NextProfile, recordedAt,
	)
	stored, err := scanTriageVerdict(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TriageVerdict{}, fmt.Errorf("%w: run_id %q already recorded for a different ticket or tenant", ErrInvalidTriageVerdict, v.RunID)
		}
		return TriageVerdict{}, fmt.Errorf("store: upsert triage verdict: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE tickets
		SET state = CASE
				WHEN state IN ('new', 'not_run', 'triaged') THEN $3
				ELSE state
			END,
			updated_at = $4
		WHERE tenant_id = $1 AND id = $2
	`, v.TenantID, v.TicketID, v.Outcome, now); err != nil {
		return TriageVerdict{}, fmt.Errorf("store: transition ticket state from triage verdict: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return TriageVerdict{}, fmt.Errorf("store: record triage verdict commit: %w", err)
	}
	return stored, nil
}

// GetLatestTriageVerdict returns the most recent triage verdict for
// (tenantID, ticketID), or ErrUnknownTriageVerdict if none exists.
func (s *Store) GetLatestTriageVerdict(ctx context.Context, tenantID, ticketID string) (TriageVerdict, error) {
	if tenantID == "" || ticketID == "" {
		return TriageVerdict{}, ErrUnknownTriageVerdict
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+triageVerdictSelectColumns+`
		FROM ticket_triage_verdicts
		WHERE tenant_id = $1 AND ticket_id = $2
		ORDER BY recorded_at DESC, id DESC
		LIMIT 1
	`, tenantID, ticketID)
	out, err := scanTriageVerdict(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TriageVerdict{}, ErrUnknownTriageVerdict
		}
		return TriageVerdict{}, fmt.Errorf("store: get latest triage verdict: %w", err)
	}
	return out, nil
}

// GetTriageVerdictByRunID returns the triage verdict recorded for runID,
// or ErrUnknownTriageVerdict if none exists.
func (s *Store) GetTriageVerdictByRunID(ctx context.Context, runID string) (TriageVerdict, error) {
	if runID == "" {
		return TriageVerdict{}, ErrUnknownTriageVerdict
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+triageVerdictSelectColumns+`
		FROM ticket_triage_verdicts
		WHERE run_id = $1
	`, runID)
	out, err := scanTriageVerdict(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TriageVerdict{}, ErrUnknownTriageVerdict
		}
		return TriageVerdict{}, fmt.Errorf("store: get triage verdict by run: %w", err)
	}
	return out, nil
}

// GetLatestTriageVerdictsByTicketIDs batch-loads the newest triage
// verdict for each requested ticketID within tenantID.
func (s *Store) GetLatestTriageVerdictsByTicketIDs(ctx context.Context, tenantID string, ticketIDs []string) (map[string]TriageVerdict, error) {
	out := make(map[string]TriageVerdict, len(ticketIDs))
	if tenantID == "" || len(ticketIDs) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(ticketIDs))
	args := make([]any, 0, len(ticketIDs)+1)
	args = append(args, tenantID)
	for i, id := range ticketIDs {
		placeholders[i] = fmt.Sprintf("$%d", i+2)
		args = append(args, id)
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT ON (ticket_id) `+triageVerdictSelectColumns+`
		FROM ticket_triage_verdicts
		WHERE tenant_id = $1 AND ticket_id IN (`+strings.Join(placeholders, ",")+`)
		ORDER BY ticket_id, recorded_at DESC, id DESC
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: batch get latest triage verdicts: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		v, err := scanTriageVerdict(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan latest triage verdict: %w", err)
		}
		out[v.TicketID] = v
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: batch get latest triage verdicts rows: %w", err)
	}
	return out, nil
}
