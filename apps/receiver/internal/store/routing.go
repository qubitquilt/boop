package store

// The routing table (BOOP-562, #1072).
//
// Each row in routing_rules maps a GitHub webhook event type to a
// runner profile, with an enabled flag and optional per-tenant
// scope (tenant_id = '' is the platform default; a non-empty
// tenant_id overrides the platform default for that tenant).
//
// Profile validation is load-time and save-time:
//   - An enabled row MUST name an existing profile in the profiles
//     table. Saving or loading an enabled row whose profile does not
//     exist fails closed with ErrUnknownProfile.
//   - A disabled row does NOT require the target profile to exist
//     yet (for example, app-management events with no runner profile,
//     or a disabled issues -> triage row staged ahead of the triage
//     profile).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrUnknownRoutingRule is returned when no routing rule matches the
// requested event type (and tenant scope).
var ErrUnknownRoutingRule = errors.New("store: unknown routing rule")

// RoutingRule maps a GitHub webhook event type to a runner profile.
type RoutingRule struct {
	// TenantID is the tenant scope for an override, or "" for the
	// platform-wide default rule.
	TenantID string `json:"tenant_id"`
	// EventType is the GitHub X-GitHub-Event name (e.g.
	// "pull_request", "issue_comment").
	EventType string `json:"event_type"`
	// ProfileName names the runner profile in the profiles table.
	// May be empty or name a not-yet-created profile when Enabled
	// is false; must name an existing profile when Enabled is true.
	ProfileName string `json:"profile_name"`
	// Enabled controls whether ingress may dispatch a workflow for
	// this event type.
	Enabled   bool      `json:"enabled"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// validateRoutingProfile confirms that profileName exists in the
// profiles table (and decodes cleanly). An empty or missing profile
// returns ErrUnknownProfile.
func (s *Store) validateRoutingProfile(ctx context.Context, profileName string) error {
	if profileName == "" {
		return fmt.Errorf("%w: empty profile name", ErrUnknownProfile)
	}
	if _, err := s.GetProfile(ctx, profileName); err != nil {
		if errors.Is(err, ErrUnknownProfile) {
			return fmt.Errorf("%w: %q", ErrUnknownProfile, profileName)
		}
		return fmt.Errorf("store: validate routing profile %q: %w", profileName, err)
	}
	return nil
}

// getRawRoutingRule reads the exact routing_rules row without profile
// validation so save-time bound checks can inspect disabled or
// unresolvable platform defaults directly.
func (s *Store) getRawRoutingRule(ctx context.Context, tenantID, eventType string) (RoutingRule, error) {
	var r RoutingRule
	err := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, event_type, profile_name, enabled, created_at, updated_at
		FROM routing_rules
		WHERE tenant_id = $1 AND event_type = $2
	`, tenantID, eventType).Scan(
		&r.TenantID, &r.EventType, &r.ProfileName, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		return RoutingRule{}, err
	}
	return r, nil
}

// validateTenantRoutingRule enforces the platform's tenant routing bounds
// (BOOP-563) and normalizes an empty profile name when disabling a row so
// the row keeps the platform default's profile.
func (s *Store) validateTenantRoutingRule(ctx context.Context, rule RoutingRule) (RoutingRule, error) {
	platformDefault, err := s.getRawRoutingRule(ctx, "", rule.EventType)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RoutingRule{}, fmt.Errorf("%w: unknown event route %q; tenants may not add event routes", ErrRoutingBoundViolation, rule.EventType)
		}
		return RoutingRule{}, fmt.Errorf("store: read platform routing default for %q: %w", rule.EventType, err)
	}
	if platformDefault.ProfileName == "" {
		return RoutingRule{}, fmt.Errorf("%w: event %q is platform-owned and cannot be overridden by a tenant", ErrRoutingBoundViolation, rule.EventType)
	}
	if rule.ProfileName != "" && rule.ProfileName != platformDefault.ProfileName {
		return RoutingRule{}, fmt.Errorf("%w: tenant may not repoint event %q from profile %q to %q", ErrRoutingBoundViolation, rule.EventType, platformDefault.ProfileName, rule.ProfileName)
	}
	if !platformDefault.Enabled && rule.Enabled {
		return RoutingRule{}, fmt.Errorf("%w: tenant may not enable platform-disabled event %q", ErrRoutingBoundViolation, rule.EventType)
	}
	if rule.ProfileName == "" && !rule.Enabled {
		rule.ProfileName = platformDefault.ProfileName
	}
	return rule, nil
}

