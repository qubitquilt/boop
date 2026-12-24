package store

// The theme model (BOOP-553).
//
// A theme is a product area. The foreman groups work into themes and
// the learning runner accumulates knowledge under them, and the tenant
// may also write one.
//
// A theme enters the console two ways: the tenant writes it, and the
// foreman proposes it and the tenant confirms it (or renames it and
// confirms). Both land in this table. Until a theme is confirmed, the
// foreman does not group work into it and the learning runner does not
// accumulate under it.
//
// The states are proposed, confirmed and archived. Only a confirmed
// theme carries knowledge.
//
// A theme runs proposed to confirmed to archived. Only a proposal can
// be confirmed: a retired product area does not come back on its own.
//
// Renaming a theme does not rewrite the work already grouped under the
// old name. The entries keep the name they were grouped under, which
// is why the entries are rows and not a count.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// The theme states.
const (
	// ThemeStateProposed is a theme waiting for the tenant to
	// confirm it. It carries nothing: the foreman does not group
	// work into it and the learning runner does not accumulate
	// under it.
	ThemeStateProposed = "proposed"
	// ThemeStateConfirmed is a theme the tenant has confirmed (or
	// written). It carries knowledge.
	ThemeStateConfirmed = "confirmed"
	// ThemeStateArchived is a theme the tenant has retired. It
	// keeps its history and its entries, and it carries nothing
	// new.
	ThemeStateArchived = "archived"
)

// ErrUnknownTheme is the sentinel a lookup returns when no theme
// carries the id.
var ErrUnknownTheme = errors.New("store: unknown theme")

// ErrThemeNotProposed is the sentinel a confirmation returns when the
// theme is not waiting for the tenant.
//
// The confirm transition moves a proposal into the confirmed list. A
// theme that is already confirmed, or one the tenant archived, is not
// a proposal, and confirming it would put a retired product area back
// into the list without the tenant ever proposing it again.
var ErrThemeNotProposed = errors.New("store: theme is not proposed")


