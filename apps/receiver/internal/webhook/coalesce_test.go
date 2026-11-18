package webhook

// BOOP-303: the coalesced mid-run push. The properties worth pinning:
// an active run turns a human synchronize into one pending head (no
// second Job); a terminal status dispatches exactly one follow-up; a
// redelivery of that status does not dispatch a second; and a push with
// no run in flight is an ordinary review.

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// failingPendingReviewReader faults GetPendingReview so the tests can
// drive the refuse-to-write-through guards, whose whole contract is
// what the handler does when the presence read fails. err is the
// error the read returns — a generic failure and
// ErrUnknownPendingReview take different arms in the handlers, so the
// tests choose. Deletes and writes still run against the real store:
// the seam is read-only, and the guards' job is refusing to act on an
// unknown read, not skipping the write.
type failingPendingReviewReader struct {
	inner *store.Store
	err   error
}

func (f *failingPendingReviewReader) GetPendingReview(ctx context.Context, owner, repo string, prNumber int) (store.PendingReview, error) {
	if f.err != nil {
		return store.PendingReview{}, f.err
	}
	return f.inner.GetPendingReview(ctx, owner, repo, prNumber)
}

const coalesceOldSHA = "aaaaaaa111111111111111111111111111111111"
const coalesceNewSHA = "fe1a600d000000000000000000000000000000aa"

func activeReviewJob(tenantID, owner, repo string, number int, sha string) *batchv1.Job {
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      reviewJobName(tenantID, owner, repo, number, sha, 0),
			Namespace: "dev-tools",
			Labels: map[string]string{
				"app":       "boop",
				"pr-number": strconv.Itoa(number),
				"sha":       sha,
			},
			// The jobbuilder always stamps these; reviewPRKey reads
			// them. The label selector + name prefix below never did.
			Annotations: map[string]string{
				"boop/owner": owner,
				"boop/repo":  repo,
			},
		},
		Status: batchv1.JobStatus{Active: 1},
	}
}

func coalesceHandler(t *testing.T, jobs ...*batchv1.Job) *Handler {
	t.Helper()
	return coalesceHandlerWithHead(t, coalesceNewSHA, jobs...)
}

func coalesceHandlerWithHead(t *testing.T, currentHead string, jobs ...*batchv1.Job) *Handler {
	t.Helper()
	h, _ := coalesceHandlerWithRecorder(t, currentHead, false, jobs...)
	return h
}

func coalesceHandlerWithRecorder(t *testing.T, currentHead string, pullsErr bool, jobs ...*batchv1.Job) (*Handler, *recordingRoundTripper) {
	t.Helper()
	h := newTestHandlerWithStoreAndKube(t)
	for _, j := range jobs {
		if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(context.Background(), j, metav1.CreateOptions{}); err != nil {
			t.Fatalf("seed job: %v", err)
		}
	}
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: currentHead, prBaseRef: "main", pullsErr: pullsErr,
	})
	h.ghClient = mgr
	return h, rt
}

func succeededReviewJob(owner, repo string, number int, sha string) *batchv1.Job {
	j := activeReviewJob("acme", owner, repo, number, sha)
	j.Status = batchv1.JobStatus{Succeeded: 1}
	return j
}

func TestBOOP303_MidRunPushCoalescesWithoutASecondJob(t *testing.T) {
	h := coalesceHandler(t, activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA))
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
	if got := jobs.Items[0].Name; got != reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0) {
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
		ID:             reviewJobName("acme", "acme", "boop", 7, coalesceOldSHA, 0),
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
	want := reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0)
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
	if jobs.Items[0].Name != reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0) {
		t.Errorf("follow-up job = %q", jobs.Items[0].Name)
	}
}

func assertNoPullRead(t *testing.T, rt *recordingRoundTripper) {
	t.Helper()
	for _, c := range rt.snapshot() {
		if strings.HasSuffix(c.Path, "/pulls/7") {
			t.Errorf("gated push read the PR head: %s %s", c.Method, c.Path)
		}
	}
}

func synchronizeBodyWithSkipLabel(t *testing.T, sender string) string {
	t.Helper()
	body := synchronizeBody(t, sender)
	return strings.Replace(body, `"base": {"ref": "main"}`, `"base": {"ref": "main"}, "labels": [{"name": "skip-review"}]`, 1)
}

