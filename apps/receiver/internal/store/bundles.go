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
)

// ConcernBundle is one row in the concern_bundles table. It is the
// row, not a wire shape: the column names stay inside the store,
// and ResolvedConcernBundle is what crosses the boundary, so a
// column rename cannot break a consumer.
type ConcernBundle struct {
	Name          string
	QuestionKind  string
	Description   string
	ContractKinds []string
	AlwaysOn      bool
	Enabled       bool
	Skills        []string
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// ResolvedConcernBundle is one bundle as it crosses the boundary:
// the resolved shape a Job's payload or an API response carries.
// It holds no row internals — enabled, created_at, and updated_at
// are the store's business, and a resolved bundle is enabled by
// construction — the same separation ResolvedSkills gives the
// skill rows.
type ResolvedConcernBundle struct {
	Name          string   `json:"name"`
	QuestionKind  string   `json:"question_kind"`
	Description   string   `json:"description"`
	ContractKinds []string `json:"contract_kinds"`
	AlwaysOn      bool     `json:"always_on"`
	Skills        []string `json:"skills"`
}

// resolvedConcernBundle turns a row into the wire shape.
func resolvedConcernBundle(b ConcernBundle) ResolvedConcernBundle {
	kinds := b.ContractKinds
	if kinds == nil {
		kinds = []string{}
	}
	skills := b.Skills
	if skills == nil {
		skills = []string{}
	}
	return ResolvedConcernBundle{
		Name:          b.Name,
		QuestionKind:  b.QuestionKind,
		Description:   b.Description,
		ContractKinds: kinds,
		AlwaysOn:      b.AlwaysOn,
		Skills:        skills,
	}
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
//
// The entries are also kept: they are the catalog the resolved set
// filters against, and the resolved set is read at request time. The
// seed file itself is read once, at boot, by the caller — the store
// never opens it.
func (s *Store) SeedConcernBundles(ctx context.Context, entries []ConcernBundleSeedEntry) error {
	s.bundleMu.Lock()
	s.bundleCatalog = append([]ConcernBundleSeedEntry(nil), entries...)
	s.bundleMu.Unlock()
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
// actually has, each carrying only the skills the catalog gives
// it.
//
// A row outlives a catalog edit: a bundle the catalog dropped (or
// renamed) keeps its row, and a skill removed from a bundle keeps
// its membership row, because a seed never deletes a row an
// operator may have edited. A stale row must never reach a Job —
// the runner's catalog is the truth about what can run — so the
// resolved set is filtered to the catalog on both axes: the bundle
// names the catalog has, and, inside each bundle, the skills the
// catalog gives that bundle. The runner's bundleSkills() follows
// the same catalog, so the two sides cannot disagree about what a
// bundle carries. resolvedMenu() applies the same filter to the
// resolved skill names.
//
// A disabled bundle is dropped too: the flag is the operator's
// switch.
//
// catalog is the catalog the store was seeded with: the parsed
// generated seed (apps/receiver/skills/bundle_seed.json), read once
// at boot and handed to the store. The store never parses the seed
// itself, so a seed shape change fails at boot instead of inside a
// request, and the catalog the resolved set filters against is the
// one the catalog file carries.
func (s *Store) ResolveConcernBundles(ctx context.Context) ([]ResolvedConcernBundle, error) {
	all, err := s.ListConcernBundles(ctx)
	if err != nil {
		return nil, err
	}
	s.bundleMu.RLock()
	catalog := s.bundleCatalog
	s.bundleMu.RUnlock()
	catalogSkills := make(map[string]map[string]bool, len(catalog))
	for _, e := range catalog {
		if e.Name == "" {
			continue
		}
		skills := make(map[string]bool, len(e.Skills))
		for _, skill := range e.Skills {
			skills[skill] = true
		}
		catalogSkills[e.Name] = skills
	}
	out := []ResolvedConcernBundle{}
	for _, b := range all {
		if !b.Enabled {
			continue
		}
		wanted, ok := catalogSkills[b.Name]
		if !ok {
			continue
		}
		kept := []string{}
		for _, skill := range b.Skills {
			if wanted[skill] {
				kept = append(kept, skill)
			}
		}
		b.Skills = kept
		out = append(out, resolvedConcernBundle(b))
	}
	return out, nil
}
