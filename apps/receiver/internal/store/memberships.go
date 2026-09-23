package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Role is the RBAC primitive BOOP-251 keys off. The values
// are the load-bearing constants; the dashboard's admin
// endpoints gate on `admin` and the read endpoints gate on
// either role. A future `viewer` (read-only, no settings)
// is a single-line addition here plus a check-constraint
// bump on the column.
type Role string

const (
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
)

// ErrUnknownMembership is the sentinel returned by
// GetMembership when no row matches (tenant_id, user_id).
// The RBAC middleware (BOOP-251) maps this to a 403
// rather than a 500.
var ErrUnknownMembership = errors.New("store: unknown membership")

// Membership is one row in the tenant_memberships table.
// The (tenant_id, user_id) pair is the natural key — a
// GitHub user is at most one member of a tenant. role is
// the RBAC primitive (RoleAdmin or RoleMember).
//
// github_login and avatar_url are last-known values from
// GitHub; they are updated on every authenticated request
// so a username rename does not strand the dashboard UI
// showing an old login.
type Membership struct {
	TenantID    string
	UserID      int64
	Role        Role
	GitHubLogin string
	AvatarURL   string
	CreatedAt   time.Time
	LastSeenAt  *time.Time
}

// UpsertMembership writes the membership row keyed by
// (tenant_id, user_id). On conflict the role, login, and
// avatar are overwritten; created_at is preserved (a
// re-upsert is not "first sight" — the user was already
// there). last_seen_at is left alone on this path; the
// dedicated TouchMembershipLastSeen helper updates it on
// every authenticated request.
func (s *Store) UpsertMembership(ctx context.Context, m Membership) (Membership, error) {
	if m.TenantID == "" {
		return Membership{}, errors.New("store: UpsertMembership: empty tenant_id")
	}
	if m.UserID == 0 {
		return Membership{}, errors.New("store: UpsertMembership: zero user_id")
	}
	if m.Role != RoleAdmin && m.Role != RoleMember {
		return Membership{}, fmt.Errorf("store: UpsertMembership: invalid role %q", m.Role)
	}
	if m.GitHubLogin == "" {
		return Membership{}, errors.New("store: UpsertMembership: empty github_login")
	}
	now := time.Now().UTC()
	if m.CreatedAt.IsZero() {
		m.CreatedAt = now
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_memberships (
			tenant_id, user_id, role, github_login, avatar_url,
			created_at, last_seen_at
		) VALUES ($1, $2, $3, $4, $5, $6, NULL)
		ON CONFLICT(tenant_id, user_id) DO UPDATE SET
			role         = excluded.role,
			github_login = excluded.github_login,
			avatar_url   = excluded.avatar_url
	`,
		m.TenantID, m.UserID, string(m.Role), m.GitHubLogin, nullString(m.AvatarURL),
		m.CreatedAt.Format(time.RFC3339Nano),
	)
	if err != nil {
		return Membership{}, fmt.Errorf("store: upsert membership: %w", err)
	}
	return s.GetMembership(ctx, m.TenantID, m.UserID)
}

// GetMembership returns the membership row matching
// (tenant_id, user_id), or ErrUnknownMembership if no such
// row exists. The RBAC middleware uses this on every
// authenticated dashboard request.
func (s *Store) GetMembership(ctx context.Context, tenantID string, userID int64) (Membership, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, user_id, role, github_login,
			COALESCE(avatar_url, ''), created_at, last_seen_at
		FROM tenant_memberships
		WHERE tenant_id = $1 AND user_id = $2
	`, tenantID, userID)
	var (
		m        Membership
		role     string
		created  string
		lastSeen sql.NullString
	)
	if err := row.Scan(
		&m.TenantID, &m.UserID, &role, &m.GitHubLogin,
		&m.AvatarURL, &created, &lastSeen,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Membership{}, ErrUnknownMembership
		}
		return Membership{}, fmt.Errorf("store: get membership: %w", err)
	}
	m.Role = Role(role)
	if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
		m.CreatedAt = t
	} else {
		return Membership{}, fmt.Errorf("store: parse membership created_at: %w", err)
	}
	if lastSeen.Valid && lastSeen.String != "" {
		if t, err := time.Parse(time.RFC3339Nano, lastSeen.String); err == nil {
			m.LastSeenAt = &t
		}
	}
	return m, nil
}

// ListMemberships returns every tenant the user is a
// member of, ordered by tenant_id ascending. The RBAC
// middleware calls this once per request to learn which
// tenants the caller can act on; the dashboard's tenant
// switcher (BOOP-280) renders the same list as a menu.
//
// The lookup is the user_id index's hot path; without
// idx_tenant_memberships_user_id this is a full scan
// across every membership row in the system.
func (s *Store) ListMemberships(ctx context.Context, userID int64) ([]Membership, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, user_id FROM tenant_memberships
		WHERE user_id = $1
		ORDER BY tenant_id ASC
	`, userID)
	if err != nil {
		return nil, fmt.Errorf("store: list memberships: %w", err)
	}
	defer rows.Close()
	type key struct {
		tenantID string
		userID   int64
	}
	var keys []key
	for rows.Next() {
		var k key
		if err := rows.Scan(&k.tenantID, &k.userID); err != nil {
			return nil, fmt.Errorf("store: scan membership key: %w", err)
		}
		keys = append(keys, k)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list memberships rows: %w", err)
	}
	out := make([]Membership, 0, len(keys))
	for _, k := range keys {
		m, err := s.GetMembership(ctx, k.tenantID, k.userID)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

// RemoveMembership deletes the membership row matching
// (tenant_id, user_id). A missing row is a no-op: the
// dashboard's "remove member" button can race the user
// voluntarily leaving the org, and we should not surface
// that race as an error.
func (s *Store) RemoveMembership(ctx context.Context, tenantID string, userID int64) error {
	_, err := s.db.ExecContext(ctx, `
		DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2
	`, tenantID, userID)
	if err != nil {
		return fmt.Errorf("store: remove membership: %w", err)
	}
	return nil
}

// ListTenantMemberIDs returns every user_id that is a
// current member of the tenant. BOOP-274f uses this as
// the actor-IN-list for the tenant-scoped audit query;
// the BOOP-274g KPI block reads it for the
// active_members count. Distinct membership rows (no
// duplicates from re-upsert), ordered by user_id
// ascending for stable cursors.
func (s *Store) ListTenantMemberIDs(ctx context.Context, tenantID string) ([]int64, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListTenantMemberIDs: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT user_id FROM tenant_memberships
		WHERE tenant_id = $1
		ORDER BY user_id ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant member ids: %w", err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("store: scan tenant member id: %w", err)
		}
		out = append(out, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: tenant member ids rows: %w", err)
	}
	return out, nil
}

// TouchMembershipLastSeen stamps last_seen_at = now() on
// the matching membership row. Called by the dashboard
// auth middleware on every authenticated request so the
// "last seen" column on the tenant members page reflects
// real activity, not just join time.
//
// A missing row is a no-op: the middleware runs on every
// request, and a fresh login race (the OAuth callback has
// not yet committed the membership) should not surface as
// an error.
func (s *Store) TouchMembershipLastSeen(ctx context.Context, tenantID string, userID int64) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE tenant_memberships
		SET last_seen_at = $1
		WHERE tenant_id = $2 AND user_id = $3
	`, time.Now().UTC().Format(time.RFC3339Nano), tenantID, userID)
	if err != nil {
		return fmt.Errorf("store: touch membership last_seen: %w", err)
	}
	return nil
}