func TestBOOP303_SynchronizeHonorsSkipLabelAndPause(t *testing.T) {
	t.Run("skip-review label", func(t *testing.T) {
		h, rt := coalesceHandlerWithRecorder(t, coalesceNewSHA, false)
		seedCoalesceTenant(t, h)
		w := httptest.NewRecorder()
		h.handlePullRequest(context.Background(), w, "delivery-303-skip", 12345, "acme",
			[]byte(synchronizeBodyWithSkipLabel(t, "alice")))
		if !strings.Contains(w.Body.String(), `"status":"ignored"`) {
			t.Fatalf("ack = %s, want ignored", w.Body.String())
		}
		assertNoPullRead(t, rt)
		if n := jobsCreated(t, h); n != 0 {
			t.Fatalf("skip-labeled push started %d Jobs", n)
		}
	})
	t.Run("paused tenant", func(t *testing.T) {
		h, rt := coalesceHandlerWithRecorder(t, coalesceNewSHA, false)
		seedCoalesceTenant(t, h)
		if err := h.store.PauseTenant(context.Background(), "acme", true); err != nil {
			t.Fatalf("pause tenant: %v", err)
		}
		w := httptest.NewRecorder()
		h.handlePullRequest(context.Background(), w, "delivery-303-pause", 12345, "acme",
			[]byte(synchronizeBody(t, "alice")))
		if !strings.Contains(w.Body.String(), "paused") {
			t.Fatalf("ack = %s, want the paused drop", w.Body.String())
		}
		// The handler gate runs before handleSynchronize; the inner
		// submit gate would also drop a paused tenant, so the absence
		// of the head read is what proves the outer gate fired.
		assertNoPullRead(t, rt)
		if n := jobsCreated(t, h); n != 0 {
			t.Fatalf("paused-tenant push started %d Jobs", n)
		}
	})
}

func TestBOOP303_LateDeliveryRecordsTheCurrentHead(t *testing.T) {
	// A delivery for an older SHA arrives after a newer push. The
	// receiver asks GitHub for the current head and records THAT, so
	// the pending row cannot move backwards.
	fresher := "ddddddd444444444444444444444444444444444"
	h := coalesceHandlerWithHead(t, fresher, activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA))
	ctx := context.Background()
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-late", 12345, "", []byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pending: %v", err)
	}
	if pending.HeadSHA != fresher {
		t.Errorf("pending head = %q, want the current %q", pending.HeadSHA, fresher)
	}
}

func TestBOOP303_TerminalJobDoesNotCountAsActive(t *testing.T) {
	// A succeeded Job for the PR is not "in flight"; a new push must
	// start a fresh review, not coalesce into a run that no longer
	// exists.
	h := coalesceHandler(t, succeededReviewJob("acme", "boop", 7, coalesceOldSHA))
	seedCoalesceTenant(t, h)
	ctx := context.Background()
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-after-done", 12345, "acme", []byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 2 {
		t.Fatalf("jobs = %d, want the old succeeded job + one new review", len(jobs.Items))
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("a terminal job must not create a pending row")
	}
}

func TestBOOP303_DispatchSkipsACoveredSHA(t *testing.T) {
	h := coalesceHandler(t, succeededReviewJob("acme", "boop", 7, coalesceNewSHA))
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	rec := postTerminalStatus(t, h, run.ID)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d", rec.Code)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("pending row survived a covered SHA")
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("jobs = %d, want only the seeded covered job", len(jobs.Items))
	}
}

func TestBOOP303_RateLimitedSubmitKeepsThePendingHead(t *testing.T) {
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	// A tenant pause is a rate-limited outcome, not a policy refusal.
	if err := h.store.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}
	rec := postTerminalStatus(t, h, run.ID)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d", rec.Code)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err != nil {
		t.Errorf("rate-limited dispatch must keep the pending head: %v", err)
	}
}

func TestBOOP303_FailedHeadReadDoesNotMoveThePendingRowBackwards(t *testing.T) {
	// The delivery is for the OLD head and the current-head read fails.
	// A pending row for a newer push must survive untouched; writing
	// the delivery SHA here would lose the newer push.
	h, _ := coalesceHandlerWithRecorder(t, coalesceOldSHA, true,
		activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA))
	ctx := context.Background()
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: coalesceNewSHA, BaseRef: "main", InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	body := strings.Replace(synchronizeBody(t, "alice"), coalesceNewSHA, coalesceOldSHA, 1)
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-stale-fallback", 12345, "", []byte(body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pending: %v", err)
	}
	if pending.HeadSHA != coalesceNewSHA {
		t.Errorf("pending head = %q, want the newer %q", pending.HeadSHA, coalesceNewSHA)
	}
}

