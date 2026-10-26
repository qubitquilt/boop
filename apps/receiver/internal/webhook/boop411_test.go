package webhook

import "testing"

// BOOP-160: the auto-fixer agent file must be mounted into the
// review Job's runner-config ConfigMap volume. The entry lives in
// the HAND-WRITTEN Items prefix in jobbuilder.go — the generator
// scans skills/boop/review/ only and would never recreate it — so
// this test is the drift guard the generator cannot provide.
func TestBOOP411_AutoFixerAgentIsMountedIntoTheReviewJobConfigMap(t *testing.T) {
	job, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	const wantKey = "skill-boop-agent-auto-fixer"
	const wantPath = "skills/boop/agents/auto-fixer.md"
	var found bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap == nil || v.ConfigMap.Name != boopRunnerConfigConfigMap {
			continue
		}
		for _, it := range v.ConfigMap.Items {
			if it.Key == wantKey {
				found = true
				if it.Path != wantPath {
					t.Errorf("auto-fixer path = %q, want %q", it.Path, wantPath)
				}
			}
		}
	}
	if !found {
		t.Fatalf("the auto-fixer agent is not mounted into the runner-config ConfigMap; "+
			"add {Key: %q, Path: %q} to the HAND-WRITTEN Items prefix in jobbuilder.go "+
			"(not boopReviewSkillItems — that is generated and would be clobbered)",
			wantKey, wantPath)
	}
}
