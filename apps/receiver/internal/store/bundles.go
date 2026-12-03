package store

// concern_bundles (BOOP-1369): the catalog's concern bundles.
//
// A bundle is a named group of skills that answer the same
// question kind. It declares the contract kinds it applies to and
// whether it is always-on (mandatory for every contract of those
// kinds). The bundle definitions live beside the skill bodies in
// the catalog (`apps/k8s/base/runner-config/skills/boop/review/
// _bundles.yaml`); the runner's generator writes them into the
// runner's bundle index and into the seed this file's tables are
// seeded from (`apps/receiver/skills/bundle_seed.json`).
//
// The bundle catalog is global, the way the per-PR-type expert
// pools are: it describes what can run, not who may run it. The
// tenant dimension (the tier ceiling and the bundle set a Job
// carries) arrives with the Job env.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/michaelruelas/boop-receiver/skills"
)

// ConcernBundle is one row in the concern_bundles table.
type ConcernBundle struct {
	Name          string    `json:"name"`
	QuestionKind  string    `json:"question_kind"`
	Description   string    `json:"description"`
	ContractKinds []string  `json:"contract_kinds"`
	AlwaysOn      bool      `json:"always_on"`
	Enabled       bool      `json:"enabled"`
	Skills        []string  `json:"skills"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

const concernBundleColumns = `name, question_kind, COALESCE(description, ''),
		contract_kinds, always_on, enabled, created_at, updated_at`

// ErrUnknownConcernBundle is the missing-row sentinel.
var ErrUnknownConcernBundle = errors.New("store: unknown concern bundle")

func scanConcernBundle(row interface{ Scan(...any) error }) (ConcernBundle, error) {
	var (
		b         ConcernBundle
		rawKinds  []byte
		alwaysOn  bool
		enabled   bool
		createdAt string
		updatedAt string
	)
	if err := row.Scan(&b.Name, &b.QuestionKind, &b.Description, &rawKinds,
		&alwaysOn, &enabled, &createdAt, &updatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ConcernBundle{}, ErrUnknownConcernBundle
		}
		return ConcernBundle{}, fmt.Errorf("store: scan concern bundle: %w", err)
	}
	if len(rawKinds) > 0 {
		if err := json.Unmarshal(rawKinds, &b.ContractKinds); err != nil {
			return ConcernBundle{}, fmt.Errorf("store: scan concern bundle contract kinds: %w", err)
		}
	}
	if b.ContractKinds == nil {
		b.ContractKinds = []string{}
	}
	b.AlwaysOn = alwaysOn
	b.Enabled = enabled
	var derr error
	if b.CreatedAt, derr = parseTimeCol(createdAt); derr != nil {
		return ConcernBundle{}, fmt.Errorf("store: scan concern bundle created_at: %w", derr)
	}
	if b.UpdatedAt, derr = parseTimeCol(updatedAt); derr != nil {
		return ConcernBundle{}, fmt.Errorf("store: scan concern bundle updated_at: %w", derr)
	}
	return b, nil
}

// ListConcernBundles returns every bundle ordered by name, each
// with its skill membership.
func (s *Store) ListConcernBundles(ctx context.Context) ([]ConcernBundle, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+concernBundleColumns+` FROM concern_bundles ORDER BY name ASC`)
	if err != nil {
		return nil, fmt.Errorf("store: list concern bundles: %w", err)
	}
	defer rows.Close()
	out := []ConcernBundle{}
	for rows.Next() {
		b, err := scanConcernBundle(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list concern bundles: %w", err)
	}
	if err := s.attachBundleSkills(ctx, out); err != nil {
		return nil, err
	}
	return out, nil
}

// attachBundleSkills fills each bundle's skill membership from the
// membership table.
func (s *Store) attachBundleSkills(ctx context.Context, bundles []ConcernBundle) error {
	if len(bundles) == 0 {
		return nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT bundle_name, skill_name FROM concern_bundle_skills
		ORDER BY bundle_name ASC, skill_name ASC
	`)
	if err != nil {
		return fmt.Errorf("store: list concern bundle skills: %w", err)
	}
	defer rows.Close()
	byBundle := map[string][]string{}
	for rows.Next() {
		var bundle, skill string
		if err := rows.Scan(&bundle, &skill); err != nil {
			return fmt.Errorf("store: scan concern bundle skill: %w", err)
		}
		byBundle[bundle] = append(byBundle[bundle], skill)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("store: list concern bundle skills: %w", err)
	}
	for i := range bundles {
		skills := byBundle[bundles[i].Name]
		if skills == nil {
			skills = []string{}
		}
		bundles[i].Skills = skills
	}
	return nil
}

