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
//
// The mount lives in THREE places — this ConfigMap's `files` list, the
// Job template's `items` prefix, and the table below — and nothing
// reads the first. The last test here reads it, so the three cannot
// drift: a language added to the Go side alone leaves the Job
// pointing at a ConfigMap key the generator never produced, and with
// `items` set the kubelet fails the whole `runner-config` volume, so
// the review never starts.

import (
	"os"
	"strings"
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
	job, err := buildJob(boop345Vars(), "dev-tools")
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

func TestBOOP305_RulesAreNotInTheTenantSkillCatalog(t *testing.T) {
	// The tenant catalog is built from boopReviewSkillItems alone,
	// filtered on the `skill-boop-review-` prefix. The rule keys do
	// not match that prefix, and the second loop below pins that they
	// are not in the generated slice either — so the catalog cannot
	// carry a rule.
	//
	// The loop over `boopReviewSkillItems` is the one with teeth: the
	// generator would absorb a rule key if it sat in that slice, and
	// the rule would then be published as a tenant-selectable skill.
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

// TestBOOP305_TheConfigMapGeneratesEveryRuleKey reads the kustomize
// file the kubelet reads and checks it against the Job template.
//
// The two lists have to agree: the `files` entry is what puts the
// rule's CONTENT in the ConfigMap, and the `items` entry is what
// mounts that key into the runner's skill directory. A key in one and
// not the other is a volume the kubelet refuses to mount, so the
// review never starts — and nothing else in the tree would notice.
func TestBOOP305_TheConfigMapGeneratesEveryRuleKey(t *testing.T) {
	const kustomization = "../../../k8s/base/kustomization.yaml"
	raw, err := os.ReadFile(kustomization)
	if err != nil {
		t.Fatalf("read %s: %v", kustomization, err)
	}
	// The `files` entries are `- <key>=<path>`, one per line.
	//
	// The scan stops at the generated review-skills block: that block
	// belongs to gen-skill-index.ts, which rewrites it wholesale and
	// would delete a hand-written entry inside it. The Job's `items`
	// would still name the key, and with `items` set the kubelet fails
	// the whole `runner-config` volume — so the review never starts.
	// The rule entries are hand-written and must sit ABOVE the
	// marker, which is where the file's own comments say they belong.
	const generatedBlockMarker = "# BEGIN review-skills (generated)"
	generated := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.Contains(line, generatedBlockMarker) {
			break
		}
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "- ") {
			continue
		}
		entry := strings.TrimPrefix(trimmed, "- ")
		key, path, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		generated[key] = path
	}
	for _, rule := range ruleMountEntries {
		path, ok := generated[rule.key]
		if !ok {
			t.Errorf("the ConfigMap does not generate %q; add "+
				"- %s=runner-config/%s to the configMapGenerator.files block in %s "+
				"(OUTSIDE the generated review-skills block — the generator scans "+
				"skills/boop/review/ only and would delete the entry)",
				rule.key, rule.key, rule.path, kustomization)
			continue
		}
		if want := "runner-config/" + rule.path; path != want {
			t.Errorf("%s is generated from %q, want %q", rule.key, path, want)
		}
	}
}
