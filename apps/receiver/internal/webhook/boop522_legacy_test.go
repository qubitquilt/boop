package webhook

// BOOP-522: the upgrade window.
//
// The run id changed format in BOOP-522. A Job and a run row created
// before the deployment still carry the old id, and a delivery that
// arrives after the deployment has to find them: a redelivery that
// misses a pre-upgrade run reviews the same pull request twice.
//
// The pre-upgrade id is only ever looked up. It never names a new
// run.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// legacyJobName is the id a pre-upgrade receiver gave a review run.
func legacyJobName(owner, repo string, number int, sha string) string {
	return store.LegacyJobName(owner, repo, number, sha)
}

// A redelivery finds the Job a pre-upgrade receiver left running, and
// it does not start a second review.
func TestBOOP522_ARedeliveryFindsThePreUpgradeJob(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedLegacyTenant(t, st, "acme")

	legacy := legacyJobName("acme", "boop", 7, "aaaaaaa")
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      legacy,
			Namespace: "dev-tools",
			Labels:    map[string]string{"app": "boop", "pr-number": "7", "sha": "aaaaaaa"},
			Annotations: map[string]string{
				"boop/owner": "acme",
				"boop/repo":  "boop",
			},
		},
		Status: batchv1.JobStatus{Active: 1},
	}
	kube := kubefake.NewSimpleClientset(job)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-boop-522-legacy-job", 12345, "acme", []byte(body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if status, detail := decodeAck(t, w); status != "duplicate" || detail != legacy {
		t.Errorf("ack = %s/%s, want duplicate/%s", status, detail, legacy)
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1 (the pre-upgrade Job; the redelivery starts no second one)", len(jobs.Items))
	}
}

// A redelivery finds the run row a pre-upgrade receiver wrote, in
// every status. A run of this head SHA exists under the old id, so
// the delivery is a duplicate: a new Job under the canonical id would
// be a second review of the same pull request.
func TestBOOP522_ARedeliveryFindsThePreUpgradeRun(t *testing.T) {
	for _, status := range []store.RunStatus{
		store.StatusSucceeded,
		store.StatusFailed,
		store.StatusCanceled,
		store.StatusRunning,
		store.StatusPending,
	} {
		t.Run(string(status), func(t *testing.T) {
			ctx := context.Background()
			st := openTestStore(t)
			seedLegacyTenant(t, st, "acme")

			legacy := legacyJobName("acme", "boop", 7, "aaaaaaa")
			now := time.Now().UTC()
			if _, err := st.UpsertRun(ctx, store.Run{
				ID: legacy, Owner: "acme", Repo: "boop", PRNumber: 7,
				CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1,
				Status: status, StartedAt: now, TenantID: "acme",
			}); err != nil {
				t.Fatalf("seed the pre-upgrade run: %v", err)
			}

			// No Job: the pre-upgrade run's Job was reaped.
			kube := kubefake.NewSimpleClientset()
			_, mgr := newRecordingHandlerForTest(t, recordingOpts{
				prOwner: "acme", prRepo: "boop", prNumber: 7,
				prHeadSHA: "aaaaaaa", prBaseRef: "main",
			})
			h := newHandlerWithKubeAndGH(t, kube, mgr)
			h.store = st

			body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
			w := httptest.NewRecorder()
			h.handlePullRequest(ctx, w, "delivery-boop-522-legacy-run", 12345, "acme", []byte(body))
			if w.Code != http.StatusAccepted {
				t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
			}
			if ack, detail := decodeAck(t, w); ack != "duplicate" || detail != legacy {
				t.Errorf("ack = %s/%s, want duplicate/%s", ack, detail, legacy)
			}
			jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
			if err != nil {
				t.Fatalf("list jobs: %v", err)
			}
			if len(jobs.Items) != 0 {
				t.Fatalf("jobs = %d, want 0 (the pre-upgrade run is a duplicate)", len(jobs.Items))
			}
		})
	}
}

// seedLegacyTenant writes the tenant the pre-upgrade run belonged to.
func seedLegacyTenant(t *testing.T, st *store.Store, id string) {
	t.Helper()
	upsertSeedTenantForHooks(t, st, id)
	appID := int64(12345)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: id, DisplayName: id, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &appID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant app id: %v", err)
	}
}

// decodeAck reads the webhook's ack.
func decodeAck(t *testing.T, w *httptest.ResponseRecorder) (status, detail string) {
	t.Helper()
	var ack struct {
		Status   string `json:"status"`
		Detail   string `json:"detail"`
		Delivery string `json:"delivery"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	return ack.Status, ack.Detail
}
