package webhook

// BOOP-104: the retrospective rubric's mount is two HAND-WRITTEN edits, and
// neither is covered by the skill-index generator. That is why this file
// exists: the risk in this ticket is entirely in forgetting, not in code.
//
// The rubric must be readable inside a retro Job, and must NOT appear in the
// tenant-selectable skill catalog — the retro is platform-owned, not
// tenant-togglable, and its cost is bounded by the sampler rather than by a
// tenant's allowance.

import (
	"context"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
)

// The prefix entry the retro mode reads. Kept in sync with the hand-written
// Items prefix in jobbuilder.go and the configMapGenerator.files block in
// apps/k8s/base/kustomization.yaml.
const retroRubricKey = "skill-boop-agent-retro"
const retroRubricPath = "skills/boop/agents/retro.md"

func TestBOOP349_RubricIsMountedIntoTheReviewJobConfigMap(t *testing.T) {
	job, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	var found bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap == nil || v.ConfigMap.Name != boopRunnerConfigConfigMap {
			continue
		}
		for _, it := range v.ConfigMap.Items {
			if it.Key == retroRubricKey {
				found = true
				if it.Path != retroRubricPath {
					t.Errorf("rubric path = %q, want %q", it.Path, retroRubricPath)
				}
			}
		}
	}
	if !found {
		t.Fatalf("the rubric is not mounted into the runner-config ConfigMap; "+
			"add {Key: %q, Path: %q} to the HAND-WRITTEN Items prefix in jobbuilder.go "+
			"(not boopReviewSkillItems — that is generated and would be clobbered)",
			retroRubricKey, retroRubricPath)
	}
}

// The retro Job mounts the SAME ConfigMap, so the rubric is reachable there
// without a second volume. This is the path BOOP-101 reads.
func TestBOOP349_RubricIsMountedIntoTheRetroJob(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	var found bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap == nil {
			continue
		}
		for _, it := range v.ConfigMap.Items {
			if it.Key == retroRubricKey {
				found = true
				if it.Path != retroRubricPath {
					t.Errorf("rubric path = %q, want %q", it.Path, retroRubricPath)
				}
			}
		}
	}
	if !found {
		t.Fatal("the retro Job cannot read the rubric; BOOP-101 would fail at startup")
	}
}

// Correct by construction: the catalog walks boopReviewSkillItems filtering
// on the `skill-boop-review-` prefix, and the retro key does not match. This
// test pins that so a future prefix change cannot quietly publish the
// platform's retrospective rubric as a tenant-selectable skill.
func TestBOOP349_RubricIsNotInTheTenantSkillCatalog(t *testing.T) {
	for _, entry := range skillCatalog() {
		if strings.Contains(entry.ID, "retro") {
			t.Errorf("the retro rubric leaked into GET /api/skills as %q — "+
				"it is platform-owned, not tenant-togglable", entry.ID)
		}
	}
	// And the generated items really do carry the rubric key only because it
	// is hand-written: the generator must not have absorbed it.
	for _, item := range boopReviewSkillItems {
		if item.Key == retroRubricKey {
			t.Errorf("%q must NOT be in boopReviewSkillItems: that slice is "+
				"generated and the entry would be clobbered on the next "+
				"gen-skill-index.ts run", retroRubricKey)
		}
	}
}

// The review Job's mount list must not be perturbed by the hand-written
// agent entries beyond the additions themselves: the prefix is still
// exactly the five hand-written entries and the generated tail is
// unchanged.
func TestBOOP349_ReviewJobMountListIsThePrefixPlusGenerated(t *testing.T) {
	job, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	var items []corev1.KeyToPath
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap != nil && v.ConfigMap.Name == boopRunnerConfigConfigMap {
			items = v.ConfigMap.Items
		}
	}
	wantPrefix := []string{
		"skill-boop",
		"skill-boop-agent-ste-polisher",
		// BOOP-160: the auto-fix wave's fixer agent, mounted like the
		// other hand-written agent files.
		"skill-boop-agent-auto-fixer",
		"skill-boop-agent-retro",
		"skill-boop-resource-persona",
		// BOOP-305: the per-language rule layer, mounted like the
		// other hand-written files. See boop305_rules_mount_test.go.
		"skill-boop-rule-typescript",
		"skill-boop-rule-javascript",
		"skill-boop-rule-go",
		"skill-boop-rule-python",
		"skill-boop-rule-rust",
	}
	if len(items) < len(wantPrefix) {
		t.Fatalf("mount list is shorter than the hand-written prefix: %d items", len(items))
	}
	for i, want := range wantPrefix {
		if items[i].Key != want {
			t.Errorf("prefix[%d] = %q, want %q (full: %v)", i, items[i].Key, want, keysOf(items))
		}
	}
	// The generated tail follows, unchanged.
	if len(items) != len(wantPrefix)+len(boopReviewSkillItems) {
		t.Errorf("mount list has %d items; want %d prefix + %d generated",
			len(items), len(wantPrefix), len(boopReviewSkillItems))
	}
}

func keysOf(items []corev1.KeyToPath) []string {
	out := make([]string, 0, len(items))
	for _, it := range items {
		out = append(out, it.Key)
	}
	return out
}

var _ = context.Background