// GetConcernBundle returns one bundle by name.
func (s *Store) GetConcernBundle(ctx context.Context, name string) (ConcernBundle, error) {
	if name == "" {
		return ConcernBundle{}, ErrUnknownConcernBundle
	}
	row := s.db.QueryRowContext(ctx,
		`SELECT `+concernBundleColumns+` FROM concern_bundles WHERE name = $1`, name)
	b, err := scanConcernBundle(row)
	if err != nil {
		return ConcernBundle{}, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT skill_name FROM concern_bundle_skills
		WHERE bundle_name = $1 ORDER BY skill_name ASC
	`, name)
	if err != nil {
		return ConcernBundle{}, fmt.Errorf("store: list concern bundle skills: %w", err)
	}
	defer rows.Close()
	b.Skills = []string{}
	for rows.Next() {
		var skill string
		if err := rows.Scan(&skill); err != nil {
			return ConcernBundle{}, fmt.Errorf("store: scan concern bundle skill: %w", err)
		}
		b.Skills = append(b.Skills, skill)
	}
	if err := rows.Err(); err != nil {
		return ConcernBundle{}, fmt.Errorf("store: list concern bundle skills: %w", err)
	}
	return b, nil
}

// ConcernBundleSeedEntry is the seed fixture's row shape (generated).
type ConcernBundleSeedEntry struct {
	Name          string   `json:"name"`
	QuestionKind  string   `json:"question_kind"`
	Description   string   `json:"description"`
	ContractKinds []string `json:"contract_kinds"`
	AlwaysOn      bool     `json:"always_on"`
	Skills        []string `json:"skills"`
}

// SeedConcernBundles inserts the catalog's bundles from the
// embedded fixture. Idempotent: an existing row is never
// overwritten — bundle editing is the admin API's job, and a re-seed
// must not clobber an edited bundle. The skill membership is
// additive: a skill a bundle gained appears, a skill it lost stays
// until the row itself is edited.
func (s *Store) SeedConcernBundles(ctx context.Context, entries []ConcernBundleSeedEntry) error {
	for _, e := range entries {
		if e.Name == "" {
			continue
		}
		kinds := e.ContractKinds
		if kinds == nil {
			kinds = []string{}
		}
		body, err := json.Marshal(kinds)
		if err != nil {
			return fmt.Errorf("store: seed concern bundle %s: %w", e.Name, err)
		}
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO concern_bundles (name, question_kind, description, contract_kinds, always_on, enabled)
			VALUES ($1, $2, $3, $4, $5, TRUE)
			ON CONFLICT (name) DO NOTHING
		`, e.Name, e.QuestionKind, e.Description, body, e.AlwaysOn); err != nil {
			return fmt.Errorf("store: seed concern bundle %s: %w", e.Name, err)
		}
		for _, skill := range e.Skills {
			if _, err := s.db.ExecContext(ctx, `
				INSERT INTO concern_bundle_skills (bundle_name, skill_name)
				VALUES ($1, $2)
				ON CONFLICT (bundle_name, skill_name) DO NOTHING
			`, e.Name, skill); err != nil {
				return fmt.Errorf("store: seed concern bundle %s skill %s: %w", e.Name, skill, err)
			}
		}
	}
	return nil
}

// ResolveConcernBundles returns the bundles the runner's catalog
// actually has.
//
// A row outlives a catalog edit: a bundle the catalog dropped (or
// renamed) keeps its row, because a seed never deletes a row an
// operator may have edited. A stale row must never reach a Job —
// the runner's catalog is the truth about what can run — so the
// resolved set is filtered to the bundle names the embedded
// generated seed carries, the same way the runner's resolvedMenu()
// filters the resolved skill names to the ones the runner's catalog
// has.
//
// A disabled bundle is dropped too: the flag is the operator's
// switch.
func (s *Store) ResolveConcernBundles(ctx context.Context) ([]ConcernBundle, error) {
	all, err := s.ListConcernBundles(ctx)
	if err != nil {
		return nil, err
	}
	catalog, err := catalogConcernBundleNames()
	if err != nil {
		return nil, err
	}
	out := []ConcernBundle{}
	for _, b := range all {
		if !b.Enabled {
			continue
		}
		if !catalog[b.Name] {
			continue
		}
		out = append(out, b)
	}
	return out, nil
}

// catalogConcernBundleNames returns the bundle names the runner's
// catalog has. The embedded seed is written by the runner's
// generator from the same catalog the runner's bundle index is
// generated from, so it is the catalog's truth on this side.
func catalogConcernBundleNames() (map[string]bool, error) {
	raw, err := skills.FS.ReadFile("bundle_seed.json")
	if err != nil {
		return nil, fmt.Errorf("store: read the bundle seed: %w", err)
	}
	var doc struct {
		Bundles []struct {
			Name string `json:"name"`
		} `json:"bundles"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("store: parse the bundle seed: %w", err)
	}
	names := make(map[string]bool, len(doc.Bundles))
	for _, b := range doc.Bundles {
		if b.Name == "" {
			continue
		}
		names[b.Name] = true
	}
	return names, nil
}
