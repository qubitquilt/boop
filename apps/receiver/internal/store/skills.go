package store

// Skills + tier quotas (BOOP-49): the review-skill catalog
// lives in the DB (seeded from the generated index — see
// apps/receiver/skills), tier_skill_quotas carries the
// per-tier packet ceiling (BOOP-1370: the ladder counts
// packets, not skills), and ResolveSkills produces the
// eligible menu the Job's BOOP_SKILLS_JSON carries.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Skill is one row in the skills table.
type Skill struct {
	Name              string          `json:"name"`
	DisplayName       string          `json:"display_name"`
	Description       string          `json:"description"`
	Bucket            string          `json:"bucket"`
	Effort            int             `json:"effort"`
	File              string          `json:"file"`
	PromptTemplate    json.RawMessage `json:"prompt_template"`
	ModelDefault      string          `json:"model_default"`
	TemperatureDefault float64        `json:"temperature_default"`
	TierMin           TenantPlan      `json:"tier_min"`
	MaxConcurrency    int             `json:"max_concurrency"`
	Enabled           bool            `json:"enabled"`
	CreatedAt         time.Time       `json:"created_at"`
	UpdatedAt         time.Time       `json:"updated_at"`
}

const skillColumns = `name, COALESCE(display_name, ''), COALESCE(description, ''), bucket, effort,
		COALESCE(file, ''), prompt_template, COALESCE(model_default, ''),
		temperature_default, COALESCE(tier_min, 'solo'), max_concurrency,
		enabled, created_at, updated_at`

// ErrUnknownSkill is the missing-row sentinel.
var ErrUnknownSkill = errors.New("store: unknown skill")

func scanSkill(row interface{ Scan(...any) error }) (Skill, error) {
	var (
		sk        Skill
		effort    int
		temp      float64
		maxConc   int
		enabled   int
		createdAt string
		updatedAt string
	)
	if err := row.Scan(&sk.Name, &sk.DisplayName, &sk.Description, &sk.Bucket, &effort,
		&sk.File, &sk.PromptTemplate, &sk.ModelDefault,
		&temp, &sk.TierMin, &maxConc,
		&enabled, &createdAt, &updatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Skill{}, ErrUnknownSkill
		}
		return Skill{}, fmt.Errorf("store: scan skill: %w", err)
	}
	sk.Effort = effort
	sk.TemperatureDefault = temp
	sk.MaxConcurrency = maxConc
	sk.Enabled = enabled != 0
	var derr error
	if sk.CreatedAt, derr = parseTimeCol(createdAt); derr != nil {
		return Skill{}, fmt.Errorf("store: scan skill created_at: %w", derr)
	}
	if sk.UpdatedAt, derr = parseTimeCol(updatedAt); derr != nil {
		return Skill{}, fmt.Errorf("store: scan skill updated_at: %w", derr)
	}
	return sk, nil
}

// ListSkills returns every skill ordered by name. The admin
// list is the primary consumer; the picker filters in Go.
func (s *Store) ListSkills(ctx context.Context) ([]Skill, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT ` + skillColumns + ` FROM skills ORDER BY name ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: list skills: %w", err)
	}
	defer rows.Close()
	out := []Skill{}
	for rows.Next() {
		sk, err := scanSkill(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sk)
	}
	return out, rows.Err()
}

// GetSkill returns one skill by name.
func (s *Store) GetSkill(ctx context.Context, name string) (Skill, error) {
	if name == "" {
		return Skill{}, ErrUnknownSkill
	}
	row := s.db.QueryRowContext(ctx, `SELECT `+skillColumns+` FROM skills WHERE name = $1`, name)
	return scanSkill(row)
}

// PatchSkill updates the admin-editable columns. nil fields
// are left unchanged; the row must exist (the admin API's
// PATCH is not an upsert — typos 404, they do not create
// rows).
func (s *Store) PatchSkill(ctx context.Context, name string, patch SkillPatch) (Skill, error) {
	prior, err := s.GetSkill(ctx, name)
	if err != nil {
		return Skill{}, err
	}
	if patch.PromptTemplate != nil {
		prior.PromptTemplate = *patch.PromptTemplate
	}
	if patch.ModelDefault != nil {
		prior.ModelDefault = *patch.ModelDefault
	}
	if patch.TemperatureDefault != nil {
		prior.TemperatureDefault = *patch.TemperatureDefault
	}
	if patch.TierMin != nil {
		prior.TierMin = *patch.TierMin
	}
	if patch.Enabled != nil {
		prior.Enabled = *patch.Enabled
	}
	if patch.MaxConcurrency != nil {
		prior.MaxConcurrency = *patch.MaxConcurrency
	}
	now := time.Now().UTC()
	if _, err := s.db.ExecContext(ctx, `
		UPDATE skills SET prompt_template = $2, model_default = $3,
			temperature_default = $4, tier_min = $5, enabled = $6,
			max_concurrency = $7, updated_at = $8
		WHERE name = $1
	`, name, []byte(prior.PromptTemplate), prior.ModelDefault,
		prior.TemperatureDefault, string(prior.TierMin), boolToInt(prior.Enabled),
		prior.MaxConcurrency, now.Format(time.RFC3339Nano)); err != nil {
		return Skill{}, fmt.Errorf("store: patch skill: %w", err)
	}
	return s.GetSkill(ctx, name)
}