// UpsertRoutingRule creates or updates a routing rule.
//
// When rule.TenantID is non-empty, the write must stay within the
// platform's tenant routing bounds (see TenantRoutingBounds); violations
// fail closed with ErrRoutingBoundViolation without writing the row.
// When rule.Enabled is true, rule.ProfileName must exist in the
// profiles table; otherwise UpsertRoutingRule fails closed with
// ErrUnknownProfile without writing the row. When rule.Enabled is
// false, the target profile is not required to exist yet.
func (s *Store) UpsertRoutingRule(ctx context.Context, rule RoutingRule) (RoutingRule, error) {
	if rule.EventType == "" {
		return RoutingRule{}, fmt.Errorf("store: UpsertRoutingRule: empty event type")
	}
	if rule.TenantID != "" {
		normalized, err := s.validateTenantRoutingRule(ctx, rule)
		if err != nil {
			return RoutingRule{}, err
		}
		rule = normalized
	}
	if rule.Enabled {
		if err := s.validateRoutingProfile(ctx, rule.ProfileName); err != nil {
			return RoutingRule{}, err
		}
	}
	now := time.Now().UTC()
	var createdAt, updatedAt time.Time
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO routing_rules (
			tenant_id, event_type, profile_name, enabled, created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (tenant_id, event_type) DO UPDATE SET
			profile_name = excluded.profile_name,
			enabled      = excluded.enabled,
			updated_at   = excluded.updated_at
		RETURNING created_at, updated_at
	`, rule.TenantID, rule.EventType, rule.ProfileName, rule.Enabled, now, now).Scan(&createdAt, &updatedAt)
	if err != nil {
		return RoutingRule{}, fmt.Errorf("store: upsert routing rule (%q, %q): %w", rule.TenantID, rule.EventType, err)
	}
	rule.CreatedAt = createdAt
	rule.UpdatedAt = updatedAt
	return rule, nil
}

// SeedRoutingRules inserts default routing rules idempotently
// (ON CONFLICT DO NOTHING), preserving any operator-modified rows.
//
// Every enabled seed rule is validated against the profiles table
// before any row is written; an unknown profile fails closed with
// ErrUnknownProfile.
func (s *Store) SeedRoutingRules(ctx context.Context, rules []RoutingRule) error {
	for _, r := range rules {
		if r.EventType == "" {
			return fmt.Errorf("store: SeedRoutingRules: empty event type")
		}
		if r.Enabled {
			if err := s.validateRoutingProfile(ctx, r.ProfileName); err != nil {
				return err
			}
		}
	}
	now := time.Now().UTC()
	for _, r := range rules {
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO routing_rules (
				tenant_id, event_type, profile_name, enabled, created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (tenant_id, event_type) DO NOTHING
		`, r.TenantID, r.EventType, r.ProfileName, r.Enabled, now, now); err != nil {
			return fmt.Errorf("store: seed routing rule (%q, %q): %w", r.TenantID, r.EventType, err)
		}
	}
	return nil
}

// GetRoutingRule reads the exact routing rule for (tenantID, eventType).
//
// If the row is enabled, its profile is validated against the
// profiles table at load time; a missing profile fails closed with
// ErrUnknownProfile.
func (s *Store) GetRoutingRule(ctx context.Context, tenantID, eventType string) (RoutingRule, error) {
	if eventType == "" {
		return RoutingRule{}, ErrUnknownRoutingRule
	}
	r, err := s.getRawRoutingRule(ctx, tenantID, eventType)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RoutingRule{}, fmt.Errorf("%w: (%q, %q)", ErrUnknownRoutingRule, tenantID, eventType)
		}
		return RoutingRule{}, fmt.Errorf("store: get routing rule (%q, %q): %w", tenantID, eventType, err)
	}
	if r.Enabled {
		if err := s.validateRoutingProfile(ctx, r.ProfileName); err != nil {
			return RoutingRule{}, err
		}
	}
	return r, nil
}