func TestBOOP303_BaseRefRefreshLandsOnTheJob(t *testing.T) {
	// The event says `main`; the PR has been retargeted to `release`.
	// The head is unchanged, so only the unconditional base-ref
	// refresh can carry the new ref into the immediate review. The
	// follow-up path reuses the BaseRef recorded here.
	h := newTestHandlerWithStoreAndKube(t)
	seedCoalesceTenant(t, h)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: coalesceNewSHA, prBaseRef: "release",
	})
	h.ghClient = mgr
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-303-retarget", 12345, "acme",
		[]byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil || len(jobs.Items) != 1 {
		t.Fatalf("list jobs: %v (items=%d)", err, len(jobs.Items))
	}
	if got := jobEnvValue(jobs.Items[0], "PR_BASE_REF"); got != "release" {
		t.Errorf("PR_BASE_REF = %q, want the current release", got)
	}
}

func TestBOOP303_RefusedFollowupDropsThePendingHead(t *testing.T) {
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	cfg := store.DefaultTenantConfig("acme")
	cfg.AllowedRepos = []string{"other/repo"}
	cfg.UpdatedBy = "test"
	if _, err := h.store.UpsertTenantConfig(ctx, cfg); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	rec := postTerminalStatus(t, h, run.ID)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d", rec.Code)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("a refused follow-up must drop the pending head")
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil || len(jobs.Items) != 0 {
		t.Errorf("refused follow-up created jobs: %v (items=%d)", err, len(jobs.Items))
	}
}

func TestBOOP303_SubmittedReviewClearsAnOlderPendingHead(t *testing.T) {
	// No run is active, so the push is reviewed immediately. The
	// pending row names an older SHA and must not survive to dispatch a
	// superseded review later.
	h := coalesceHandler(t)
	seedCoalesceTenant(t, h)
	ctx := context.Background()
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: coalesceOldSHA, BaseRef: "main", InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-stale-pending", 12345, "acme",
		[]byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("older pending row survived an immediate review")
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Errorf("jobs = %d, want 1", n)
	}
}

func TestBOOP303_PendingHeadWrittenDuringTheSubmitWindowSurvives(t *testing.T) {
	// A concurrent delivery can land between the head read and the
	// clear: its push is newer than the one being submitted, and the
	// clear must leave its row alone. Deleting by PR here is what
	// erases a push the just-started run was meant to cover.
	windowSHA := "eeeeeee555555555555555555555555555555555"
	h, rt := coalesceHandlerWithRecorder(t, coalesceNewSHA, false)
	seedCoalesceTenant(t, h)
	// The simulated concurrent delivery writes its row while the head
	// read is served — inside the submit window.
	inner := rt.handler
	rt.handler = func(req *http.Request) (*http.Response, error) {
		resp, err := inner(req)
		if err == nil && strings.HasSuffix(req.URL.Path, "/pulls/7") {
			if werr := h.store.UpsertPendingReview(context.Background(), store.PendingReview{
				TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
				HeadSHA: windowSHA, BaseRef: "main", InstallationID: 12345,
			}); werr != nil {
				t.Errorf("window write: %v", werr)
			}
		}
		return resp, err
	}
	ctx := context.Background()
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-303-window", 12345, "acme",
		[]byte(synchronizeBody(t, "alice")))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Errorf("jobs = %d, want 1", n)
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("the submit window must not erase a row written inside it: %v", err)
	}
	if pending.HeadSHA != windowSHA {
		t.Errorf("pending head = %q, want the window write %q", pending.HeadSHA, windowSHA)
	}
}

func TestBOOP303_RunnerSignalKeepsANewerPendingHead(t *testing.T) {
	// A push whose delivery lands between the runner's end-of-run head
	// read and its status POST writes its own pending row. The runner's
	// older observation must not replace it: the head-guarded delete
	// would then drop that push before it is reviewed. The follow-up
	// dispatches the pushed head, not the runner's signal.
	postReadSHA := "ccccccc666666666666666666666666666666666"
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: postReadSHA, BaseRef: "main", InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	rec := postTerminalStatusBody(t, h, run.ID,
		`{"stage":"done","latest_head_sha":"`+coalesceNewSHA+`"}`)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d; body=%s", rec.Code, rec.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	want := reviewJobName("acme", "acme", "boop", 7, postReadSHA, 0)
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want exactly 1 follow-up", len(jobs.Items))
	}
	if jobs.Items[0].Name != want {
		t.Errorf("follow-up job = %q, want the pushed head %q", jobs.Items[0].Name, want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("the dispatched head must clear the row")
	}
}