// SkillPatch is the PATCH body (pointer fields = "set this").
type SkillPatch struct {
	PromptTemplate     *json.RawMessage `json:"-"`
	ModelDefault       *string
	TemperatureDefault *float64
	TierMin            *TenantPlan
	Enabled            *bool
	MaxConcurrency     *int
}

// TierPacketQuota is the per-tier packet ceiling.
//
// BOOP-1370: the ladder counts packets, not skills. The stored
// column is tier_skill_quotas.max_packets_per_review (renamed from
// max_skills_per_review in migration v70); the numbers are unchanged
// — solo 3, power_solo 5, team 8, enterprise 12 — only the unit
// changed.
type TierPacketQuota struct {
	Tier                TenantPlan `json:"tier"`
	MaxPacketsPerReview int        `json:"max_packets_per_review"`
	Description         string     `json:"description"`
}

// GetTierPacketQuota returns the packet ceiling for one tier. An
// unknown tier yields the solo rung (fail closed to the smallest
// ceiling, never to unbounded).
func (s *Store) GetTierPacketQuota(ctx context.Context, tier TenantPlan) (TierPacketQuota, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT tier, max_packets_per_review, COALESCE(description, '')
		FROM tier_skill_quotas WHERE tier = $1
	`, string(tier))
	var q TierPacketQuota
	if err := row.Scan(&q.Tier, &q.MaxPacketsPerReview, &q.Description); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// Unknown tier → the smallest ceiling.
			row2 := s.db.QueryRowContext(ctx, `
				SELECT tier, max_packets_per_review, COALESCE(description, '')
				FROM tier_skill_quotas ORDER BY max_packets_per_review ASC LIMIT 1
			`)
			if err2 := row2.Scan(&q.Tier, &q.MaxPacketsPerReview, &q.Description); err2 != nil {
				return TierPacketQuota{}, fmt.Errorf("store: tier quota %s: %w", tier, err2)
			}
			return q, nil
		}
		return TierPacketQuota{}, fmt.Errorf("store: tier quota %s: %w", tier, err)
	}
	return q, nil
}

// UpdateTierPacketQuota sets the ceiling (the admin tiers
// PATCH). Returns sql.ErrNoRows for an unknown tier — the
// ladder is fixed at migration time; adding a tier is a
// migration, not a PATCH.
func (s *Store) UpdateTierPacketQuota(ctx context.Context, tier TenantPlan, maxPerReview int) (TierPacketQuota, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE tier_skill_quotas SET max_packets_per_review = $2 WHERE tier = $1
	`, string(tier), maxPerReview)
	if err != nil {
		return TierPacketQuota{}, fmt.Errorf("store: update tier quota: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return TierPacketQuota{}, sql.ErrNoRows
	}
	return s.GetTierPacketQuota(ctx, tier)
}

