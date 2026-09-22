package store

// BOOP-287: the feature_flags data layer. The settings UI
// (BOOP-287e) toggles rows; submitJob resolves the tenant's
// enabled rows against the run's bucketed user hash into
// the BOOP_FEATURE_FLAGS_JSON env var (D1). Flag KEYS are
// free-form strings — the runner's lib/flags.ts accessor
// owns the contract on the consumer side.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// FeatureFlag is one row in the feature_flags table. The
// json tags are the wire contract (the spec's FeatureFlag
// schema — the settings page + the api-client types read
// the snake_case names).
type FeatureFlag struct {
	TenantID   string    `json:"tenant_id"`
	FlagKey    string    `json:"flag_key"`
	Enabled    bool      `json:"enabled"`
	RolloutPct int       `json:"rollout_pct"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// ErrUnknownFeatureFlag is the sentinel the single-row
// reads return when no row matches.
var ErrUnknownFeatureFlag = errors.New("store: unknown feature flag")

// UpsertFeatureFlag writes the row keyed (tenant_id,
// flag_key). The settings toggle's write.
func (s *Store) UpsertFeatureFlag(ctx context.Context, f FeatureFlag) (FeatureFlag, error) {
	if f.TenantID == "" {
		return FeatureFlag{}, errors.New("store: UpsertFeatureFlag: empty tenant_id")
	}
	if f.FlagKey == "" {
		return FeatureFlag{}, errors.New("store: UpsertFeatureFlag: empty flag_key")
	}
	if f.RolloutPct < 0 || f.RolloutPct > 100 {
		return FeatureFlag{}, fmt.Errorf("store: UpsertFeatureFlag: rollout_pct %d out of range", f.RolloutPct)
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO feature_flags (tenant_id, flag_key, enabled, rollout_pct, updated_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT(tenant_id, flag_key) DO UPDATE SET
			enabled     = excluded.enabled,
			rollout_pct = excluded.rollout_pct,
			updated_at  = excluded.updated_at
	`,
		f.TenantID, f.FlagKey, boolToInt(f.Enabled), f.RolloutPct,
		now.Format(time.RFC3339Nano),
	)
	if err != nil {
		return FeatureFlag{}, fmt.Errorf("store: upsert feature flag: %w", err)
	}
	return s.GetFeatureFlag(ctx, f.TenantID, f.FlagKey)
}

// GetFeatureFlag returns one row, or ErrUnknownFeatureFlag.
func (s *Store) GetFeatureFlag(ctx context.Context, tenantID, flagKey string) (FeatureFlag, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, flag_key, enabled, rollout_pct, updated_at
		FROM feature_flags
		WHERE tenant_id = $1 AND flag_key = $2
	`, tenantID, flagKey)
	return scanFeatureFlag(row)
}

// ListFeatureFlags returns every row, tenant_id then
// flag_key (the settings page's read). A tenant filter
// narrows to one tenant's rows.
func (s *Store) ListFeatureFlags(ctx context.Context, tenantID string) ([]FeatureFlag, error) {
	query := `
		SELECT tenant_id, flag_key, enabled, rollout_pct, updated_at
		FROM feature_flags`
	args := []any{}
	if tenantID != "" {
		query += ` WHERE tenant_id = $1`
		args = append(args, tenantID)
	}
	query += ` ORDER BY tenant_id ASC, flag_key ASC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list feature flags: %w", err)
	}
	defer rows.Close()
	out := []FeatureFlag{}
	for rows.Next() {
		f, err := scanFeatureFlag(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list feature flags rows: %w", err)
	}
	return out, nil
}

// DeleteFeatureFlag removes one row, or
// ErrUnknownFeatureFlag. A deleted flag resolves as absent
// on the next Job — no receiver restart needed.
func (s *Store) DeleteFeatureFlag(ctx context.Context, tenantID, flagKey string) error {
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM feature_flags WHERE tenant_id = $1 AND flag_key = $2
	`, tenantID, flagKey)
	if err != nil {
		return fmt.Errorf("store: delete feature flag: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrUnknownFeatureFlag
	}
	return nil
}

// ResolveFeatureFlags answers the submitJob question: which
// of this tenant's enabled flags apply to a run bucketed at
// hashBucket (user_id % 100)? Only enabled rows with
// rollout_pct > hashBucket come back — the runner receives
// exactly the resolved set, so a partially-rolled-out flag
// is invisible to the runs outside the rollout. The map is
// key→true (absent = off); no receiver restart on toggle.
func (s *Store) ResolveFeatureFlags(ctx context.Context, tenantID string, hashBucket int) (map[string]bool, error) {
	rows, err := s.ListFeatureFlags(ctx, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: resolve feature flags: %w", err)
	}
	out := map[string]bool{}
	for _, f := range rows {
		if f.Enabled && f.RolloutPct > hashBucket {
			out[f.FlagKey] = true
		}
	}
	return out, nil
}

// scanFeatureFlag decodes one row.
func scanFeatureFlag(row interface{ Scan(dest ...any) error }) (FeatureFlag, error) {
	var (
		f         FeatureFlag
		enabled   int
		updatedAt string
	)
	err := row.Scan(&f.TenantID, &f.FlagKey, &enabled, &f.RolloutPct, &updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return FeatureFlag{}, ErrUnknownFeatureFlag
	}
	if err != nil {
		return FeatureFlag{}, fmt.Errorf("store: scan feature flag: %w", err)
	}
	f.Enabled = enabled != 0
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		f.UpdatedAt = t
	}
	return f, nil
}
