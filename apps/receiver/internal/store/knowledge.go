package store

// BOOP-575 (#1085): durable knowledge entries from the learning
// runner.
//
// One entry is one thing Boop learned about a confirmed theme, with
// provenance: the run it came from, the ticket or commit it came
// from (and the pull request when one is present), when it was
// learned, and the runner's confidence. The trust envelope in
// docs/references/2026-12-24-learning-trust-envelope.md settles the
// recording rules this store enforces:
//
//   - no run behind an entry, no entry: the run must exist and
//     belong to the entry's tenant;
//   - only a confirmed theme holds entries;
//   - an impact claim needs pull-request or ticket evidence behind
//     it — a direct push to the base branch records provenance with
//     an empty impact, never a claim;
//   - goal progress is recorded only against a goal that carries
//     acceptance criteria; unmeasured progress is omitted by the
//     runner and refused here.
//
// Recording an entry also groups one theme_entries row under the
// theme in the same transaction, so the theme list's entry count
// (which counts theme_entries) stays truthful.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ErrInvalidKnowledgeEntry is returned when an entry fails input
// validation: missing provenance, an impact claim without evidence,
// goal progress without a goal, or a confidence outside [0, 1].
var ErrInvalidKnowledgeEntry = errors.New("store: invalid knowledge entry")

// KnowledgeEntry is one durable record of what the learning runner
// learned about a theme.
type KnowledgeEntry struct {
	ID           string    `json:"id"`
	TenantID     string    `json:"tenant_id"`
	ThemeID      string    `json:"theme_id"`
	RunID        string    `json:"run_id"`
	TicketID     string    `json:"ticket_id,omitempty"`
	CommitSHA    string    `json:"commit_sha,omitempty"`
	PRRef        string    `json:"pr_ref,omitempty"`
	Body         string    `json:"body"`
	Impact       string    `json:"impact,omitempty"`
	GoalID       string    `json:"goal_id,omitempty"`
	GoalProgress string    `json:"goal_progress,omitempty"`
	Confidence   float64   `json:"confidence"`
	LearnedAt    time.Time `json:"learned_at"`
}

// RecordKnowledgeEntryParams carries the fields of one entry a
// learning run reports. TicketID and CommitSHA are the attribution
// floor's either/or: at least one must be set.
type RecordKnowledgeEntryParams struct {
	TenantID     string
	ThemeID      string
	RunID        string
	TicketID     string
	CommitSHA    string
	PRRef        string
	Body         string
	Impact       string
	GoalID       string
	GoalProgress string
	Confidence   float64
}

const knowledgeEntrySelectColumns = `id, tenant_id, theme_id, run_id, ticket_id,
	commit_sha, pr_ref, body, impact, goal_id, goal_progress, confidence, learned_at`

func scanKnowledgeEntry(sc rowScanner) (KnowledgeEntry, error) {
	var e KnowledgeEntry
	var learnedAt time.Time
	if err := sc.Scan(
		&e.ID, &e.TenantID, &e.ThemeID, &e.RunID, &e.TicketID,
		&e.CommitSHA, &e.PRRef, &e.Body, &e.Impact, &e.GoalID,
		&e.GoalProgress, &e.Confidence, &learnedAt,
	); err != nil {
		return KnowledgeEntry{}, err
	}
	e.LearnedAt = learnedAt.UTC()
	return e, nil
}