// SeedSkills inserts the embedded fixture skills
// (BOOP-49 D3). Idempotent: existing rows are never
// overwritten — skill editing is the admin API's job, and a
// re-seed must not clobber a patched prompt.
func (s *Store) SeedSkills(ctx context.Context, fixtures []SkillSeedEntry) error {
	for _, f := range fixtures {
		body, err := json.Marshal(f.PromptTemplate)
		if err != nil {
			return fmt.Errorf("store: seed skill %s: %w", f.Name, err)
		}
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO skills (name, display_name, description, bucket, effort, file,
				prompt_template, tier_min, max_concurrency, enabled)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)
			ON CONFLICT (name) DO NOTHING
		`, f.Name, f.DisplayName, f.Description, f.Bucket, f.Effort, f.File,
			body, f.TierMin, f.MaxConcurrency); err != nil {
			return fmt.Errorf("store: seed skill %s: %w", f.Name, err)
		}
	}
	return nil
}

// TierRank orders the plan ladder (the tier gate's
// comparison helper; the persona package keeps its own
// copy to avoid a store↔persona cycle).
func TierRank(plan string) int {
	return tierRank(plan)
}

// personaRank orders the plan ladder (same shape the
// persona tier gate uses).
func tierRank(plan string) int {
	switch plan {
	case "solo":
		return 0
	case "power_solo":
		return 1
	case "team":
		return 2
	case "enterprise":
		return 3
	default:
		return -1
	}
}

// SkillSeedEntry is the seed fixture's shape (generated).
type SkillSeedEntry struct {
	Name           string          `json:"name"`
	DisplayName    string          `json:"display_name"`
	Description    string          `json:"description"`
	Bucket         string          `json:"bucket"`
	Effort         int             `json:"effort"`
	File           string          `json:"file"`
	PromptTemplate struct {
		Name         string   `json:"name"`
		Role         string   `json:"role"`
		SystemPrompt string   `json:"system_prompt"`
		OutputSchema any      `json:"output_schema"`
		Examples     []string `json:"examples"`
	} `json:"prompt_template"`
	TierMin        string `json:"tier_min"`
	MaxConcurrency int    `json:"max_concurrency"`
}

// ResolvedSkills is the eligible skill menu the Job env carries
// (BOOP-49 D4/D5). Skills is the full eligible set, NOT capped to
// Quota — the runner's selectSkills caps the dispatched panel.
type ResolvedSkills struct {
	TenantID string `json:"tenant_id"`
	Plan     string `json:"plan"`
	TierMin  string `json:"tier_min"`
	// Quota is the tier's packet ceiling (BOOP-1370); Skills is the
	// full menu, NOT capped to it. The runner's dispatch reads this
	// number as the panel ceiling it applies today; the packet
	// dispatch reads it as the packet ceiling. The two are the same
	// number, so the interim behavior is unchanged.
	Quota  int     `json:"quota"`
	Skills []Skill `json:"skills"`
}

// eligibleSkills is one tenant's dispatch gate: the skills it may
// run and its tier's packet ceiling, resolved in one pass.
//
// ResolveSkills projects it into the Job's menu; ResolvePacketSet
// reads the same gate for bundle membership and the ceiling. Sharing
// the gate is deliberate, and the packet set reads the gate rather
// than the menu, so a future change to how the menu is built (a
// receiver-side cap, say) cannot silently shrink the packet set or
// move the number.
type eligibleSkills struct {
	tenantID string
	plan     TenantPlan
	quota    int
	skills   []Skill
}

// names is the gate as a membership set: a bundle may dispatch
// exactly these skills.
func (e eligibleSkills) names() map[string]bool {
	out := make(map[string]bool, len(e.skills))
	for _, sk := range e.skills {
		out[sk.Name] = true
	}
	return out
}

// resolveEligibleSkills is the gate both resolvers read: enabled +
// tier-eligible → the tenant's default_skill_set allow-list
// (null/empty = the whole eligible set), ordered by name, plus the
// tier's packet ceiling. Errors come back unwrapped so each caller
// names its own operation.
func (s *Store) resolveEligibleSkills(ctx context.Context, tenantID string) (eligibleSkills, error) {
	tenant, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return eligibleSkills{}, err
	}
	quota, err := s.GetTierPacketQuota(ctx, tenant.Plan)
	if err != nil {
		return eligibleSkills{}, err
	}
	all, err := s.ListSkills(ctx)
	if err != nil {
		return eligibleSkills{}, err
	}
	cfg, err := s.GetTenantConfig(ctx, tenantID)
	if err != nil && err != ErrUnknownTenantConfig {
		return eligibleSkills{}, err
	}

	allow := map[string]bool{}
	hasAllowList := cfg.DefaultSkillSet != nil && len(cfg.DefaultSkillSet) > 0
	for _, name := range cfg.DefaultSkillSet {
		allow[name] = true
	}

	out := make([]Skill, 0, len(all))
	for _, sk := range all {
		if !sk.Enabled {
			continue
		}
		if tierRank(string(sk.TierMin)) > tierRank(string(tenant.Plan)) {
			continue
		}
		if hasAllowList && !allow[sk.Name] {
			continue
		}
		out = append(out, sk)
	}
	return eligibleSkills{
		tenantID: tenantID,
		plan:     tenant.Plan,
		quota:    quota.MaxPacketsPerReview,
		skills:   out,
	}, nil
}

// ResolveSkills produces the eligible dispatch menu for one
// tenant: enabled + tier-eligible → the tenant's
// default_skill_set allow-list (null/empty = the whole eligible
// set), ordered by name. The tier quota is the dispatch
// CEILING the runner applies (`selectSkills` caps the panel
// there) — it does NOT cap the menu. The classifier ranks the
// full eligible set, so a confident pick is never silently
// dropped by the dispatch filter and the per-type fallback has
// coverage (BOOP-343 follow-up).
func (s *Store) ResolveSkills(ctx context.Context, tenantID string) (ResolvedSkills, error) {
	eligible, err := s.resolveEligibleSkills(ctx, tenantID)
	if err != nil {
		return ResolvedSkills{}, fmt.Errorf("store: resolve skills: %w", err)
	}
	return ResolvedSkills{
		TenantID: eligible.tenantID,
		Plan:     string(eligible.plan),
		TierMin:  string(eligible.plan),
		Quota:    eligible.quota,
		Skills:   eligible.skills,
	}, nil
}
