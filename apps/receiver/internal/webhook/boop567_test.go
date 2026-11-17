package webhook

import (
	"context"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"
)

// BOOP-567: the isolation reaches the Job the receiver creates.
//
// The buildJob-level tests set the template values themselves, so they
// still pass when the submit path stops forwarding the configured
// isolation. The two tests below read the Job the receiver actually
// created: one from the webhook submit path, one from the rerun path.

// TestBOOP567_TheSubmitPathCarriesTheConfiguredIsolation proves the
// submit path forwards the configured isolation onto the Job it
// creates. A reviewer reads the Job, not the template.
func TestBOOP567_TheSubmitPathCarriesTheConfiguredIsolation(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.Isolation = IsolationConfig{
		Enabled:      true,
		RuntimeClass: DefaultIsolationRuntimeClass,
		NodeSelector: map[string]string{"boop.qubitquilt.dev/gvisor": "true"},
	}

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-isolation",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           514,
		headSHA:          "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		reviewNumber:     1,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}

	jobName := store.BuildJobName(reviewIdentity("acme", "qubitquilt", "boop", 514, "f0674163ec69aefa32f4f0e85778bea42fd4df67", 0))
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	assertTheJobCarriesTheIsolation(t, job)
}

// TestBOOP567_TheRerunPathCarriesTheConfiguredIsolation proves the
// rerun path forwards the configured isolation too. The rerun builds
// its own Job spec, so a missing copy here runs the rerun under the
// cluster's default runtime while the flag is on.
func TestBOOP567_TheRerunPathCarriesTheConfiguredIsolation(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.Isolation = IsolationConfig{
		Enabled:      true,
		RuntimeClass: DefaultIsolationRuntimeClass,
		NodeSelector: map[string]string{"boop.qubitquilt.dev/gvisor": "true"},
	}
	prior := seedTestRun(t, h, store.StatusFailed)

	ctx := context.Background()
	newID, err := h.CreateRerunJob(ctx, prior, "test rerun", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job, err := h.kube.BatchV1().Jobs("dev-tools").Get(ctx, newID, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	assertTheJobCarriesTheIsolation(t, job)
}

// assertTheJobCarriesTheIsolation pins the two settings on a Job the
// receiver created.
func assertTheJobCarriesTheIsolation(t *testing.T, job *batchv1.Job) {
	t.Helper()
	spec := job.Spec.Template.Spec
	if spec.RuntimeClassName == nil {
		t.Fatal("the created Job has no runtime class while the isolation flag is on")
	}
	if *spec.RuntimeClassName != DefaultIsolationRuntimeClass {
		t.Errorf("runtimeClassName = %q, want %q", *spec.RuntimeClassName, DefaultIsolationRuntimeClass)
	}
	if spec.NodeSelector["boop.qubitquilt.dev/gvisor"] != "true" {
		t.Errorf("nodeSelector = %v, want the gvisor node label", spec.NodeSelector)
	}
}