// ResolveRoutingRule resolves the effective routing rule for
// (tenantID, eventType): a tenant-scoped override wins over the
// platform default (tenant_id = '') when present.
//
// If the resolved rule is enabled, its profile is validated against
// the profiles table at load time; a missing profile fails closed
// with ErrUnknownProfile. A disabled rule is returned as-is
// (Enabled == false) without requiring the target profile to exist.
func (s *Store) ResolveRoutingRule(ctx context.Context, tenantID, eventType string) (RoutingRule, error) {
	if eventType == "" {
		return RoutingRule{}, ErrUnknownRoutingRule
	}
	var r RoutingRule
	err := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, event_type, profile_name, enabled, created_at, updated_at
		FROM routing_rules
		WHERE event_type = $1 AND tenant_id IN ($2, '')
		ORDER BY CASE WHEN tenant_id = $2 AND $2 <> '' THEN 0 ELSE 1 END
		LIMIT 1
	`, eventType, tenantID).Scan(
		&r.TenantID, &r.EventType, &r.ProfileName, &r.Enabled, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RoutingRule{}, fmt.Errorf("%w: %q (tenant %q)", ErrUnknownRoutingRule, eventType, tenantID)
		}
		return RoutingRule{}, fmt.Errorf("store: resolve routing rule (%q, %q): %w", tenantID, eventType, err)
	}
	if r.Enabled {
		if err := s.validateRoutingProfile(ctx, r.ProfileName); err != nil {
			return RoutingRule{}, err
		}
	}
	return r, nil
}

// ListRoutingRules returns every routing rule for tenantID (pass ""
// for the platform defaults), ordered by event_type.
//
// Every enabled row is validated against the profiles table at load
// time; if any enabled row names a missing profile, ListRoutingRules
// fails closed with ErrUnknownProfile.
func (s *Store) ListRoutingRules(ctx context.Context, tenantID string) ([]RoutingRule, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT r.tenant_id, r.event_type, r.profile_name, r.enabled,
			r.created_at, r.updated_at, (p.name IS NOT NULL) AS profile_exists
		FROM routing_rules r
		LEFT JOIN profiles p ON p.name = r.profile_name
		WHERE r.tenant_id = $1
		ORDER BY r.event_type ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list routing rules: %w", err)
	}
	defer rows.Close()
	var out []RoutingRule
	for rows.Next() {
		var (
			r             RoutingRule
			profileExists bool
		)
		if err := rows.Scan(
			&r.TenantID, &r.EventType, &r.ProfileName, &r.Enabled,
			&r.CreatedAt, &r.UpdatedAt, &profileExists,
		); err != nil {
			return nil, fmt.Errorf("store: scan routing rule: %w", err)
		}
		if r.Enabled && !profileExists {
			return nil, fmt.Errorf("%w: %q (event %q, tenant %q)", ErrUnknownProfile, r.ProfileName, r.EventType, r.TenantID)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list routing rules rows: %w", err)
	}
	return out, nil
}

// ValidateRoutingTable verifies that every enabled row in
// routing_rules (across platform defaults and tenant overrides)
// references an existing profile in the profiles table.
//
// Returns ErrUnknownProfile naming the offending row if any enabled
// row points to a missing profile.
func (s *Store) ValidateRoutingTable(ctx context.Context) error {
	var tenantID, eventType, profileName string
	err := s.db.QueryRowContext(ctx, `
		SELECT r.tenant_id, r.event_type, r.profile_name
		FROM routing_rules r
		LEFT JOIN profiles p ON p.name = r.profile_name
		WHERE r.enabled = TRUE AND p.name IS NULL
		ORDER BY r.tenant_id ASC, r.event_type ASC
		LIMIT 1
	`).Scan(&tenantID, &eventType, &profileName)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("store: validate routing table: %w", err)
	}
	return fmt.Errorf("%w: %q (event %q, tenant %q)", ErrUnknownProfile, profileName, eventType, tenantID)
}