func TestBOOP303_RunnerSignalReplacesACheckoutSHARow(t *testing.T) {
	// A row still holding the run's own checkout SHA is a leftover
	// marker, not a newer push; the runner's end-of-run observation is
	// newer than both and must replace it. Pins the allowed branch of
	// the recordPendingHead guard.
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: run.CommitSHA, BaseRef: "main", InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	rec := postTerminalStatusBody(t, h, run.ID,
		`{"stage":"done","latest_head_sha":"`+coalesceNewSHA+`"}`)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d; body=%s", rec.Code, rec.Body.String())
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	want := reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0)
	if len(jobs.Items) != 1 || jobs.Items[0].Name != want {
		t.Errorf("jobs = %+v, want one follow-up for %q", jobs.Items, want)
	}
}

func TestBOOP303_FailedPendingReadDoesNotWriteThroughTheRunnerSignal(t *testing.T) {
	// A failed presence read is unknown, not empty: the runner's
	// terminal signal must return without writing, so a read outage
	// can neither overwrite an unobservable row nor dispatch against
	// one. The seeded head is neither the run's checkout SHA nor the
	// signal SHA, so any write-through is visible in the row — the
	// review #3 note: seeding the signal SHA itself made the row
	// assertion pass before the handler ran.
	seededSHA := "ccccccc777777777777777777777777777777777"
	h := coalesceHandler(t)
	run := seedCoalesceRun(t, h)
	ctx := context.Background()
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: seededSHA, BaseRef: "main", InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}
	h.pendingReads = &failingPendingReviewReader{
		inner: h.store, err: errors.New("injected pending-read failure"),
	}
	rec := postTerminalStatusBody(t, h, run.ID,
		`{"stage":"done","latest_head_sha":"`+coalesceNewSHA+`"}`)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d; body=%s", rec.Code, rec.Body.String())
	}
	if n := jobsCreated(t, h); n != 0 {
		t.Errorf("a failed presence read dispatched %d follow-ups", n)
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("the seeded row must survive the outage: %v", err)
	}
	if pending.HeadSHA != seededSHA {
		t.Errorf("pending head = %q, want the untouched %q", pending.HeadSHA, seededSHA)
	}
}

func TestBOOP303_FailedSnapshotReadKeepsTheClearSHAScoped(t *testing.T) {
	// A failed snapshot read is unknown, not empty: no snapshot SHA
	// joins the delete set, so the pre-existing row must survive the
	// submit of a different head instead of being cleared by PR —
	// treating the failure as "no row" is what would erase it. What
	// this test can and cannot see: unknown and absent both leave
	// pendingKnown false and the delete set SHA-scoped, so the seeded
	// row survives either way; the assertion pins the regression that
	// matters — a re-introduced delete-by-PR widening the clear.
	//
	// The warning is what separates a generic failure from an absent
	// row: the non-unknown arm logs "pending-head snapshot read
	// failed", so a regression that swallowed the error instead of
	// warning fails here, and an ErrUnknownPendingReview read must
	// not warn at all.
	for _, tc := range []struct {
		name      string
		readerErr error
		wantWarn  bool
	}{
		{"a generic failure warns and stays SHA-scoped", errors.New("injected pending-read failure"), true},
		{"an unknown-pending read is not a failure", store.ErrUnknownPendingReview, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := coalesceHandler(t)
			seedCoalesceTenant(t, h)
			var logBuf bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
			ctx := context.Background()
			if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
				TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
				HeadSHA: coalesceOldSHA, BaseRef: "main", InstallationID: 12345,
			}); err != nil {
				t.Fatalf("seed pending: %v", err)
			}
			h.pendingReads = &failingPendingReviewReader{inner: h.store, err: tc.readerErr}
			w := httptest.NewRecorder()
			h.handlePullRequest(ctx, w, "delivery-303-failed-snapshot", 12345, "acme",
				[]byte(synchronizeBody(t, "alice")))
			if w.Code != http.StatusAccepted {
				t.Fatalf("status = %d; body=%s", w.Code, w.Body.String())
			}
			if n := jobsCreated(t, h); n != 1 {
				t.Errorf("jobs = %d, want 1", n)
			}
			pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
			if err != nil {
				t.Fatalf("the unknown snapshot must not widen the clear: %v", err)
			}
			if pending.HeadSHA != coalesceOldSHA {
				t.Errorf("pending head = %q, want the unknowable %q kept", pending.HeadSHA, coalesceOldSHA)
			}
			warned := strings.Contains(logBuf.String(), "coalesce: pending-head snapshot read failed")
			if warned != tc.wantWarn {
				t.Errorf("snapshot-failure warning = %v, want %v", warned, tc.wantWarn)
			}
		})
	}
}
