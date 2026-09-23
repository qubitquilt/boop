package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrLastAdmin is the sentinel returned by the member
// mutation helpers (SetTenantMemberRole,
// RemoveTenantMember) when the change would leave the
// tenant with no admin. BOOP-284's last-admin guard:
// fail closed — the API maps this to 409, never 500.
var ErrLastAdmin = errors.New("store: would remove the tenant's last admin")

// CountTenantAdmins returns the number of rows in
// tenant_memberships whose role is admin for the tenant.
// The last-admin guard counts the survivors before any
// mutation, so a tenant always keeps at least one admin.
func (s *Store) CountTenantAdmins(ctx context.Context, tenantID string) (int, error) {
	if tenantID == "" {
		return 0, errors.New("store: CountTenantAdmins: empty tenant_id")
	}
	var n int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tenant_memberships
		WHERE tenant_id = $1 AND role = $2
	`, tenantID, string(RoleAdmin)).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: count tenant admins: %w", err)
	}
	return n, nil
}

// ListTenantMembers returns the full membership rows for
// one tenant (BOOP-284's members screen): login, avatar,
// role, added-at, last-seen. Ordered by created_at then
// user_id for a stable render.
func (s *Store) ListTenantMembers(ctx context.Context, tenantID string) ([]Membership, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListTenantMembers: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, user_id, role, github_login,
			COALESCE(avatar_url, ''), created_at, last_seen_at
		FROM tenant_memberships
		WHERE tenant_id = $1
		ORDER BY created_at ASC, user_id ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant members: %w", err)
	}
	defer rows.Close()
	var out []Membership
	for rows.Next() {
		var (
			m        Membership
			role     string
			created  string
			lastSeen sql.NullString
		)
		if err := rows.Scan(&m.TenantID, &m.UserID, &role, &m.GitHubLogin, &m.AvatarURL, &created, &lastSeen); err != nil {
			return nil, fmt.Errorf("store: scan tenant member: %w", err)
		}
		m.Role = Role(role)
		if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
			m.CreatedAt = t
		}
		if lastSeen.Valid && lastSeen.String != "" {
			if t, err := time.Parse(time.RFC3339Nano, lastSeen.String); err == nil {
				m.LastSeenAt = &t
			}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenant members rows: %w", err)
	}
	return out, nil
}

// SetTenantMemberRole changes one member's role with the
// last-admin guard: a demotion of the final admin fails
// closed with ErrLastAdmin. The membership row must exist.
// The audit row is the caller's job (the handler owns the
// actor + action vocabulary).
func (s *Store) SetTenantMemberRole(ctx context.Context, tenantID string, userID int64, role Role) (Membership, error) {
	if role != RoleAdmin && role != RoleMember {
		return Membership{}, fmt.Errorf("store: SetTenantMemberRole: invalid role %q", role)
	}
	current, err := s.GetMembership(ctx, tenantID, userID)
	if err != nil {
		return Membership{}, err
	}
	if current.Role == RoleAdmin && role == RoleMember {
		admins, err := s.CountTenantAdmins(ctx, tenantID)
		if err != nil {
			return Membership{}, err
		}
		if admins <= 1 {
			return Membership{}, ErrLastAdmin
		}
	}
	// UpsertMembership preserves created_at and overwrites
	// role + profile; pass the stored profile so a rename
	// between read and write does not clobber the login.
	current.Role = role
	return s.UpsertMembership(ctx, current)
}

// RemoveTenantMember deletes one membership with the
// last-admin guard: removing the final admin fails closed
// with ErrLastAdmin. A missing row is ErrUnknownMembership
// (the members screen reflects reality; a 404 beats a
// silent no-op here).
func (s *Store) RemoveTenantMember(ctx context.Context, tenantID string, userID int64) error {
	current, err := s.GetMembership(ctx, tenantID, userID)
	if err != nil {
		return err
	}
	if current.Role == RoleAdmin {
		admins, err := s.CountTenantAdmins(ctx, tenantID)
		if err != nil {
			return err
		}
		if admins <= 1 {
			return ErrLastAdmin
		}
	}
	return s.RemoveMembership(ctx, tenantID, userID)
}
