package store

// pr_type_experts (BOOP-292d): the PR-type → default-skill-pool
// map. Previously a static TS map in the runner's classifier
// (PR_TYPE_DEFAULT_POOLS); moved to a seeded, admin-overridable
// store table and threaded to the Job as
// BOOP_PR_TYPE_EXPERTS_JSON. The runner keeps the static map as
// its fallback for a Job without the env.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// PRTypeExpert is one row in the pr_type_experts table.
type PRTypeExpert struct {
	PRType     string    `json:"pr_type"`
	SkillNames []string  `json:"skill_names"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// ErrUnknownPRType is the missing-row sentinel.
var ErrUnknownPRType = errors.New("store: unknown pr type")

const prTypeExpertColumns = `pr_type, skill_names, updated_at`

func scanPRTypeExpert(row interface{ Scan(...any) error }) (PRTypeExpert, error) {
	var (
		e         PRTypeExpert
		raw       []byte
		updatedAt string
	)
	if err := row.Scan(&e.PRType, &raw, &updatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PRTypeExpert{}, ErrUnknownPRType
		}
		return PRTypeExpert{}, fmt.Errorf("store: scan pr_type_expert: %w", err)
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &e.SkillNames); err != nil {
			return PRTypeExpert{}, fmt.Errorf("store: scan pr_type_expert skills: %w", err)
		}
	}
	if e.SkillNames == nil {
		// A JSONB `null` (or empty) column still reads as an empty
		// pool, not a nil slice — the env marshaller would otherwise
		// emit `null` and the runner's array parser would reject it.
		e.SkillNames = []string{}
	}
	t, err := parseTimeCol(updatedAt)
	if err != nil {
		return PRTypeExpert{}, fmt.Errorf("store: scan pr_type_expert updated_at: %w", err)
	}
	e.UpdatedAt = t
	return e, nil
}

// ListPRTypeExperts returns every pool ordered by pr_type. The
// admin list and the Job-env resolution consume it.
func (s *Store) ListPRTypeExperts(ctx context.Context) ([]PRTypeExpert, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+prTypeExpertColumns+` FROM pr_type_experts ORDER BY pr_type ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: list pr_type_experts: %w", err)
	}
	defer rows.Close()
	out := []PRTypeExpert{}
	for rows.Next() {
		e, err := scanPRTypeExpert(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// GetPRTypeExpert returns one pool by pr_type.
func (s *Store) GetPRTypeExpert(ctx context.Context, prType string) (PRTypeExpert, error) {
	if prType == "" {
		return PRTypeExpert{}, ErrUnknownPRType
	}
	row := s.db.QueryRowContext(ctx,
		`SELECT `+prTypeExpertColumns+` FROM pr_type_experts WHERE pr_type = $1`, prType)
	return scanPRTypeExpert(row)
}

// PatchPRTypeExpert replaces one pool's skill list (singular,
// matching GetPRTypeExpert and the getSkill/patchSkill neighbors).
// The row must exist — the admin PATCH is not an upsert, so a typo
// 404s. The caller validates the skill names; the store writes what
// it is given.
func (s *Store) PatchPRTypeExpert(ctx context.Context, prType string, skillNames []string) (PRTypeExpert, error) {
	if prType == "" {
		return PRTypeExpert{}, ErrUnknownPRType
	}
	if skillNames == nil {
		skillNames = []string{}
	}
	body, err := json.Marshal(skillNames)
	if err != nil {
		return PRTypeExpert{}, fmt.Errorf("store: patch pr_type_experts %s: %w", prType, err)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE pr_type_experts SET skill_names = $2, updated_at = now()
		WHERE pr_type = $1
	`, prType, body)
	if err != nil {
		return PRTypeExpert{}, fmt.Errorf("store: patch pr_type_experts %s: %w", prType, err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return PRTypeExpert{}, ErrUnknownPRType
	}
	return s.GetPRTypeExpert(ctx, prType)
}

// PRTypeExpertSeedEntry is the embedded fixture's row shape.
type PRTypeExpertSeedEntry struct {
	PRType     string   `json:"pr_type"`
	SkillNames []string `json:"skill_names"`
}

// SeedPRTypeExperts inserts the default pools from the embedded
// fixture. Idempotent: existing rows are never overwritten —
// pool editing is the admin API's job, and a re-seed must not
// clobber a patched list.
func (s *Store) SeedPRTypeExperts(ctx context.Context, entries []PRTypeExpertSeedEntry) error {
	for _, e := range entries {
		if e.PRType == "" {
			continue
		}
		names := e.SkillNames
		if names == nil {
			names = []string{}
		}
		body, err := json.Marshal(names)
		if err != nil {
			return fmt.Errorf("store: seed pr_type_experts %s: %w", e.PRType, err)
		}
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO pr_type_experts (pr_type, skill_names)
			VALUES ($1, $2)
			ON CONFLICT (pr_type) DO NOTHING
		`, e.PRType, body); err != nil {
			return fmt.Errorf("store: seed pr_type_experts %s: %w", e.PRType, err)
		}
	}
	return nil
}

// PRTypeExpertsJSON marshals the table into the Job-env payload:
// a {"<pr-type>": ["skill", ...]} object. Returns "" for an empty
// table so the Job builder omits the env var and the runner's
// static fallback applies.
func (s *Store) PRTypeExpertsJSON(ctx context.Context) (string, error) {
	rows, err := s.ListPRTypeExperts(ctx)
	if err != nil {
		return "", err
	}
	if len(rows) == 0 {
		return "", nil
	}
	doc := make(map[string][]string, len(rows))
	for _, e := range rows {
		doc[e.PRType] = e.SkillNames
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return "", fmt.Errorf("store: marshal pr_type_experts: %w", err)
	}
	return string(encoded), nil
}
