package store

// BOOP-292d tests: the pr_type_experts default-pool table —
// seed idempotence, list/get ordering, the admin PATCH, the
// unknown-type sentinel, and the Job-env marshalling.

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func TestPRTypeExperts_SeedListGetPatch(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	seed := []PRTypeExpertSeedEntry{
		{PRType: "bug-fix", SkillNames: []string{"silent-fallbacks", "scenario-walk"}},
		{PRType: "feature", SkillNames: []string{"api-surface"}},
		{PRType: "unknown", SkillNames: []string{"mixed-responsibilities"}},
	}
	if err := s.SeedPRTypeExperts(ctx, seed); err != nil {
		t.Fatalf("seed: %v", err)
	}

	all, err := s.ListPRTypeExperts(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("list len = %d, want 3", len(all))
	}
	// Ordered by pr_type ascending: bug-fix, feature, unknown.
	if all[0].PRType != "bug-fix" || all[1].PRType != "feature" || all[2].PRType != "unknown" {
		t.Fatalf("list order = %v, want [bug-fix feature unknown]", []string{all[0].PRType, all[1].PRType, all[2].PRType})
	}

	got, err := s.GetPRTypeExpert(ctx, "bug-fix")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if len(got.SkillNames) != 2 || got.SkillNames[0] != "silent-fallbacks" {
		t.Fatalf("get skill_names = %v", got.SkillNames)
	}

	// PATCH replaces the pool.
	patched, err := s.PatchPRTypeExpert(ctx, "bug-fix", []string{"assertion-intent"})
	if err != nil {
		t.Fatalf("patch: %v", err)
	}
	if len(patched.SkillNames) != 1 || patched.SkillNames[0] != "assertion-intent" {
		t.Fatalf("patched skill_names = %v", patched.SkillNames)
	}

	// Re-seeding must NOT clobber the operator's edit.
	if err := s.SeedPRTypeExperts(ctx, seed); err != nil {
		t.Fatalf("re-seed: %v", err)
	}
	after, err := s.GetPRTypeExpert(ctx, "bug-fix")
	if err != nil {
		t.Fatalf("get after re-seed: %v", err)
	}
	if len(after.SkillNames) != 1 || after.SkillNames[0] != "assertion-intent" {
		t.Fatalf("re-seed clobbered the patch: %v", after.SkillNames)
	}

	// An unknown type fails closed, on both read and write.
	if _, err := s.GetPRTypeExpert(ctx, "nope"); !errors.Is(err, ErrUnknownPRType) {
		t.Fatalf("get unknown err = %v, want ErrUnknownPRType", err)
	}
	if _, err := s.PatchPRTypeExpert(ctx, "nope", []string{"x"}); !errors.Is(err, ErrUnknownPRType) {
		t.Fatalf("patch unknown err = %v, want ErrUnknownPRType", err)
	}
}

func TestPRTypeExperts_JSON(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// Empty table → "" (the Job builder omits the env var).
	raw, err := s.PRTypeExpertsJSON(ctx)
	if err != nil {
		t.Fatalf("json empty: %v", err)
	}
	if raw != "" {
		t.Fatalf("empty table json = %q, want empty", raw)
	}

	if err := s.SeedPRTypeExperts(ctx, []PRTypeExpertSeedEntry{
		{PRType: "bug-fix", SkillNames: []string{"silent-fallbacks", "scenario-walk"}},
		{PRType: "docs", SkillNames: []string{"naming-clarity"}},
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	raw, err = s.PRTypeExpertsJSON(ctx)
	if err != nil {
		t.Fatalf("json: %v", err)
	}
	var doc map[string][]string
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatalf("unmarshal %q: %v", raw, err)
	}
	if len(doc) != 2 || doc["bug-fix"][0] != "silent-fallbacks" || doc["docs"][0] != "naming-clarity" {
		t.Fatalf("doc = %v", doc)
	}
}