// Theme is one product area.
type Theme struct {
	// ID is the theme's id. It is the identity the work grouped
	// under the theme points at, so a rename never moves it.
	ID string
	// TenantID is the tenant that owns the theme.
	TenantID string
	// Title is the theme's name.
	Title string
	// Description is the one-line description of the product area.
	Description string
	// State is where the theme sits: proposed, confirmed or
	// archived.
	State string
	// GoalID is the goal the theme serves. It is the goal's id.
	//
	// The goals table lands with BOOP-551, so nothing reads this
	// column yet; the column carries the id the foreman names, and
	// the id is what a later reader will join on.
	GoalID string
	// EntryCount is how much work is grouped under the theme. It
	// is the count of the theme's entries, read with the list.
	EntryCount int
	// CreatedAt and UpdatedAt are the theme's own stamps. The
	// updated stamp is when the theme last changed.
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ThemeEntry is one piece of work grouped under a theme.
//
// It carries the name it was grouped under, so a rename leaves the
// record of what the work was grouped under alone.
type ThemeEntry struct {
	ID       string
	ThemeID  string
	TenantID string
	// GroupedUnder is the theme's name at the moment the work was
	// grouped under it.
	GroupedUnder string
	CreatedAt    time.Time
}

// validThemeState reports whether the value is one of the three
// states, so the writer and the table's CHECK agree.
func validThemeState(state string) bool {
	switch state {
	case ThemeStateProposed, ThemeStateConfirmed, ThemeStateArchived:
		return true
	}
	return false
}

// CreateTheme writes a theme the tenant wrote.
//
// A theme the tenant wrote is confirmed: the tenant is the authority
// on their own product areas, and a second approval from the same
// person is a step with no meaning behind it. The foreman's proposals
// go through ProposeTheme.
func (s *Store) CreateTheme(ctx context.Context, t Theme) (Theme, error) {
	t.State = ThemeStateConfirmed
	return s.insertTheme(ctx, t)
}

// ProposeTheme writes a theme the foreman proposed.
//
// It lands proposed, so it waits under the console's "Needs
// confirmation" band until the tenant confirms it or renames it and
// confirms it.
func (s *Store) ProposeTheme(ctx context.Context, t Theme) (Theme, error) {
	t.State = ThemeStateProposed
	return s.insertTheme(ctx, t)
}

// insertTheme writes the row.
func (s *Store) insertTheme(ctx context.Context, t Theme) (Theme, error) {
	if t.TenantID == "" {
		return Theme{}, fmt.Errorf("store: insertTheme: empty tenant")
	}
	if t.Title == "" {
		return Theme{}, fmt.Errorf("store: insertTheme: empty title")
	}
	if !validThemeState(t.State) {
		return Theme{}, fmt.Errorf("store: insertTheme: unknown state %q", t.State)
	}
	if t.ID == "" {
		t.ID = uuid.NewString()
	}
	now := time.Now().UTC()
	t.CreatedAt = now
	t.UpdatedAt = now
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO themes (
			id, tenant_id, title, description, state, goal_id,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
	`,
		t.ID, t.TenantID, t.Title, t.Description, t.State, t.GoalID,
		t.CreatedAt.UTC().Format(time.RFC3339Nano), t.UpdatedAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return Theme{}, fmt.Errorf("store: insert theme: %w", err)
	}
	return t, nil
}

// ListThemes returns a tenant's themes with their entry counts.
//
// The order is the console's: the proposals first (they are the band
// at the top of the view), then the confirmed ones by name, then the
// archived ones. The count comes with the row, so the list is one
// query and not one query per theme.
func (s *Store) ListThemes(ctx context.Context, tenantID string) ([]Theme, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT t.id, t.tenant_id, t.title, t.description, t.state, t.goal_id,
			t.created_at, t.updated_at,
			(SELECT count(*) FROM theme_entries e WHERE e.theme_id = t.id)
		FROM themes t
		WHERE t.tenant_id = $1
		ORDER BY
			CASE t.state WHEN 'proposed' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END,
			t.title ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list themes: %w", err)
	}
	defer rows.Close()
	var out []Theme
	for rows.Next() {
		var (
			theme     Theme
			createdAt string
			updatedAt string
		)
		if err := rows.Scan(
			&theme.ID, &theme.TenantID, &theme.Title, &theme.Description,
			&theme.State, &theme.GoalID, &createdAt, &updatedAt, &theme.EntryCount,
		); err != nil {
			return nil, fmt.Errorf("store: scan theme: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			theme.CreatedAt = t
		}
		if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
			theme.UpdatedAt = t
		}
		out = append(out, theme)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: theme rows: %w", err)
	}
	return out, nil
}

// GetTheme reads one theme.
func (s *Store) GetTheme(ctx context.Context, tenantID, id string) (Theme, error) {
	var (
		theme     Theme
		createdAt string
		updatedAt string
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT t.id, t.tenant_id, t.title, t.description, t.state, t.goal_id,
			t.created_at, t.updated_at,
			(SELECT count(*) FROM theme_entries e WHERE e.theme_id = t.id)
		FROM themes t
		WHERE t.tenant_id = $1 AND t.id = $2
	`, tenantID, id).Scan(
		&theme.ID, &theme.TenantID, &theme.Title, &theme.Description,
		&theme.State, &theme.GoalID, &createdAt, &updatedAt, &theme.EntryCount,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Theme{}, fmt.Errorf("%w: %s", ErrUnknownTheme, id)
	}
	if err != nil {
		return Theme{}, fmt.Errorf("store: get theme: %w", err)
	}
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		theme.CreatedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		theme.UpdatedAt = t
	}
	return theme, nil
}

// RenameTheme changes a theme's name.
//
// The entries keep the name they were grouped under. The theme's id
// does not move either, so the work already grouped under the theme
// stays grouped under it.
func (s *Store) RenameTheme(ctx context.Context, tenantID, id, title string) (Theme, error) {
	if title == "" {
		return Theme{}, fmt.Errorf("store: RenameTheme: empty title")
	}
	return s.updateTheme(ctx, tenantID, id, title, "", "", "")
}

// ConfirmTheme moves a proposal into the confirmed list.
//
// A title with it renames the theme on the way in, which is the
// "rename and confirm" the console's band offers.
//
// Only a proposal can be confirmed. A theme that is already confirmed,
// or one the tenant archived, is refused with ErrThemeNotProposed:
// the state machine runs proposed to confirmed to archived, and a
// retired product area does not come back on its own.
func (s *Store) ConfirmTheme(ctx context.Context, tenantID, id, title string) (Theme, error) {
	return s.updateTheme(ctx, tenantID, id, title, ThemeStateConfirmed, "", ThemeStateProposed)
}

// ArchiveTheme retires a theme.
//
// The theme keeps its history and its entries; it carries nothing
// new.
func (s *Store) ArchiveTheme(ctx context.Context, tenantID, id string) (Theme, error) {
	return s.updateTheme(ctx, tenantID, id, "", ThemeStateArchived, "", "")
}