// RecordKnowledgeEntry stores one learning runner entry under a
// confirmed theme. Every provenance rule in the file header is
// checked here, at the store boundary, so no caller can record an
// entry the envelope forbids.
func (s *Store) RecordKnowledgeEntry(ctx context.Context, p RecordKnowledgeEntryParams) (KnowledgeEntry, error) {
	p.TenantID = strings.TrimSpace(p.TenantID)
	p.ThemeID = strings.TrimSpace(p.ThemeID)
	p.RunID = strings.TrimSpace(p.RunID)
	p.TicketID = strings.TrimSpace(p.TicketID)
	p.CommitSHA = strings.TrimSpace(p.CommitSHA)
	p.PRRef = strings.TrimSpace(p.PRRef)
	p.Body = strings.TrimSpace(p.Body)
	p.Impact = strings.TrimSpace(p.Impact)
	p.GoalID = strings.TrimSpace(p.GoalID)
	p.GoalProgress = strings.TrimSpace(p.GoalProgress)

	if p.TenantID == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: empty tenant_id", ErrInvalidKnowledgeEntry)
	}
	if p.ThemeID == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: empty theme_id", ErrInvalidKnowledgeEntry)
	}
	if p.RunID == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: an entry with no run behind it is not recorded", ErrInvalidKnowledgeEntry)
	}
	if p.Body == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: empty body", ErrInvalidKnowledgeEntry)
	}
	if p.TicketID == "" && p.CommitSHA == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: an entry needs a ticket or a commit behind it", ErrInvalidKnowledgeEntry)
	}
	if p.Impact != "" && p.TicketID == "" && p.PRRef == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: an impact claim needs pull-request or ticket evidence", ErrInvalidKnowledgeEntry)
	}
	if p.GoalProgress != "" && p.GoalID == "" {
		return KnowledgeEntry{}, fmt.Errorf("%w: goal progress needs a goal", ErrInvalidKnowledgeEntry)
	}
	if !(p.Confidence >= 0 && p.Confidence <= 1) {
		return KnowledgeEntry{}, fmt.Errorf("%w: confidence %v is outside [0, 1]", ErrInvalidKnowledgeEntry, p.Confidence)
	}

	theme, err := s.GetTheme(ctx, p.TenantID, p.ThemeID)
	if err != nil {
		return KnowledgeEntry{}, err
	}
	if theme.State != ThemeStateConfirmed {
		return KnowledgeEntry{}, fmt.Errorf("%w: theme %s is %s", ErrThemeNotConfirmed, p.ThemeID, theme.State)
	}

	run, err := s.GetRun(ctx, p.RunID)
	if err != nil {
		if errors.Is(err, ErrUnknownRun) {
			return KnowledgeEntry{}, fmt.Errorf("%w: unknown run %q", ErrInvalidKnowledgeEntry, p.RunID)
		}
		return KnowledgeEntry{}, err
	}
	if run.TenantID != p.TenantID {
		return KnowledgeEntry{}, fmt.Errorf("%w: run %q belongs to another tenant", ErrInvalidKnowledgeEntry, p.RunID)
	}

	if p.TicketID != "" {
		if _, err := s.GetTicket(ctx, p.TenantID, p.TicketID); err != nil {
			return KnowledgeEntry{}, err
		}
	}

	if p.GoalID != "" {
		goal, err := s.GetGoal(ctx, p.TenantID, p.GoalID)
		if err != nil {
			return KnowledgeEntry{}, err
		}
		if len(goal.Criteria) == 0 {
			return KnowledgeEntry{}, fmt.Errorf("%w: goal %s carries no criteria to measure against", ErrInvalidKnowledgeEntry, p.GoalID)
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return KnowledgeEntry{}, fmt.Errorf("store: record knowledge entry begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC().Truncate(time.Microsecond)
	row := tx.QueryRowContext(ctx, `
		INSERT INTO knowledge_entries (
			id, tenant_id, theme_id, run_id, ticket_id, commit_sha,
			pr_ref, body, impact, goal_id, goal_progress, confidence,
			learned_at
		)
		SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
		FROM themes
		WHERE tenant_id = $2 AND id = $3 AND state = 'confirmed'
		RETURNING `+knowledgeEntrySelectColumns,
		uuid.NewString(), p.TenantID, p.ThemeID, p.RunID, p.TicketID,
		p.CommitSHA, p.PRRef, p.Body, p.Impact, p.GoalID, p.GoalProgress,
		p.Confidence, now,
	)
	entry, err := scanKnowledgeEntry(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// The guarded insert landed nothing: the theme left
			// the confirmed state (or the tenant) between the
			// check above and the write.
			return KnowledgeEntry{}, fmt.Errorf("%w: theme %s is not confirmed", ErrThemeNotConfirmed, p.ThemeID)
		}
		return KnowledgeEntry{}, fmt.Errorf("store: insert knowledge entry: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO theme_entries (id, theme_id, tenant_id, grouped_under, created_at)
		VALUES ($1, $2, $3, $4, $5)
	`, uuid.NewString(), entry.ThemeID, entry.TenantID, theme.Title,
		entry.LearnedAt.UTC().Format(time.RFC3339Nano)); err != nil {
		return KnowledgeEntry{}, fmt.Errorf("store: insert theme entry for knowledge entry: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return KnowledgeEntry{}, fmt.Errorf("store: record knowledge entry commit: %w", err)
	}
	return entry, nil
}

// ListKnowledgeEntries returns a tenant's entries under one theme,
// newest first. An unknown theme is ErrUnknownTheme: a failed
// lookup fails closed, never an empty success.
func (s *Store) ListKnowledgeEntries(ctx context.Context, tenantID, themeID string) ([]KnowledgeEntry, error) {
	if _, err := s.GetTheme(ctx, tenantID, themeID); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+knowledgeEntrySelectColumns+`
		FROM knowledge_entries
		WHERE tenant_id = $1 AND theme_id = $2
		ORDER BY learned_at DESC, id DESC
	`, tenantID, themeID)
	if err != nil {
		return nil, fmt.Errorf("store: list knowledge entries: %w", err)
	}
	defer rows.Close()

	out := make([]KnowledgeEntry, 0)
	for rows.Next() {
		entry, err := scanKnowledgeEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan knowledge entry: %w", err)
		}
		out = append(out, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: knowledge entry rows: %w", err)
	}
	return out, nil
}
