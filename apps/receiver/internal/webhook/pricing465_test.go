package webhook

// #465: auto-fix eligibility is a tier property. The
// per-tenant auto_fix flag still governs within an eligible
// tier; a Free tenant's flag is stripped and the run goes
// out as a plain review (read token, no fixer).

import (
	"context"
	"strings"
	"testing"

	fake "k8s.io/client-go/kubernetes/fake"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestProfileForFlags_TierGate(t *testing.T) {
	on := map[string]bool{flagAutoFix: true}
	if got := profileForFlags(on, true); got != store.ProfileReviewAutofix {
		t.Errorf("flag on + eligible = %q, want review-autofix", got)
	}
	if got := profileForFlags(on, false); got != store.ProfileReview {
		t.Errorf("flag on + ineligible = %q, want review", got)
	}
	if got := profileForFlags(map[string]bool{}, true); got != store.ProfileReview {
		t.Errorf("flag off + eligible = %q, want review", got)
	}
}

func TestFreeTierAutoFixFlagStrippedAtSubmit(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "narrowed-test-token"}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)

	installID := int64(999)
	if _, err := s.UpsertTenant(ctx, store.Tenant{
		ID: "ossorg", DisplayName: "ossorg", Plan: store.PlanFree,
		GitHubAppID: &installID, OpenRouterAPIKeyEnc: []byte("enc-key"),
	}); err != nil {
		t.Fatalf("seed free tenant: %v", err)
	}
	if _, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{
		TenantID: "ossorg", FlagKey: "auto_fix", Enabled: true, RolloutPct: 100,
	}); err != nil {
		t.Fatalf("seed auto_fix flag: %v", err)
	}

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-pricing465", owner: "ossorg", repo: "public",
		number: 3, headSHA: "abcdef0123456789abcdef0123456789abcdef01",
		baseRef: "main", reason: "pull_request.opened",
		installationID: 999, triggeredBy: "alice", triggeredByUserID: 4242,
		verifiedTenantID: "ossorg",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v (detail %q), want accepted", res.Outcome, res.Detail)
	}
	if mint.permissions["contents"] == "write" {
		t.Errorf("contents = write, want the plain review permission set")
	}

	jobName := store.BuildJobName(facetIdentity("ossorg", "ossorg", "public", 3,
		"abcdef0123456789abcdef0123456789abcdef01", 0, store.ProfileReview))
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get the plain review job: %v", err)
	}
	env := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["BOOP_PROFILE"] != store.ProfileReview {
		t.Errorf("BOOP_PROFILE = %q, want review", env["BOOP_PROFILE"])
	}
	if strings.Contains(env["BOOP_FEATURE_FLAGS_JSON"], `"auto_fix":true`) {
		t.Errorf("BOOP_FEATURE_FLAGS_JSON = %q, want auto_fix stripped for the Free tier", env["BOOP_FEATURE_FLAGS_JSON"])
	}
}
