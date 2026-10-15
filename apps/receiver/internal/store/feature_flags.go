package store

// BOOP-44: the feature_flags data layer. The settings UI
// (BOOP-44) toggles rows; submitJob resolves the tenant's
// enabled rows against the run's bucketed user hash into
// the BOOP_FEATURE_FLAGS_JSON env var (D1). Flag KEYS are
// free-form strings — the runner's lib/flags.ts accessor
// owns the contract on the consumer side.
//
// BOOP-354: a repo may carry its own decision that OVERRIDES
// the tenant-wide row for that repo. Repo overrides live in
// the separate feature_flag_repo_overrides table so the
// tenant table and its primary key stay untouched: "no row
// at repo scope" (inherit the tenant row) stays distinct
// from "row present but disabled" (explicit off for that
// repo), and the additive migration carries no nullable-key
// trick. Repo identity is the owner/name string the webhook
// payload already carries.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// FeatureFlag is one row. RepoFullName is empty for a
// tenant-wide row (the feature_flags table) and owner/name
// for a repo override (feature_flag_repo_overrides). The
// json tags are the wire contract (the spec's FeatureFlag
// schema — the settings page + the api-client types read
// the snake_case names).
type FeatureFlag struct {
	TenantID     string    `json:"tenant_id"`
	RepoFullName string    `json:"repo_full_name"`
	FlagKey      string    `json:"flag_key"`
	Enabled      bool      `json:"enabled"`
	RolloutPct   int       `json:"rollout_pct"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// ErrUnknownFeatureFlag is the sentinel the single-row
// reads return when no row matches.
var ErrUnknownFeatureFlag = errors.New("store: unknown feature flag")

// validateFeatureFlag rejects the inputs no table should
// accept, shared by the tenant + repo upserts.
func validateFeatureFlag(f FeatureFlag) error {
	if f.TenantID == "" {
		return errors.New("store: feature flag: empty tenant_id")
	}
	if f.FlagKey == "" {
		return errors.New("store: feature flag: empty flag_key")
	}
	if f.RolloutPct < 0 || f.RolloutPct > 100 {
		return fmt.Errorf("store: feature flag: rollout_pct %d out of range", f.RolloutPct)
	}
	// A repo scope is owner/name. Reject a slash-free value here,
	// not only in the handler: an override keyed on a value the
	// resolver's owner+"/"+repo join can never equal is a
	// permanently dead row that silently gates nothing (BOOP-354).
	if f.RepoFullName != "" {
		owner, name, ok := strings.Cut(f.RepoFullName, "/")
		if !ok || owner == "" || name == "" {
			return fmt.Errorf("store: feature flag: repo_full_name %q must be owner/name", f.RepoFullName)
		}
	}
	return nil
}

// UpsertFeatureFlag writes the row keyed by (tenant_id,
// flag_key) — tenant-wide — or by (tenant_id, repo_full_name,
// flag_key) when RepoFullName is set. The settings toggle's
// write.
func (s *Store) UpsertFeatureFlag(ctx context.Context, f FeatureFlag) (FeatureFlag, error) {
	if err := validateFeatureFlag(f); err != nil {
		return FeatureFlag{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if f.RepoFullName == "" {
		_, err := s.db.ExecContext(ctx, `
			INSERT INTO feature_flags (tenant_id, flag_key, enabled, rollout_pct, updated_at)
			VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT(tenant_id, flag_key) DO UPDATE SET
				enabled     = excluded.enabled,
				rollout_pct = excluded.rollout_pct,
				updated_at  = excluded.updated_at
		`, f.TenantID, f.FlagKey, boolToInt(f.Enabled), f.RolloutPct, now)
		if err != nil {
			return FeatureFlag{}, fmt.Errorf("store: upsert feature flag: %w", err)
		}
	} else {
		_, err := s.db.ExecContext(ctx, `
			INSERT INTO feature_flag_repo_overrides (tenant_id, repo_full_name, flag_key, enabled, rollout_pct, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT(tenant_id, repo_full_name, flag_key) DO UPDATE SET
				enabled     = excluded.enabled,
				rollout_pct = excluded.rollout_pct,
				updated_at  = excluded.updated_at
		`, f.TenantID, f.RepoFullName, f.FlagKey, boolToInt(f.Enabled), f.RolloutPct, now)
		if err != nil {
			return FeatureFlag{}, fmt.Errorf("store: upsert feature flag override: %w", err)
		}
	}
	return s.GetFeatureFlag(ctx, f.TenantID, f.RepoFullName, f.FlagKey)
}

// GetFeatureFlag returns one row, or ErrUnknownFeatureFlag.
// An empty repoFullName reads the tenant-wide row.
func (s *Store) GetFeatureFlag(ctx context.Context, tenantID, repoFullName, flagKey string) (FeatureFlag, error) {
	if repoFullName == "" {
		row := s.db.QueryRowContext(ctx, `
			SELECT tenant_id, flag_key, enabled, rollout_pct, updated_at
			FROM feature_flags
			WHERE tenant_id = $1 AND flag_key = $2
		`, tenantID, flagKey)
		return scanFeatureFlag(row)
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, repo_full_name, flag_key, enabled, rollout_pct, updated_at
		FROM feature_flag_repo_overrides
		WHERE tenant_id = $1 AND repo_full_name = $2 AND flag_key = $3
	`, tenantID, repoFullName, flagKey)
	return scanRepoFeatureFlag(row)
}

