package webhook

// BOOP-272c: the receiver hooks. A pull_request webhook of
// ANY action tracks the PR (the review gates run after the
// upsert), submitJob marks the row in_flight with the Job
// name, and the reconciler's terminal-Job pass completes the
// review status — with a newer review's anchor shielding the
// row from a stale completion.

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// prWebhookBody builds a pull_request payload with the
// fields the tracked_prs projection reads.
func prWebhookBody(action, state string, merged bool, prNumber int, headSHA, title, authorLogin string, authorID int64) []byte {
	mergedJSON := "false"
	if merged {
		mergedJSON = "true"
	}
	authorJSON := ""
	if authorID != 0 {
		authorJSON = `,"user": {"login": "` + authorLogin + `", "id": ` + strconvI64(authorID) + `}`
	}
	return []byte(`{
		"action": "` + action + `",
		"number": ` + itoa(prNumber) + `,
		"pull_request": {
			"number": ` + itoa(prNumber) + `,
			"state": "` + state + `",
			"merged": ` + mergedJSON + `,
			"title": "` + title + `",
			"head": {"sha": "` + headSHA + `"},
			"base": {"ref": "main", "sha": "bbbbbbbbbbb"}` + authorJSON + `,
			"labels": []
		},
		"repository": {"name": "boop", "owner": {"login": "acme"}}
	}`)
}

func strconvI64(v int64) string {
	digits := ""
	if v == 0 {
		return "0"
	}
	for v > 0 {
		digits = string(rune('0'+v%10)) + digits
		v /= 10
	}
	return digits
}

// TestHandlePullRequest_TracksPREGardlessOfAction: an
// `edited` action is not reviewable (the pipeline acks it as
// ignored), but the tracked_prs row lands anyway — the feed
// wants PRs whether or not a review was triggered. Close
// events map their state (merged vs closed) onto the same
// row; the composite key dedupes.
func TestHandlePullRequest_TracksPREGardlessOfAction(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	h := newReconcileTestHandler(t, st)

	w := httptest.NewRecorder()
	body := prWebhookBody("edited", "open", false, 7, "aaaaaaaaaaa", "Add the thing", "alice", 4242)
	h.handlePullRequest(ctx, w, "delivery-1", 12345, "acme", body)
	if w.Code >= 300 {
		t.Fatalf("status = %d, want 2xx; body=%s", w.Code, w.Body.String())
	}

	got, err := st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("tracked pr missing: %v", err)
	}
	if got.ReviewStatus != store.PRReviewNone {
		t.Errorf("review_status = %q, want none", got.ReviewStatus)
	}
	if got.AuthorLogin != "alice" || got.AuthorUserID != 4242 {
		t.Errorf("author = %q/%d", got.AuthorLogin, got.AuthorUserID)
	}
	if got.HeadSHA != "aaaaaaaaaaa" || got.BaseSHA != "bbbbbbbbbbb" {
		t.Errorf("shas = %q/%q", got.HeadSHA, got.BaseSHA)
	}
	if got.State != store.PRStateOpen {
		t.Errorf("state = %q, want open", got.State)
	}

	// A close event with merged=true maps to the merged
	// state, updating the same row.
	w = httptest.NewRecorder()
	body = prWebhookBody("closed", "closed", true, 7, "aaaaaaaaaaa", "Add the thing", "alice", 4242)
	h.handlePullRequest(ctx, w, "delivery-2", 12345, "acme", body)
	if w.Code >= 300 {
		t.Fatalf("close: status = %d", w.Code)
	}
	got, err = st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after close: %v", err)
	}
	if got.State != store.PRStateMerged {
		t.Errorf("state = %q, want merged", got.State)
	}

	// A plain close maps to closed.
	w = httptest.NewRecorder()
	body = prWebhookBody("closed", "closed", false, 7, "aaaaaaaaaaa", "Add the thing", "alice", 4242)
	h.handlePullRequest(ctx, w, "delivery-3", 12345, "acme", body)
	got, err = st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after plain close: %v", err)
	}
	if got.State != store.PRStateClosed {
		t.Errorf("state = %q, want closed", got.State)
	}

	// One row only — the composite key dedupes.
	all, _, err := st.ListTrackedPRs(ctx, "acme", store.TrackedPRFilter{}, "", 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(all) != 1 {
		t.Errorf("rows = %d, want 1", len(all))
	}
}

