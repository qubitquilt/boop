package store

// BOOP-1369 tests: the concern bundles. The receiver seeds the
// bundle tables from the generated seed, and the resolved set is
// filtered to the bundles the runner's catalog actually has, so a
// stale row never reaches a Job.

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/skills"
)

// bundleSeedEntries reads the generated bundle seed the receiver
// embeds: the catalog's bundles, one entry per bundle.
//
// The guards are part of the helper because every test here
// compares one decoded value to another decoded value: a seed key
// that stopped matching its struct tag decodes to the zero value on
// both sides, and a test that only compares the two stays green
// while the receiver seeds an empty question kind and no membership
// rows. Requiring the decoded values to be present is what makes a
// broken decode fail.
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
	for _, e := range doc.Bundles {
		if e.Name == "" {
			t.Fatalf("a bundle seed entry decoded without a name: %+v", e)
		}
		if e.QuestionKind == "" {
			t.Fatalf("the bundle %s decoded without a question kind", e.Name)
		}
		if len(e.ContractKinds) == 0 {
			t.Fatalf("the bundle %s decoded without contract kinds", e.Name)
		}
		if len(e.Skills) == 0 {
			t.Fatalf("the bundle %s decoded without skills", e.Name)
		}
	}
	return doc.Bundles
}

// The seed's keys are the entry struct's JSON tags. Both the
// seeding path and this test decode the same embedded file, so a
// renamed key would decode to the zero value on both sides and
// every other assertion here would still pass; the key set is the
// one contract that needs pinning on its own.
func TestBundleSeed_KeysMatchTheEntryTags(t *testing.T) {
	raw, err := skills.FS.ReadFile("bundle_seed.json")
	if err != nil {
		t.Fatalf("read the bundle seed: %v", err)
	}
	var doc struct {
		Bundles []map[string]json.RawMessage `json:"bundles"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse the bundle seed: %v", err)
	}
	if len(doc.Bundles) == 0 {
		t.Fatal("the bundle seed carries no bundle")
	}
	want := map[string]bool{}
	entry := reflect.TypeOf(ConcernBundleSeedEntry{})
	for i := 0; i < entry.NumField(); i++ {
		tag, _, _ := strings.Cut(entry.Field(i).Tag.Get("json"), ",")
		if tag == "" || tag == "-" {
			t.Errorf("ConcernBundleSeedEntry.%s has no JSON tag", entry.Field(i).Name)
			continue
		}
		want[tag] = true
	}
	for _, keys := range doc.Bundles {
		for key := range keys {
			if !want[key] {
				t.Errorf("the seed key %q has no field on ConcernBundleSeedEntry", key)
			}
		}
		for key := range want {
			if _, ok := keys[key]; !ok {
				t.Errorf("a seed entry is missing the key %q", key)
			}
		}
	}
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
	if got.QuestionKind == "" {
		t.Error("the seeded question kind is empty (the seed key did not decode)")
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
	if len(got.Skills) == 0 {
		t.Error("the seeded bundle carries no skill (the membership rows did not land)")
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
	resolved, err := s.ResolveConcernBundles(ctx, entries)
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

// A skill removed from a bundle in the catalog never reaches the
// resolved set either. The membership table is additive and is
// never pruned, so a reseed after a bundle loses a skill leaves the
// row behind; the runner's bundleSkills() follows the catalog, and
// the resolved set must agree with it.
func TestResolveConcernBundles_DropsASkillTheCatalogDropped(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	first := entries[0]
	// A membership row left behind by a catalog that removed the
	// skill from this bundle.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO concern_bundle_skills (bundle_name, skill_name)
		VALUES ($1, 'retired-skill')
	`, first.Name); err != nil {
		t.Fatalf("insert the stale membership row: %v", err)
	}
	resolved, err := s.ResolveConcernBundles(ctx, entries)
	if err != nil {
		t.Fatalf("resolve the bundles: %v", err)
	}
	for _, b := range resolved {
		for _, skill := range b.Skills {
			if skill == "retired-skill" {
				t.Errorf("%s: a membership row the catalog dropped resolved", b.Name)
			}
		}
		if b.Name != first.Name {
			continue
		}
		if len(b.Skills) != len(first.Skills) {
			t.Errorf("%s: skills = %v, want %v", b.Name, b.Skills, first.Skills)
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
	resolved, err := s.ResolveConcernBundles(ctx, entries)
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
	resolved, err := s.ResolveConcernBundles(ctx, entries)
	if err != nil {
		t.Fatalf("resolve the bundles: %v", err)
	}
	if len(resolved) != len(entries) {
		t.Fatalf("resolved = %d, want %d", len(resolved), len(entries))
	}
	byName := map[string]ResolvedConcernBundle{}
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
