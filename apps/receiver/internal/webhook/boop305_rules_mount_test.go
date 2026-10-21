package webhook

// BOOP-305: the per-language rule layer's mount is two HAND-WRITTEN
// edits, and neither is covered by the skill-index generator. That is
// why this file exists: the risk in this ticket is entirely in
// forgetting, not in code.
//
// The rules must be readable inside the review Job, and must NOT
// appear in the tenant-selectable skill catalog. A rule is not a
// skill: a skill is a lens the model dispatches, a rule is a
// checklist merged into a lens's prompt. Publishing a rule as a
// tenant-selectable skill would let an admin dispatch a bare
// checklist as if it were a lens.

import (
	"testing"
)

// The rule entries the runner reads. Kept in sync with the
// hand-written Items prefix in jobbuilder.go and the
// configMapGenerator.files block in apps/k8s/base/kustomization.yaml.
//
// The language is spelled out rather than derived from the key: the
// catalog check below compares a skill id against a language, and
// "go" is a substring of half the catalog.
var ruleMountEntries = []struct {
	key      string
	language string
	path     string
}{
	{"skill-boop-rule-typescript", "typescript", "skills/boop/rules/typescript.md"},
	{"skill-boop-rule-javascript", "javascript", "skills/boop/rules/javascript.md"},
	{"skill-boop-rule-go", "go", "skills/boop/rules/go.md"},
	{"skill-boop-rule-python", "python", "skills/boop/rules/python.md"},
	{"skill-boop-rule-rust", "rust", "skills/boop/rules/rust.md"},
}

func TestBOOP305_RulesAreMountedIntoTheReviewJobConfigMap(t *testing.T) {
	job, err := buildJob(boop345Vars())
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	mounted := map[string]string{}
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap == nil || v.ConfigMap.Name != boopRunnerConfigConfigMap {
			continue
		}
		for _, it := range v.ConfigMap.Items {
			mounted[it.Key] = it.Path
		}
	}
	for _, want := range ruleMountEntries {
		got, ok := mounted[want.key]
		if !ok {
			t.Errorf("the %s rules are not mounted into the runner-config ConfigMap; "+
				"add {Key: %q, Path: %q} to the HAND-WRITTEN Items prefix in jobbuilder.go "+
				"(not boopReviewSkillItems — that is generated and would be clobbered)",
				want.key, want.key, want.path)
			continue
		}
		if got != want.path {
			t.Errorf("%s path = %q, want %q", want.key, got, want.path)
		}
	}
}

// Correct by construction: the tenant catalog walks
// boopReviewSkillItems filtering on the `skill-boop-review-` prefix,
// and the rule keys do not match. This test pins that so a future
// prefix change cannot quietly publish a rule as a tenant-selectable
// skill.
func TestBOOP305_RulesAreNotInTheTenantSkillCatalog(t *testing.T) {
	for _, entry := range skillCatalog() {
		for _, rule := range ruleMountEntries {
			if entry.ID == rule.language {
				t.Errorf("the %s rules leaked into GET /api/skills as %q — "+
					"a rule is a checklist merged into a lens, not a dispatchable skill",
					rule.key, entry.ID)
			}
		}
	}
	// And the generated items really do carry the rule keys only
	// because they are hand-written: the generator must not have
	// absorbed them.
	for _, item := range boopReviewSkillItems {
		for _, rule := range ruleMountEntries {
			if item.Key == rule.key {
				t.Errorf("%q must NOT be in boopReviewSkillItems: that slice is "+
					"generated and the entry would be clobbered on the next "+
					"gen-skill-index.ts run", rule.key)
			}
		}
	}
}