// An unknown-tenant delivery (legacy path, no slug match)
// has nothing to attribute and stays untracked. The
// `edited` action keeps the pipeline short of the GitHub
// client (the upsert runs before the gates either way).
func TestHandlePullRequest_UnknownTenantSkipsTracking(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	h := newReconcileTestHandler(t, st)

	w := httptest.NewRecorder()
	body := prWebhookBody("edited", "open", false, 7, "aaaaaaaaaaa", "Add the thing", "alice", 4242)
	h.handlePullRequest(ctx, w, "delivery-1", 12345, "", body)

	rows, _, err := st.ListTrackedPRs(ctx, "acme", store.TrackedPRFilter{}, "", 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 0 {
		t.Errorf("rows = %d, want 0 (unknown tenant)", len(rows))
	}
}

// BOOP-272 exit criterion, end to end: the webhook writes
// the tracked_prs row with review_status=none, and the Job
// submission flips it to in_flight anchored on the Job name.
// The full pull_request path runs through the same fakes the
// QUB-99 tests use.
func TestHandlePullRequest_ReviewMarksInFlight(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	// submitJob resolves the tenant through the BOOP-212
	// installation lookup; anchor the tenant to the App id
	// the webhook payload carries.
	appID := int64(12345)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo,
		GitHubAppID: &appID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant app id: %v", err)
	}

	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	_ = rt
	kube := kubefake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-1", 12345, "acme", []byte(body))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}

	// The webhook itself tracked the PR (the payload in
	// pullRequestBody carries no author/title — those are
	// optional and track as blanks).
	got, err := st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("tracked pr missing: %v", err)
	}
	if got.ReviewStatus != store.PRReviewInFlight {
		t.Errorf("review_status = %q, want in_flight after the Job submission", got.ReviewStatus)
	}
	if got.LastReviewRunID != "boop-acme-boop-7-aaaaaaa" {
		t.Errorf("last_review_run_id = %q, want the Job name", got.LastReviewRunID)
	}
	if got.HeadSHA != "aaaaaaa" {
		t.Errorf("head_sha = %q", got.HeadSHA)
	}
}

// TestReconciler_CompletesTrackedPR: the terminal-Job pass
// flips in_flight to reviewed (JobComplete) or failed
// (JobFailed), and a newer review's anchor shields the row
// from a stale completion.
func TestReconciler_CompletesTrackedPR(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-7-aaaaaaa", Owner: "acme", Repo: "boop",
		PRNumber: 7, CommitSHA: "aaaaaaa", BaseRef: "main",
		Status: store.StatusRunning, StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := st.UpsertTrackedPR(ctx, store.TrackedPR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		State: store.PRStateOpen,
	}); err != nil {
		t.Fatalf("upsert tracked pr: %v", err)
	}
	if err := st.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, store.PRReviewInFlight, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}

	successJob := newJob("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", time.Hour)
	successJob.Status.Succeeded = 1
	successJob.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	successJob.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	successJob.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	h := newReconcileTestHandler(t, st, successJob)
	h.reconcileJobsOnce(ctx)

	got, err := st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.ReviewStatus != store.PRReviewReviewed {
		t.Errorf("review_status = %q, want reviewed", got.ReviewStatus)
	}

	// A second review re-points the anchor to a new run;
	// the old run's late completion must not overwrite it.
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-7-ccccccc", Owner: "acme", Repo: "boop",
		PRNumber: 7, CommitSHA: "ccccccc", BaseRef: "main",
		Status: store.StatusRunning, StartedAt: now.Add(-time.Minute),
	}); err != nil {
		t.Fatalf("seed run 2: %v", err)
	}
	if err := st.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, store.PRReviewInFlight, "boop-acme-boop-7-ccccccc"); err != nil {
		t.Fatalf("re-point: %v", err)
	}
	failedOldJob := newJob("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", time.Hour)
	failedOldJob.Status.Failed = 1
	failedOldJob.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	failedOldJob.Status.CompletionTime = ptrMeta(now.Add(-time.Second))
	failedOldJob.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}
	h2 := newReconcileTestHandler(t, st, failedOldJob)
	h2.reconcileJobsOnce(ctx)

	got, err = st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after stale: %v", err)
	}
	if got.ReviewStatus != store.PRReviewInFlight {
		t.Errorf("review_status = %q, stale completion overwrote it", got.ReviewStatus)
	}

	// The active run's failure lands.
	failedNewJob := newJob("boop-acme-boop-7-ccccccc", "acme", "boop", 7, "ccccccc", time.Hour)
	failedNewJob.Status.Failed = 1
	failedNewJob.Status.StartTime = ptrMeta(now.Add(-time.Minute))
	failedNewJob.Status.CompletionTime = ptrMeta(now.Add(-time.Second))
	failedNewJob.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}
	h3 := newReconcileTestHandler(t, st, failedNewJob)
	h3.reconcileJobsOnce(ctx)

	got, err = st.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after fail: %v", err)
	}
	if got.ReviewStatus != store.PRReviewFailed {
		t.Errorf("review_status = %q, want failed", got.ReviewStatus)
	}
}

// upsertSeedTenantForHooks is the webhook-side tenant seed
// (the store-side helper lives in the store package).
func upsertSeedTenantForHooks(t *testing.T, st *store.Store, id string) {
	t.Helper()
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: id, DisplayName: id, Plan: store.PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}