// ListFeatureFlags returns every tenant-wide row, tenant_id
// then flag_key. A tenant filter narrows to one tenant's
// rows.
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

// ListRepoFeatureFlagOverrides returns the repo-scoped rows.
// Filters compose: an empty tenantID spans every tenant (the
// admin list passes both empty and shows all), a set tenantID
// narrows to that tenant, and a set repoFullName narrows to
// that repo (the resolver's read).
func (s *Store) ListRepoFeatureFlagOverrides(ctx context.Context, tenantID, repoFullName string) ([]FeatureFlag, error) {
	query := `
		SELECT tenant_id, repo_full_name, flag_key, enabled, rollout_pct, updated_at
		FROM feature_flag_repo_overrides`
	args := []any{}
	where := ""
	if tenantID != "" {
		args = append(args, tenantID)
		where = fmt.Sprintf(" WHERE tenant_id = $%d", len(args))
	}
	if repoFullName != "" {
		args = append(args, repoFullName)
		if where == "" {
			where = fmt.Sprintf(" WHERE repo_full_name = $%d", len(args))
		} else {
			where += fmt.Sprintf(" AND repo_full_name = $%d", len(args))
		}
	}
	query += where + ` ORDER BY tenant_id ASC, repo_full_name ASC, flag_key ASC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list feature flag overrides: %w", err)
	}
	defer rows.Close()
	out := []FeatureFlag{}
	for rows.Next() {
		f, err := scanRepoFeatureFlag(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list feature flag override rows: %w", err)
	}
	return out, nil
}

// DeleteFeatureFlag removes one row, or
// ErrUnknownFeatureFlag. An empty repoFullName deletes the
// tenant-wide row; a set repoFullName deletes the repo
// override (leaving the tenant-wide row to apply again). A
// deleted flag resolves as absent on the next Job — no
// receiver restart needed.
func (s *Store) DeleteFeatureFlag(ctx context.Context, tenantID, repoFullName, flagKey string) error {
	var res sql.Result
	var err error
	if repoFullName == "" {
		res, err = s.db.ExecContext(ctx, `
			DELETE FROM feature_flags WHERE tenant_id = $1 AND flag_key = $2
		`, tenantID, flagKey)
	} else {
		res, err = s.db.ExecContext(ctx, `
			DELETE FROM feature_flag_repo_overrides
			WHERE tenant_id = $1 AND repo_full_name = $2 AND flag_key = $3
		`, tenantID, repoFullName, flagKey)
	}
	if err != nil {
		return fmt.Errorf("store: delete feature flag: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrUnknownFeatureFlag
	}
	return nil
}

// ResolveFeatureFlags answers the submitJob question: which
// flags apply to a run bucketed at hashBucket (user_id %
// 100)? It starts from the tenant-wide enabled rows and then
// applies repo overrides for repoFullName — a repo row
// REPLACES the tenant decision for that repo, so a repo row
// that is disabled (or whose rollout misses the bucket)
// removes the key even when the tenant-wide row enabled it.
// The map is key→true (absent = off); no receiver restart on
// toggle.
func (s *Store) ResolveFeatureFlags(ctx context.Context, tenantID, repoFullName string, hashBucket int) (map[string]bool, error) {
	tenantRows, err := s.ListFeatureFlags(ctx, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: resolve feature flags: %w", err)
	}
	out := map[string]bool{}
	for _, f := range tenantRows {
		if f.Enabled && f.RolloutPct > hashBucket {
			out[f.FlagKey] = true
		}
	}
	if repoFullName == "" {
		return out, nil
	}
	overrides, err := s.ListRepoFeatureFlagOverrides(ctx, tenantID, repoFullName)
	if err != nil {
		return nil, fmt.Errorf("store: resolve feature flag overrides: %w", err)
	}
	for _, o := range overrides {
		if o.Enabled && o.RolloutPct > hashBucket {
			out[o.FlagKey] = true
		} else {
			delete(out, o.FlagKey)
		}
	}
	return out, nil
}

// scanFeatureFlag decodes one feature_flags row.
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

// scanRepoFeatureFlag decodes one feature_flag_repo_overrides
// row, carrying the repo back on the struct.
func scanRepoFeatureFlag(row interface{ Scan(dest ...any) error }) (FeatureFlag, error) {
	var (
		f         FeatureFlag
		enabled   int
		updatedAt string
	)
	err := row.Scan(&f.TenantID, &f.RepoFullName, &f.FlagKey, &enabled, &f.RolloutPct, &updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return FeatureFlag{}, ErrUnknownFeatureFlag
	}
	if err != nil {
		return FeatureFlag{}, fmt.Errorf("store: scan feature flag override: %w", err)
	}
	f.Enabled = enabled != 0
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		f.UpdatedAt = t
	}
	return f, nil
}
