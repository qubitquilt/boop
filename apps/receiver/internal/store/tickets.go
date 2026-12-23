package store

// BOOP-560 (#1070): first-class tickets and append-only adoption history.
//
// A ticket is a tenant-scoped work item (a GitHub issue, Linear issue, or
// authored item) with a frozen body, its SHA-256 hex digest (body_digest),
// a closed lifecycle state, and optional goal/theme adoption links.
//
// Redelivering the same (tenant_id, source, external_id) updates the existing
// row and recomputes body_digest without creating a duplicate or erasing
// existing adoption links. Adopting a ticket atomically updates tickets.goal_id
// (and optional theme_id) and appends a row to ticket_adoptions.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// TicketSource is the closed vocabulary for where a ticket originated.
type TicketSource string

const (
	TicketSourceGitHubIssue TicketSource = "github_issue"
	TicketSourceLinearIssue TicketSource = "linear_issue"
	TicketSourceAuthored    TicketSource = "authored"
)

// TicketState is the closed lifecycle vocabulary for a ticket.
type TicketState string

const (
	TicketStateNew      TicketState = "new"
	TicketStateNotRun   TicketState = "not_run"
	TicketStateTriaged  TicketState = "triaged"
	TicketStatePlanned  TicketState = "planned"
	TicketStateInReview TicketState = "in_review"
	TicketStateDone     TicketState = "done"
	TicketStateClosed   TicketState = "closed"
)

// Sentinel errors for ticket operations so HTTP handlers can distinguish
// 404 (not found) and 400 (invalid input) from 500 (transient DB faults).
var (
	ErrTicketNotFound = errors.New("store: ticket not found")
	ErrInvalidTicket  = errors.New("store: invalid ticket")
)

// ticketSelectColumns is the shared 16-column projection read by scanTicket
// across every ticket read and RETURNING clause to prevent scan drift.
const ticketSelectColumns = `id, tenant_id, source, external_id, state,
	title, body, body_digest, url, owner, repo, number,
	goal_id, theme_id, created_at, updated_at`

// ticketAdoptionSelectColumns is the shared 7-column projection read by
// scanTicketAdoption across adoption history queries.
const ticketAdoptionSelectColumns = `id, ticket_id, tenant_id, goal_id, theme_id, adopted_by, adopted_at`

// ValidTicketSource reports whether s is in the closed ticket source vocabulary.
func ValidTicketSource(s TicketSource) bool {
	switch s {
	case TicketSourceGitHubIssue, TicketSourceLinearIssue, TicketSourceAuthored:
		return true
	}
	return false
}

// ValidTicketState reports whether s is in the closed ticket state vocabulary.
func ValidTicketState(s TicketState) bool {
	switch s {
	case TicketStateNew, TicketStateNotRun, TicketStateTriaged,
		TicketStatePlanned, TicketStateInReview, TicketStateDone, TicketStateClosed:
		return true
	}
	return false
}

