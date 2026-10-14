package prtypeexperts

// BOOP-292d drift guard: the seed fixture is generated from the
// runner's static pools, but the skill names it references must
// exist in the receiver's own seeded catalog. A rename that
// regenerates one side but not the other would otherwise thread a
// pool the runner silently drops at dispatch time.

import (
	"encoding/json"
	"testing"

	"github.com/michaelruelas/boop-receiver/skills"
)

func TestSeedSkillNamesExistInCatalog(t *testing.T) {
	raw, err := FS.ReadFile("pr_type_experts_seed.json")
	if err != nil {
		t.Fatalf("read pr_type_experts seed: %v", err)
	}
	var doc struct {
		PRTypeExperts []struct {
			PRType     string   `json:"pr_type"`
			SkillNames []string `json:"skill_names"`
		} `json:"pr_type_experts"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse pr_type_experts seed: %v", err)
	}

	// The classifier's full vocabulary: every PR type has a pool.
	wantTypes := []string{"feature", "bug-fix", "refactor", "docs", "test-only", "infra", "unknown"}
	seen := map[string]bool{}
	for _, e := range doc.PRTypeExperts {
		seen[e.PRType] = true
		if len(e.SkillNames) == 0 {
			t.Errorf("pr_type %q has an empty pool", e.PRType)
		}
	}
	for _, want := range wantTypes {
		if !seen[want] {
			t.Errorf("seed missing pr_type %q", want)
		}
	}

	skillRaw, err := skills.FS.ReadFile("skill_seed.json")
	if err != nil {
		t.Fatalf("read skill seed: %v", err)
	}
	var skillDoc struct {
		Skills []struct {
			Name string `json:"name"`
		} `json:"skills"`
	}
	if err := json.Unmarshal(skillRaw, &skillDoc); err != nil {
		t.Fatalf("parse skill seed: %v", err)
	}
	known := make(map[string]bool, len(skillDoc.Skills))
	for _, s := range skillDoc.Skills {
		known[s.Name] = true
	}

	for _, e := range doc.PRTypeExperts {
		for _, name := range e.SkillNames {
			if !known[name] {
				t.Errorf("pr_type %q references unknown skill %q", e.PRType, name)
			}
		}
	}
}
