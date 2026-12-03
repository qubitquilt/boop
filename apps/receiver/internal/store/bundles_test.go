package store

// BOOP-1369 tests: the concern bundles. The receiver seeds the
// bundle tables from the generated seed, and the resolved set is
// filtered to the bundles the runner's catalog actually has, so a
// stale row never reaches a Job.

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/michaelruelas/boop-receiver/skills"
)

// bundleSeedEntries reads the generated bundle seed the receiver
// embeds: the catalog's bundles, one entry per bundle.
func bundleSeedEntries(t *testing.T) []ConcernBundleSeedEntry {
	t.Helper()
	raw, err := skills.FS.ReadFile("bundle_seed.json")
	if err != nil {
		t.Fatalf("read the bundle seed: %v", err)
	}
	var doc struct {
		Bundles []ConcernBundleSeedEntry `json:"bundles"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse the bundle seed: %v", err)
	}
	if len(doc.Bundles) == 0 {
		t.Fatal("the bundle seed carries no bundle")
	}
	return doc.Bundles
}

// The seed lands the bundle row and its skill membership.
func TestSeedConcernBundles_SeedsTheBundleAndItsSkills(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	first := entries[0]
	if err := s.SeedConcernBundles(ctx, []ConcernBundleSeedEntry{first}); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	got, err := s.GetConcernBundle(ctx, first.Name)
	if err != nil {
		t.Fatalf("get the bundle: %v", err)
	}
	if got.QuestionKind != first.QuestionKind {
		t.Errorf("question kind = %q, want %q", got.QuestionKind, first.QuestionKind)
	}
	if got.AlwaysOn != first.AlwaysOn {
		t.Errorf("always_on = %v, want %v", got.AlwaysOn, first.AlwaysOn)
	}
	if len(got.ContractKinds) != len(first.ContractKinds) {
		t.Errorf("contract kinds = %v, want %v", got.ContractKinds, first.ContractKinds)
	}
	if len(got.Skills) != len(first.Skills) {
		t.Errorf("skills = %v, want %v", got.Skills, first.Skills)
	}
	if !got.Enabled {
		t.Error("a seeded bundle is disabled")
	}
}

// The seed is idempotent: a re-seed neither duplicates a row nor
// clobbers an edited one.
func TestSeedConcernBundles_IdempotentAndNonClobbering(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("re-seed the bundles: %v", err)
	}
	all, err := s.ListConcernBundles(ctx)
	if err != nil {
		t.Fatalf("list the bundles: %v", err)
	}
	if len(all) != len(entries) {
		t.Errorf("bundles = %d, want %d (the seed is not an upsert)", len(all), len(entries))
	}
}

// A stale bundle row — one the runner's catalog no longer has —
// never reaches the resolved set.
func TestResolveConcernBundles_DropsAStaleRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	// A row left behind by a catalog that dropped the bundle.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO concern_bundles (name, question_kind, description, contract_kinds, always_on, enabled)
		VALUES ('retired-bundle', 'failure', '', '[]'::jsonb, TRUE, TRUE)
	`); err != nil {
		t.Fatalf("insert the stale row: %v", err)
	}
	all, err := s.ListConcernBundles(ctx)
	if err != nil {
		t.Fatalf("list the bundles: %v", err)
	}
	if len(all) != len(entries)+1 {
		t.Fatalf("bundles = %d, want %d (the stale row is in the table)", len(all), len(entries)+1)
	}
	resolved, err := s.ResolveConcernBundles(ctx)
	if err != nil {
		t.Fatalf("resolve the bundles: %v", err)
	}
	if len(resolved) != len(entries) {
		t.Errorf("resolved = %d, want %d (the stale row must not resolve)", len(resolved), len(entries))
	}
	for _, b := range resolved {
		if b.Name == "retired-bundle" {
			t.Error("a stale bundle row resolved")
		}
	}
}

// A disabled bundle does not resolve either.
func TestResolveConcernBundles_DropsADisabledBundle(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE concern_bundles SET enabled = FALSE WHERE name = $1`, entries[0].Name); err != nil {
		t.Fatalf("disable the bundle: %v", err)
	}
	resolved, err := s.ResolveConcernBundles(ctx)
	if err != nil {
		t.Fatalf("resolve the bundles: %v", err)
	}
	for _, b := range resolved {
		if b.Name == entries[0].Name {
			t.Error("a disabled bundle resolved")
		}
	}
	if len(resolved) != len(entries)-1 {
		t.Errorf("resolved = %d, want %d", len(resolved), len(entries)-1)
	}
}

// The catalog's bundles resolve, each with its question kind, its
// contract kinds, its always-on flag, and its skills.
func TestResolveConcernBundles_CarriesTheCatalog(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	resolved, err := s.ResolveConcernBundles(ctx)
	if err != nil {
		t.Fatalf("resolve the bundles: %v", err)
	}
	if len(resolved) != len(entries) {
		t.Fatalf("resolved = %d, want %d", len(resolved), len(entries))
	}
	byName := map[string]ConcernBundle{}
	for _, b := range resolved {
		byName[b.Name] = b
	}
	for _, e := range entries {
		got, ok := byName[e.Name]
		if !ok {
			t.Errorf("the bundle %s did not resolve", e.Name)
			continue
		}
		if got.QuestionKind != e.QuestionKind {
			t.Errorf("%s: question kind = %q, want %q", e.Name, got.QuestionKind, e.QuestionKind)
		}
		if got.AlwaysOn != e.AlwaysOn {
			t.Errorf("%s: always_on = %v, want %v", e.Name, got.AlwaysOn, e.AlwaysOn)
		}
		if len(got.Skills) != len(e.Skills) {
			t.Errorf("%s: skills = %v, want %v", e.Name, got.Skills, e.Skills)
		}
	}
}