// ComputeTicketBodyDigest returns the lowercase SHA-256 hex digest of body.
func ComputeTicketBodyDigest(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

// Ticket is one row in the tickets table.
type Ticket struct {
	ID         string
	TenantID   string
	Source     TicketSource
	ExternalID string
	State      TicketState
	Title      string
	Body       string
	BodyDigest string
	URL        string
	Owner      string
	Repo       string
	Number     *int
	GoalID     *string
	ThemeID    *string
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// TicketAdoption is one append-only row in the ticket_adoptions table.
type TicketAdoption struct {
	ID        string
	TicketID  string
	TenantID  string
	GoalID    string
	ThemeID   *string
	AdoptedBy string
	AdoptedAt time.Time
}

// TicketFilter specifies optional filters for ListTickets.
type TicketFilter struct {
	Adopted *bool
	State   TicketState
	Source  TicketSource
	GoalID  string
}

func scanTicket(sc rowScanner) (Ticket, error) {
	var (
		t         Ticket
		source    string
		state     string
		number    sql.NullInt64
		goalID    sql.NullString
		themeID   sql.NullString
		createdAt time.Time
		updatedAt time.Time
	)
	if err := sc.Scan(
		&t.ID, &t.TenantID, &source, &t.ExternalID, &state,
		&t.Title, &t.Body, &t.BodyDigest, &t.URL, &t.Owner, &t.Repo, &number,
		&goalID, &themeID, &createdAt, &updatedAt,
	); err != nil {
		return Ticket{}, err
	}
	t.Source = TicketSource(source)
	t.State = TicketState(state)
	if number.Valid {
		n := int(number.Int64)
		t.Number = &n
	}
	if goalID.Valid {
		v := goalID.String
		t.GoalID = &v
	}
	if themeID.Valid {
		v := themeID.String
		t.ThemeID = &v
	}
	t.CreatedAt = createdAt.UTC()
	t.UpdatedAt = updatedAt.UTC()
	return t, nil
}

func scanTicketAdoption(sc rowScanner) (TicketAdoption, error) {
	var (
		a         TicketAdoption
		themeID   sql.NullString
		adoptedAt time.Time
	)
	if err := sc.Scan(
		&a.ID, &a.TicketID, &a.TenantID, &a.GoalID, &themeID, &a.AdoptedBy, &adoptedAt,
	); err != nil {
		return TicketAdoption{}, err
	}
	if themeID.Valid {
		v := themeID.String
		a.ThemeID = &v
	}
	a.AdoptedAt = adoptedAt.UTC()
	return a, nil
}

func nullNonEmptyStringPtr(v *string) any {
	if v == nil || *v == "" {
		return nil
	}
	return *v
}

// UpsertTicketParams carries the intake fields for UpsertTicket.
// GoalID and ThemeID are deliberately excluded so AdoptTicket remains the
// single audited write path that records a ticket_adoptions row.
type UpsertTicketParams struct {
	ID         string
	TenantID   string
	Source     TicketSource
	ExternalID string
	State      TicketState
	Title      string
	Body       string
	URL        string
	Owner      string
	Repo       string
	Number     *int
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// UpsertTicket inserts a new ticket or updates the existing row matching
// (tenant_id, source, external_id), recomputing body_digest from Body.
//
// Adoption links (goal_id, theme_id) are never written here — AdoptTicket is
// the sole write path so every adoption is recorded in ticket_adoptions.
//
// On conflict, existing state is preserved so a redelivery or edit cannot
// regress a ticket that has already advanced (e.g. triaged, planned,
// in_review), except when closing the ticket (excluded.state = 'closed') or
// reopening a closed ticket back to an intake state ('new' or 'not_run').
func (s *Store) UpsertTicket(ctx context.Context, p UpsertTicketParams) (Ticket, error) {
	if strings.TrimSpace(p.TenantID) == "" {
		return Ticket{}, fmt.Errorf("%w: empty tenant_id", ErrInvalidTicket)
	}
	if !ValidTicketSource(p.Source) {
		return Ticket{}, fmt.Errorf("%w: invalid source %q", ErrInvalidTicket, p.Source)
	}
	if strings.TrimSpace(p.ExternalID) == "" {
		return Ticket{}, fmt.Errorf("%w: empty external_id", ErrInvalidTicket)
	}
	if !ValidTicketState(p.State) {
		return Ticket{}, fmt.Errorf("%w: invalid state %q", ErrInvalidTicket, p.State)
	}
	if strings.TrimSpace(p.Title) == "" {
		return Ticket{}, fmt.Errorf("%w: empty title", ErrInvalidTicket)
	}
	id := p.ID
	if id == "" {
		id = uuid.NewString()
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	createdAt := now
	if !p.CreatedAt.IsZero() {
		createdAt = p.CreatedAt.UTC().Truncate(time.Microsecond)
	}
	updatedAt := now
	if !p.UpdatedAt.IsZero() {
		updatedAt = p.UpdatedAt.UTC().Truncate(time.Microsecond)
	}
	bodyDigest := ComputeTicketBodyDigest(p.Body)

	row := s.db.QueryRowContext(ctx, `
		INSERT INTO tickets (
			id, tenant_id, source, external_id, state,
			title, body, body_digest, url, owner, repo, number,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		ON CONFLICT (tenant_id, source, external_id) DO UPDATE SET
			state       = CASE
				WHEN excluded.state = 'closed' THEN 'closed'
				WHEN tickets.state = 'closed' AND excluded.state IN ('new', 'not_run') THEN excluded.state
				ELSE tickets.state
			END,
			title       = excluded.title,
			body        = excluded.body,
			body_digest = excluded.body_digest,
			url         = COALESCE(NULLIF(excluded.url, ''), tickets.url),
			owner       = COALESCE(NULLIF(excluded.owner, ''), tickets.owner),
			repo        = COALESCE(NULLIF(excluded.repo, ''), tickets.repo),
			number      = COALESCE(excluded.number, tickets.number),
			updated_at  = excluded.updated_at
		RETURNING `+ticketSelectColumns,
		id, p.TenantID, string(p.Source), p.ExternalID, string(p.State),
		p.Title, p.Body, bodyDigest, p.URL, p.Owner, p.Repo, nullIntPtr(p.Number),
		createdAt, updatedAt,
	)
	out, err := scanTicket(row)
	if err != nil {
		return Ticket{}, fmt.Errorf("store: upsert ticket: %w", err)
	}
	return out, nil
}

// GetTicket returns the ticket matching (tenant_id, id), or ErrTicketNotFound.
func (s *Store) GetTicket(ctx context.Context, tenantID, id string) (Ticket, error) {
	if tenantID == "" || id == "" {
		return Ticket{}, ErrTicketNotFound
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+ticketSelectColumns+`
		FROM tickets
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, id)
	out, err := scanTicket(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Ticket{}, ErrTicketNotFound
		}
		return Ticket{}, fmt.Errorf("store: get ticket: %w", err)
	}
	return out, nil
}

// GetTicketByExternalID returns the ticket matching (tenant_id, source, external_id),
// or ErrTicketNotFound.
func (s *Store) GetTicketByExternalID(ctx context.Context, tenantID string, source TicketSource, externalID string) (Ticket, error) {
	if tenantID == "" || !ValidTicketSource(source) || externalID == "" {
		return Ticket{}, ErrTicketNotFound
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+ticketSelectColumns+`
		FROM tickets
		WHERE tenant_id = $1 AND source = $2 AND external_id = $3
	`, tenantID, string(source), externalID)
	out, err := scanTicket(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Ticket{}, ErrTicketNotFound
		}
		return Ticket{}, fmt.Errorf("store: get ticket by external_id: %w", err)
	}
	return out, nil
}

// ListTickets returns a tenant's tickets ordered newest-first by (updated_at, id),
// keyset-paginated with the same opaque cursor contract as ListPRs.
// limit clamps to 1..200 (default 50); nextCursor is empty on the final page.
func (s *Store) ListTickets(ctx context.Context, tenantID string, f TicketFilter, cursor string, limit int) ([]Ticket, string, error) {
	if tenantID == "" {
		return nil, "", fmt.Errorf("%w: empty tenant_id", ErrInvalidTicket)
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cb := newCondBuilder()
	cb.add("tenant_id = ?", tenantID)
	if f.Adopted != nil {
		if *f.Adopted {
			cb.add("goal_id IS NOT NULL")
		} else {
			cb.add("goal_id IS NULL")
		}
	}
	if f.State != "" {
		if !ValidTicketState(f.State) {
			return nil, "", fmt.Errorf("%w: invalid state %q", ErrInvalidTicket, f.State)
		}
		cb.add("state = ?", string(f.State))
	}
	if f.Source != "" {
		if !ValidTicketSource(f.Source) {
			return nil, "", fmt.Errorf("%w: invalid source %q", ErrInvalidTicket, f.Source)
		}
		cb.add("source = ?", string(f.Source))
	}
	if f.GoalID != "" {
		cb.add("goal_id = ?", f.GoalID)
	}
	if cursor != "" {
		ts, id, ok := decodeCursor(cursor)
		if !ok || id == "" {
			return nil, "", fmt.Errorf("%w: malformed cursor", ErrInvalidTicket)
		}
		cb.add("(updated_at < ? OR (updated_at = ? AND id < ?))", ts.UTC(), ts.UTC(), id)
	}
	limitPh := cb.arg(limit + 1)
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+ticketSelectColumns+`
		FROM tickets
		WHERE `+cb.where()+`
		ORDER BY updated_at DESC, id DESC
		LIMIT `+limitPh,
		cb.argsSnapshot()...,
	)
	if err != nil {
		return nil, "", fmt.Errorf("store: list tickets: %w", err)
	}
	defer rows.Close()

	out := make([]Ticket, 0)
	for rows.Next() {
		t, err := scanTicket(rows)
		if err != nil {
			return nil, "", fmt.Errorf("store: scan ticket: %w", err)
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, "", fmt.Errorf("store: list tickets rows: %w", err)
	}

	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(last.UpdatedAt, last.ID)
		out = out[:limit]
	}
	return out, next, nil
}

// ListTicketAdoptions returns the append-only adoption history for a ticket,
// ordered newest-first by (adopted_at, id).
func (s *Store) ListTicketAdoptions(ctx context.Context, tenantID, ticketID string) ([]TicketAdoption, error) {
	if tenantID == "" || ticketID == "" {
		return []TicketAdoption{}, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+ticketAdoptionSelectColumns+`
		FROM ticket_adoptions
		WHERE tenant_id = $1 AND ticket_id = $2
		ORDER BY adopted_at DESC, id DESC
	`, tenantID, ticketID)
	if err != nil {
		return nil, fmt.Errorf("store: list ticket adoptions: %w", err)
	}
	defer rows.Close()

	out := make([]TicketAdoption, 0)
	for rows.Next() {
		a, err := scanTicketAdoption(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan ticket adoption: %w", err)
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list ticket adoptions rows: %w", err)
	}
	return out, nil
}

// AdoptTicket atomically attaches goalID (and optional themeID) to a ticket
// and appends an immutable row to ticket_adoptions.
func (s *Store) AdoptTicket(ctx context.Context, tenantID, ticketID, goalID string, themeID *string, adoptedBy string) (Ticket, TicketAdoption, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ticketID) == "" {
		return Ticket{}, TicketAdoption{}, ErrTicketNotFound
	}
	goalID = strings.TrimSpace(goalID)
	if goalID == "" {
		return Ticket{}, TicketAdoption{}, fmt.Errorf("%w: empty goal_id", ErrInvalidTicket)
	}
	adoptedBy = strings.TrimSpace(adoptedBy)
	if adoptedBy == "" {
		return Ticket{}, TicketAdoption{}, fmt.Errorf("%w: empty adopted_by", ErrInvalidTicket)
	}
	var cleanTheme *string
	if themeID != nil {
		trimmed := strings.TrimSpace(*themeID)
		if trimmed != "" {
			cleanTheme = &trimmed
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Ticket{}, TicketAdoption{}, fmt.Errorf("store: adopt ticket begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC().Truncate(time.Microsecond)
	row := tx.QueryRowContext(ctx, `
		UPDATE tickets
		SET goal_id = $3,
		    theme_id = COALESCE($4, theme_id),
		    updated_at = $5
		WHERE tenant_id = $1 AND id = $2
		RETURNING `+ticketSelectColumns,
		tenantID, ticketID, goalID, nullNonEmptyStringPtr(cleanTheme), now,
	)
	ticket, err := scanTicket(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Ticket{}, TicketAdoption{}, ErrTicketNotFound
		}
		return Ticket{}, TicketAdoption{}, fmt.Errorf("store: adopt ticket update: %w", err)
	}

	adoptionID := uuid.NewString()
	adoptionRow := tx.QueryRowContext(ctx, `
		INSERT INTO ticket_adoptions (
			id, ticket_id, tenant_id, goal_id, theme_id, adopted_by, adopted_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7)
		RETURNING `+ticketAdoptionSelectColumns,
		adoptionID, ticket.ID, tenantID, goalID, nullNonEmptyStringPtr(cleanTheme), adoptedBy, now,
	)
	adoption, err := scanTicketAdoption(adoptionRow)
	if err != nil {
		return Ticket{}, TicketAdoption{}, fmt.Errorf("store: adopt ticket insert history: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return Ticket{}, TicketAdoption{}, fmt.Errorf("store: adopt ticket commit: %w", err)
	}
	return ticket, adoption, nil
}
