package webhook

// BOOP-510: naming comes after the policy gates. A paused tenant with
// a prior run row must still be refused with the gate's
// classification and create no Job: the rerun guard must not run, and
// must not rename, before the tenant, pause, and budget gates. The
// store-outage contract (TestSubmitJobCore_StoreOutageFailsClosedAtPauseGate)
// depends on the same ordering.

import (
	"context"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"
)

func TestBOOP510_GatesRunBeforeTheRerunGuard(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-7-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusSucceeded, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed prior run: %v", err)
	}
	if err := st.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop-510-paused",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   42,
		reviewNumber:     2,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeRateLimited || res.ResetReason != "tenant_paused" {
		t.Fatalf("outcome = %v reason = %q, want the pause gate's refusal", res.Outcome, res.ResetReason)
	}
	if res.ParentRunID != "" {
		t.Errorf("parent_run_id = %q, want empty (the guard must not run past a refusal)", res.ParentRunID)
	}
	// The sharpest ordering observable: a guard placed before the
	// gates would rename the Job before the pause gate refuses, so
	// res.JobName would carry the -r1 name even on this refusal. The
	// canonical name proves the lookup was skipped, not just that no
	// Job landed.
	canonical := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 0)
	if res.JobName != canonical {
		t.Errorf("job name = %q, want the canonical %q (a rename means the guard ran before the gate)", res.JobName, canonical)
	}
	if jobs, _ := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{}); len(jobs.Items) != 0 {
		t.Fatalf("paused submit created %d Jobs, want none", len(jobs.Items))
	}
}
