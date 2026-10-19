package webhook

// BOOP-303: the coalesced mid-run push. The properties worth pinning:
// an active run turns a human synchronize into one pending head (no
// second Job); a terminal status dispatches exactly one follow-up; a
// redelivery of that status does not dispatch a second; and a push with
// no run in flight is an ordinary review.

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const coalesceOldSHA = "aaaaaaa111111111111111111111111111111111"
const coalesceNewSHA = "fe1a600d000000000000000000000000000000aa"

func activeReviewJob(owner, repo string, number int, sha string) *batchv1.Job {
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      store.BuildJobName(owner, repo, number, sha),
			Namespace: "dev-tools",
			Labels: map[string]string{
				"app":       "boop",
				"pr-number": "7",
				"sha":       sha,
			},
		},
		Status: batchv1.JobStatus{Active: 1},
	}
}

func coalesceHandler(t *testing.T, jobs ...*batchv1.Job) *Handler {
	t.Helper()
	h := newTestHandlerWithStoreAndKube(t)
	for _, j := range jobs {
		if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(context.Background(), j, metav1.CreateOptions{}); err != nil {
			t.Fatalf("seed active job: %v", err)
		}
	}
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: coalesceNewSHA, prBaseRef: "main",
	})
	h.ghClient = mgr
	return h
}

func TestBOOP303_MidRunPushCoalescesWithoutASecondJob(t *testing.T) {
	h := coalesceHandler(t, activeReviewJob("acme", "boop", 7, coalesceOldSHA))
	ctx := context.Background()
	body := synchronizeBody(t, "alice")
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303", 12345, "", []byte(body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	if !bytes.Contains(w.Body.Bytes(), []byte("coalesced")) {
		t.Errorf("ack body = %s, want a coalesced detail", w.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1 (the in-flight run; no second Job)", len(jobs.Items))
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pending review: %v", err)
	}
	if pending.HeadSHA != coalesceNewSHA {
		t.Errorf("pending head = %q, want %q", pending.HeadSHA, coalesceNewSHA)
	}
}

func TestBOOP303_PlainPushWithNoActiveRunStartsAReview(t *testing.T) {
	h := coalesceHandler(t)
	seedCoalesceTenant(t, h)
	ctx := context.Background()
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-open", 12345, "acme", []byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	if got := jobs.Items[0].Name; got != store.BuildJobName("acme", "boop", 7, coalesceNewSHA) {
		t.Errorf("job = %q, want the new head's Job", got)
	}
}

func seedCoalesceTenant(t *testing.T, h *Handler) {
	t.Helper()
	installID := int64(12345)
	if _, err := h.store.UpsertTenant(context.Background(), store.Tenant{
		ID:                 "acme",
		DisplayName:        "Acme",
		Plan:               store.PlanSolo,
		GitHubAppID:        &installID,
		DailyReviewLimit:   100,
		MonthlyReviewLimit: 100,
		StorageQuotaGB:     5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

func seedCoalesceRun(t *testing.T, h *Handler) store.Run {
	t.Helper()
	ctx := context.Background()
	seedCoalesceTenant(t, h)
	run := store.Run{
		ID:             store.BuildJobName("acme", "boop", 7, coalesceOldSHA),
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      coalesceOldSHA,
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusRunning,
	}
	if _, err := h.store.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        coalesceNewSHA,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	return run
}

func postTerminalStatus(t *testing.T, h *Handler, runID string) *httptest.ResponseRecorder {
	t.Helper()
	return postTerminalStatusBody(t, h, runID, `{"stage":"done"}`)
}

func postTerminalStatusBody(t *testing.T, h *Handler, runID, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/status", bytes.NewReader([]byte(body)))
	req.SetPathValue("id", runID)
	req.Header.Set("X-BOOP-Runner-Token", runnerTokenFor(t, h, runID))
	rec := httptest.NewRecorder()
	h.RecordStatus(rec, req)
	return rec
}

func TestBOOP303_TerminalStatusDispatchesOneFollowup(t *testing.T) {
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()

	rec := postTerminalStatus(t, h, run.ID)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body=%s", rec.Code, rec.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want exactly 1 follow-up", len(jobs.Items))
	}
	want := store.BuildJobName("acme", "boop", 7, coalesceNewSHA)
	if jobs.Items[0].Name != want {
		t.Errorf("follow-up job = %q, want %q", jobs.Items[0].Name, want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("pending row survived a dispatched follow-up")
	}
	followup, err := h.store.GetRun(ctx, want)
	if err != nil {
		t.Fatalf("follow-up run row: %v", err)
	}
	if followup.ParentRunID != "" {
		// The follow-up is a new review of the PR, not a re-run of the
		// same run; lineage is the previous head, carried in the Job
		// env, not parent_run_id.
		t.Logf("follow-up parent_run_id = %q", followup.ParentRunID)
	}
	if followup.ReviewNumber != run.ReviewNumber+1 {
		t.Errorf("review_number = %d, want %d", followup.ReviewNumber, run.ReviewNumber+1)
	}

	// A redelivery of the terminal status must not dispatch a second
	// Job: the pending row is gone and the job slot is succeeded/active.
	postTerminalStatus(t, h, run.ID)
	jobs, err = h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs after redelivery: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("jobs after redelivery = %d, want 1", len(jobs.Items))
	}
}

func TestBOOP303_RunnerLatestHeadSignalDispatchesAFollowup(t *testing.T) {
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	// Remove the webhook-path row: this test exercises only the
	// runner's end-of-run observation.
	if err := h.store.DeletePendingReview(ctx, "acme", "boop", 7, coalesceNewSHA); err != nil {
		t.Fatalf("clear seeded pending: %v", err)
	}
	rec := postTerminalStatusBody(t, h, run.ID,
		`{"stage":"done","latest_head_sha":"`+coalesceNewSHA+`"}`)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body=%s", rec.Code, rec.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1 from the runner signal", len(jobs.Items))
	}
	if jobs.Items[0].Name != store.BuildJobName("acme", "boop", 7, coalesceNewSHA) {
		t.Errorf("follow-up job = %q", jobs.Items[0].Name)
	}
}