// updateTheme writes the theme's new name and state.
//
// An empty title leaves the title alone, and an empty state leaves
// the state alone: the two are independent, so "rename and confirm"
// is one call and not two.
//
// A non-empty fromState is the state the theme has to be in for the
// write to land. The guard sits in the WHERE clause, so the check and
// the write are one statement and not a read followed by a write.
func (s *Store) updateTheme(ctx context.Context, tenantID, id, title, state, description, fromState string) (Theme, error) {
	theme, err := s.GetTheme(ctx, tenantID, id)
	if err != nil {
		return Theme{}, err
	}
	if fromState != "" && theme.State != fromState {
		return Theme{}, fmt.Errorf("%w: %s is %s", ErrThemeNotProposed, id, theme.State)
	}
	if title == "" {
		title = theme.Title
	}
	if state == "" {
		state = theme.State
	}
	if !validThemeState(state) {
		return Theme{}, fmt.Errorf("store: update theme: unknown state %q", state)
	}
	if description == "" {
		description = theme.Description
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx, `
		UPDATE themes
		SET title = $3, description = $4, state = $5, updated_at = $6
		WHERE tenant_id = $1 AND id = $2 AND ($7 = '' OR state = $7)
	`, tenantID, id, title, description, state, now.UTC().Format(time.RFC3339Nano), fromState)
	if err != nil {
		return Theme{}, fmt.Errorf("store: update theme: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return Theme{}, fmt.Errorf("store: update theme rows: %w", err)
	}
	if affected == 0 {
		// The guard refused the write: the theme is gone, or it
		// left the state the write needed under us.
		if _, err := s.GetTheme(ctx, tenantID, id); err != nil {
			return Theme{}, err
		}
		return Theme{}, fmt.Errorf("%w: %s", ErrThemeNotProposed, id)
	}
	return s.GetTheme(ctx, tenantID, id)
}

// RecordThemeEntry groups a piece of work under a theme.
//
// The entry carries the theme's name at the moment, so a later rename
// does not rewrite the record of what the work was grouped under.
//
// Only a confirmed theme holds entries (BOOP-575, #1085): a theme in
// any other state is refused with ErrThemeNotConfirmed, so neither
// the foreman nor the learning runner can accumulate under a theme
// the tenant has not confirmed.
func (s *Store) RecordThemeEntry(ctx context.Context, tenantID, themeID string) (ThemeEntry, error) {
	theme, err := s.GetTheme(ctx, tenantID, themeID)
	if err != nil {
		return ThemeEntry{}, err
	}
	if theme.State != ThemeStateConfirmed {
		return ThemeEntry{}, fmt.Errorf("%w: theme %s is %s", ErrThemeNotConfirmed, theme.ID, theme.State)
	}
	entry := ThemeEntry{
		ID:           uuid.NewString(),
		ThemeID:      theme.ID,
		TenantID:     tenantID,
		GroupedUnder: theme.Title,
		CreatedAt:    time.Now().UTC(),
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO theme_entries (id, theme_id, tenant_id, grouped_under, created_at)
		VALUES ($1, $2, $3, $4, $5)
	`,
		entry.ID, entry.ThemeID, entry.TenantID, entry.GroupedUnder,
		entry.CreatedAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return ThemeEntry{}, fmt.Errorf("store: record theme entry: %w", err)
	}
	return entry, nil
}

// ListThemeEntries returns the work grouped under a theme, oldest
// first.
//
// The grouped-under name is on each entry, so a caller can show what
// the work was grouped under even after the theme was renamed.
func (s *Store) ListThemeEntries(ctx context.Context, tenantID, themeID string) ([]ThemeEntry, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, theme_id, tenant_id, grouped_under, created_at
		FROM theme_entries
		WHERE tenant_id = $1 AND theme_id = $2
		ORDER BY created_at ASC, id ASC
	`, tenantID, themeID)
	if err != nil {
		return nil, fmt.Errorf("store: list theme entries: %w", err)
	}
	defer rows.Close()
	var out []ThemeEntry
	for rows.Next() {
		var (
			entry     ThemeEntry
			createdAt string
		)
		if err := rows.Scan(&entry.ID, &entry.ThemeID, &entry.TenantID, &entry.GroupedUnder, &createdAt); err != nil {
			return nil, fmt.Errorf("store: scan theme entry: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			entry.CreatedAt = t
		}
		out = append(out, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: theme entry rows: %w", err)
	}
	return out, nil
}
