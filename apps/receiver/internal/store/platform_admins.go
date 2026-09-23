package store

// BOOP-279: the platform_admins table's data layer. The
// admin SSO flow (BOOP-279a) checks a caller against this
// table before minting a boop_admin_session JWT; BOOP-287e
// adds the HTTP management surface over the same rows.
//
// The table is keyed by the IdP's subject claim (oidc_sub):
// emails rotate and get reassigned, subjects do not. The
// lookup the callback runs matches "sub OR verified email"
// so an operator can seed the first admin row by email
// (docs/operations.md) before that person's first login.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// PlatformAdmin is one row in the platform_admins table.
// AddedAt / AddedBy are the operator-side audit stamps; the
// SSO callback never writes them (it upserts identity
// fields only), so "who granted platform admin" survives
// logins. The json tags are the spec's PlatformAdmin
// schema (the settings page reads the snake_case names).
type PlatformAdmin struct {
	OIDCSub     string    `json:"oidc_sub"`
	Email       string    `json:"email"`
	DisplayName string    `json:"display_name"`
	AddedAt     time.Time `json:"added_at"`
	AddedBy     string    `json:"added_by"`
}

// ErrUnknownPlatformAdmin is the sentinel Get /
// DeletePlatformAdmin return when no row matches. The auth
// callback maps it to the 403 page, the admin-management
// endpoints (BOOP-287e) map it to a 404.
var ErrUnknownPlatformAdmin = errors.New("store: unknown platform admin")

// UpsertPlatformAdmin writes the row keyed by oidc_sub. On
// conflict the email + display_name are refreshed (a login
// after an email change keeps the row current) but added_at
// and added_by are preserved — the grant is not re-stamped
// by a login. An empty sub is refused: the sub is the
// primary key and the callback's identity anchor.
func (s *Store) UpsertPlatformAdmin(ctx context.Context, a PlatformAdmin) (PlatformAdmin, error) {
	if a.OIDCSub == "" {
		return PlatformAdmin{}, errors.New("store: UpsertPlatformAdmin: empty oidc_sub")
	}
	now := time.Now().UTC()
	if a.AddedAt.IsZero() {
		a.AddedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO platform_admins (oidc_sub, email, display_name, added_at, added_by)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT(oidc_sub) DO UPDATE SET
			email        = excluded.email,
			display_name = excluded.display_name
	`,
		a.OIDCSub, a.Email, a.DisplayName, a.AddedAt.Format(time.RFC3339Nano), a.AddedBy,
	)
	if err != nil {
		return PlatformAdmin{}, fmt.Errorf("store: upsert platform admin: %w", err)
	}
	return s.GetPlatformAdmin(ctx, a.OIDCSub)
}

// GetPlatformAdmin returns the row matching the subject
// exactly, or ErrUnknownPlatformAdmin.
func (s *Store) GetPlatformAdmin(ctx context.Context, oidcSub string) (PlatformAdmin, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT oidc_sub, email, display_name, added_at, COALESCE(added_by, '')
		FROM platform_admins
		WHERE oidc_sub = $1
	`, oidcSub)
	return scanPlatformAdmin(row)
}

// GetPlatformAdminBySubOrEmail resolves an authenticated
// caller to a platform_admins row. The sub is checked first
// (the authoritative key); a row seeded by email (a
// placeholder sub such as "email:<addr>", the
// docs/operations.md shape) matches on the verified email
// instead and is re-keyed onto the caller's subject on
// first match, so every later lookup keys on the sub
// directly. email is only consulted when non-empty — the
// callback passes the ID token's verified email and "" when
// the token carries none or it is unverified.
func (s *Store) GetPlatformAdminBySubOrEmail(ctx context.Context, oidcSub, email string) (PlatformAdmin, error) {
	admin, err := s.getPlatformAdminWhere(ctx, "oidc_sub = $1", oidcSub)
	if err == nil || !errors.Is(err, ErrUnknownPlatformAdmin) {
		return admin, err
	}
	if email == "" {
		return PlatformAdmin{}, ErrUnknownPlatformAdmin
	}
	admin, err = s.getPlatformAdminWhere(ctx, "email = $1", email)
	if err != nil {
		return PlatformAdmin{}, err
	}
	if admin.OIDCSub != oidcSub {
		// Adopt: the row was seeded by email with a
		// placeholder subject. Re-key it onto the
		// caller's subject. Safe against clobbering
		// another row: a row with the caller's subject
		// would have matched the first lookup, so the
		// PK update cannot collide.
		if _, uerr := s.db.ExecContext(ctx,
			`UPDATE platform_admins SET oidc_sub = $1 WHERE oidc_sub = $2`,
			oidcSub, admin.OIDCSub); uerr != nil {
			return PlatformAdmin{}, fmt.Errorf("store: adopt platform admin sub: %w", uerr)
		}
		admin.OIDCSub = oidcSub
	}
	return admin, nil
}

// getPlatformAdminWhere is the single-row read behind the
// Get / BySubOrEmail lookups.
func (s *Store) getPlatformAdminWhere(ctx context.Context, where string, arg string) (PlatformAdmin, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT oidc_sub, email, display_name, added_at, COALESCE(added_by, '')
		FROM platform_admins
		WHERE `+where+`
	`, arg)
	return scanPlatformAdmin(row)
}

// ListPlatformAdmins returns every row ordered by add time
// (oldest first) — the settings page's (BOOP-287e) read.
func (s *Store) ListPlatformAdmins(ctx context.Context) ([]PlatformAdmin, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT oidc_sub, email, display_name, added_at, COALESCE(added_by, '')
		FROM platform_admins
		ORDER BY added_at ASC, oidc_sub ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("store: list platform admins: %w", err)
	}
	defer rows.Close()
	out := []PlatformAdmin{}
	for rows.Next() {
		a, err := scanPlatformAdmin(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list platform admins: %w", err)
	}
	return out, nil
}

// DeletePlatformAdmin removes the row matching the subject,
// or returns ErrUnknownPlatformAdmin. The admin-management
// DELETE endpoint (BOOP-287e) calls this.
func (s *Store) DeletePlatformAdmin(ctx context.Context, oidcSub string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM platform_admins WHERE oidc_sub = $1`, oidcSub)
	if err != nil {
		return fmt.Errorf("store: delete platform admin: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrUnknownPlatformAdmin
	}
	return nil
}

// scanner is the minimal surface scanPlatformAdmin needs —
// satisfied by both *sql.Row and *sql.Rows.
type scanner interface {
	Scan(dest ...any) error
}

// scanPlatformAdmin decodes one row. added_at is stored as
// RFC3339Nano; a legacy write that somehow left it
// unparseable degrades to the zero time rather than failing
// the whole list.
func scanPlatformAdmin(row scanner) (PlatformAdmin, error) {
	var (
		a       PlatformAdmin
		addedAt string
	)
	err := row.Scan(&a.OIDCSub, &a.Email, &a.DisplayName, &addedAt, &a.AddedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return PlatformAdmin{}, ErrUnknownPlatformAdmin
	}
	if err != nil {
		return PlatformAdmin{}, fmt.Errorf("store: scan platform admin: %w", err)
	}
	if t, perr := time.Parse(time.RFC3339Nano, addedAt); perr == nil {
		a.AddedAt = t
	}
	return a, nil
}
