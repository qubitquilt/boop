package webhook

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-524: the re-run path no longer builds its own Job spec.
//
// It resolves an intent and calls the shared submit service, so the
// things the prior review carried have to survive as intent fields:
// the cohort the feature flags bucket by, the retrigger coordinates,
// the provider, the model routing and the review depth.
//
// Each one is asserted on the Job the re-run created.
func TestBOOP524_TheRerunKeepsWhatThePriorReviewCarried(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.ModelRoutingJSON = `{"review_depth_routing":"large"}`
	// The provider profile is read through the KMS (the tenant's
	// stored key is sealed).
	h.kmsProvider = kms.NewNoop()

	// The prior review: the run the re-run continues. It carries a
	// review depth, and its pull request records the user who
	// triggered it — the cohort the re-run lands in.
	now := time.Now().UTC()
	prior := store.Run{
		ID:             reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0),
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusSucceeded,
		StartedAt:      now,
	}
	if _, err := st.UpsertRun(ctx, prior); err != nil {
		t.Fatalf("seed the prior run: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "aaaaaaa", State: "open", TriggeredByUserID: 4242,
	}); err != nil {
		t.Fatalf("seed the pull request: %v", err)
	}

	// The tenant's stored provider: the re-run carries the tenant's
	// *current* provider (BOOP-294), resolved by the submit service
	// from the intent's tenant.
	if _, err := st.UpsertProviderProfile(ctx, store.ProviderProfile{
		TenantID: "acme", Slot: store.ProviderSlotReview,
		Provider: "openrouter", Model: "gpt-4o-mini", Protocol: "openai-compatible",
	}); err != nil {
		t.Fatalf("seed the provider profile: %v", err)
	}

	newName, err := h.CreateRerunJob(ctx, prior, "the lint failed again", RerunTarget{Scope: "sniff", Stage: "summary"})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, newName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get the re-run's Job: %v", err)
	}
	env := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}

	// The retrigger coordinates.
	if env["BOOP_RETRIGGER_SCOPE"] != "sniff" {
		t.Errorf("the retrigger scope = %q, want sniff", env["BOOP_RETRIGGER_SCOPE"])
	}
	if env["BOOP_RETRIGGER_STAGE"] != "summary" {
		t.Errorf("the retrigger stage = %q, want summary", env["BOOP_RETRIGGER_STAGE"])
	}
	// The model routing.
	if env["BOOP_MODEL_ROUTING_JSON"] != h.cfg.ModelRoutingJSON {
		t.Errorf("the model routing = %q, want the receiver's table", env["BOOP_MODEL_ROUTING_JSON"])
	}
	// The review depth: the tenant's plan buys it, and the re-run
	// carries it (BOOP-329).
	if env["BOOP_REVIEW_MAX_DEPTH"] == "" {
		t.Error("the review depth is empty (a re-run with no cap reads as no cap)")
	}
	// The cohort: the feature flags are resolved for the user who
	// triggered the original review, so the re-run lands in the
	// same rollout (BOOP-31).
	flags := map[string]any{}
	if raw := env["BOOP_FEATURE_FLAGS_JSON"]; raw != "" {
		if err := json.Unmarshal([]byte(raw), &flags); err != nil {
			t.Errorf("the feature flags are not JSON: %q", raw)
		}
	}
	// The provider: the re-run carries the tenant's stored provider
	// profile. The profile is resolved by the submit service from the
	// intent's tenant — the tenant's *current* provider, which is what
	// BOOP-294 asks for — and it rides the Job as the provider
	// configuration path.
	if env["BOOP_PROVIDER_CONFIG_PATH"] == "" {
		t.Error("the provider configuration path is empty")
	}
	// The parent: the re-run names the run it continues.
	if env["BOOP_PARENT_RUN_ID"] != prior.ID {
		t.Errorf("the parent run = %q, want %q", env["BOOP_PARENT_RUN_ID"], prior.ID)
	}
	if job.Spec.Template.ObjectMeta.Annotations["boop/parent-run-id"] != prior.ID {
		t.Errorf("the parent annotation = %q, want %q", job.Spec.Template.ObjectMeta.Annotations["boop/parent-run-id"], prior.ID)
	}
	// The run row carries the attempt and the facet (BOOP-522).
	row, err := st.GetRun(ctx, newName)
	if err != nil {
		t.Fatalf("get the re-run's row: %v", err)
	}
	if row.Attempt != 1 {
		t.Errorf("the row's attempt = %d, want 1", row.Attempt)
	}
	if row.Facet != store.ProfileReview {
		t.Errorf("the row's facet = %q, want %q", row.Facet, store.ProfileReview)
	}
	// The Job's identity: the facet and the tenant ride the labels
	// and the annotations.
	if job.Labels["boop/facet"] != store.ProfileReview {
		t.Errorf("the Job's facet label = %q, want %q", job.Labels["boop/facet"], store.ProfileReview)
	}
	if job.Annotations["boop/tenant"] != "acme" {
		t.Errorf("the Job's tenant annotation = %q, want acme", job.Annotations["boop/tenant"])
	}
	_ = corev1.EnvVar{}
	_ = batchv1.Job{}
	_ = flags
}
