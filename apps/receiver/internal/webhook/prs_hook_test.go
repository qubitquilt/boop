package webhook

// BOOP-29: the receiver hooks. A pull_request webhook of
// ANY action tracks the PR (the review gates run after the
// upsert), submitJob marks the row in_flight with the Job
// name, and the reconciler's terminal-Job pass completes the
// review status — with a newer review's anchor shielding the
// row from a stale completion.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	kubefake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// prWebhookBody builds a pull_request payload with the
// fields the prs projection reads.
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
// ignored), but the prs row lands anyway — the feed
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

	got, err := st.GetPR(ctx, "acme", "acme", "boop", 7)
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
	got, err = st.GetPR(ctx, "acme", "acme", "boop", 7)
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
	got, err = st.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after plain close: %v", err)
	}
	if got.State != store.PRStateClosed {
		t.Errorf("state = %q, want closed", got.State)
	}

	// One row only — the composite key dedupes.
	all, _, err := st.ListPRs(ctx, "acme", store.PRFilter{}, "", 10)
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

	rows, _, err := st.ListPRs(ctx, "acme", store.PRFilter{}, "", 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 0 {
		t.Errorf("rows = %d, want 0 (unknown tenant)", len(rows))
	}
}

// BOOP-29 exit criterion, end to end: the webhook writes
// the prs row with review_status=none, and the Job
// submission flips it to in_flight anchored on the Job name.
// The full pull_request path runs through the same fakes the
// QUB-99 tests use.
func TestHandlePullRequest_ReviewMarksInFlight(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	// submitJob resolves the tenant through the BOOP-12
	// installation lookup; anchor the tenant to the App id
	// the webhook payload carries.
	appID := int64(12345)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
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
	got, err := st.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("tracked pr missing: %v", err)
	}
	if got.ReviewStatus != store.PRReviewInFlight {
		t.Errorf("review_status = %q, want in_flight after the Job submission", got.ReviewStatus)
	}
	if want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0); got.LastReviewRunID != want {
		t.Errorf("last_review_run_id = %q, want the Job name %q", got.LastReviewRunID, want)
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
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		State: store.PRStateOpen,
	}); err != nil {
		t.Fatalf("upsert pr: %v", err)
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

	got, err := st.GetPR(ctx, "acme", "acme", "boop", 7)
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

	got, err = st.GetPR(ctx, "acme", "acme", "boop", 7)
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

	got, err = st.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get after fail: %v", err)
	}
	if got.ReviewStatus != store.PRReviewFailed {
		t.Errorf("review_status = %q, want failed", got.ReviewStatus)
	}
}

// 2026-09-17 review: the pause gate must honor the
// HMAC-verified tenant, not just the installation id parsed
// from the body/header. A delivery verified for paused tenant
// acme carrying unpaused tenant globex's installation id used
// to pass the gate (IsInstallationPaused(globex) = false) and
// reach the review pipeline under the wrong tenant's
// identity.
func TestHandlePullRequest_VerifiedTenantPauseDropsDelivery(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	// Mark the verified tenant paused.
	if err := st.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}
	h := newReconcileTestHandler(t, st)

	w := httptest.NewRecorder()
	body := prWebhookBody("opened", "open", false, 7, "aaaaaaa", "Add the thing", "alice", 4242)
	h.handlePullRequest(ctx, w, "delivery-1", 999, "acme", body)
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202 ack; body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "paused") {
		t.Errorf("ack body = %s, want the paused drop", w.Body.String())
	}

	// No review Job may have been scheduled.
	jobs, listErr := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if listErr != nil {
		t.Fatalf("list jobs: %v", listErr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 (paused tenant)", len(jobs.Items))
	}
}

// upsertSeedTenantForHooks is the webhook-side tenant seed
// (the store-side helper lives in the store package).
func upsertSeedTenantForHooks(t *testing.T, st *store.Store, id string) {
	t.Helper()
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: id, DisplayName: id, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

// stubJobInstallationToken is the canned narrowed-token minter the
// submit-path tests inject so no test needs a GitHub App round trip.
// The recording transport in crash_safety_test.go covers the mint's
// wire shape; this covers call sites that do not route through it.
func stubJobInstallationToken(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
	return "installation-token-test", nil
}

// newSubmitCoreTestHandler builds a Handler around the given
// store + fake kube with the cfg fields submitJobCore needs to
// reach createJob (image + job token secret; the ConfigMap read
// falls back to the env snapshot on the empty fake).
func newSubmitCoreTestHandler(st *store.Store, kube *kubefake.Clientset) *Handler {
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/example/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          st,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		jobTokenMinter: stubJobInstallationToken,
	}
}

// BOOP-112: a legacy-path delivery (no verified tenant) whose
// installation.id resolves to no tenant row is refused with
// no_tenant — not run unattributed. The old ("", "") fall-through
// meant no tenant policy, the platform OpenRouter key paying, and a
// run row with an empty tenant_id, all reachable by anyone who
// installed the platform App. The refusal lands no run row and
// no K8s Job.
func TestSubmitJobCore_UnresolvedTenantIsRefused(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t) // no tenant rows: nothing resolves

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:       "delivery-no-tenant",
		owner:          "acme",
		repo:           "boop",
		number:         7,
		headSHA:        "aaaaaaa",
		baseRef:        "main",
		reason:         "pull_request.opened",
		installationID: 999,
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeRefused {
		t.Fatalf("outcome = %v, want refused", res.Outcome)
	}
	if res.ResetReason != "no_tenant" {
		t.Errorf("reason = %q, want no_tenant", res.ResetReason)
	}

	// No run row for the would-be Job.
	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	if _, gerr := st.GetRun(ctx, jobName); !errors.Is(gerr, store.ErrUnknownRun) {
		t.Errorf("run row err = %v, want ErrUnknownRun (nothing attributed)", gerr)
	}

	// No K8s Job.
	jobs, listErr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if listErr != nil {
		t.Fatalf("list jobs: %v", listErr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 (refused delivery must not schedule)", len(jobs.Items))
	}
}

// BOOP-112 at the webhook layer: the same delivery walks
// handlePullRequest end to end and acks the refusal. GitHub gets
// a 2xx (no retry storm) carrying the no_tenant status.
func TestHandlePullRequest_UnresolvedTenantAcksNoTenant(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t) // no tenant rows: nothing resolves

	kube := kubefake.NewSimpleClientset()
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
	w := httptest.NewRecorder()
	// tenantID "" = the legacy path: the installation resolved to
	// no tenant at verify time (or verified against the legacy
	// fallback secret).
	h.handlePullRequest(ctx, w, "delivery-no-tenant-e2e", 999, "", []byte(body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "no_tenant" || !strings.Contains(ack.Detail, "refused") {
		t.Fatalf("ack = %+v, want no_tenant + refused detail", ack)
	}

	// No run row, no K8s Job.
	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	if _, gerr := st.GetRun(ctx, jobName); !errors.Is(gerr, store.ErrUnknownRun) {
		t.Errorf("run row err = %v, want ErrUnknownRun", gerr)
	}
	jobs, listErr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if listErr != nil {
		t.Fatalf("list jobs: %v", listErr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0", len(jobs.Items))
	}
}

// 2026-09-17 review F1: a delivery HMAC-verified against tenant
// acme's secret but carrying tenant globex's installation id
// must be refused, not attributed to globex. Before the fix the
// run row, PriorityClass, and usage counters all followed
// the body-parsed installation id. The refusal lands no run row
// and no K8s Job.
func TestSubmitJobCore_VerifiedTenantMismatchIsRefused(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	globexID := int64(222)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "globex", DisplayName: "globex", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &globexID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed globex: %v", err)
	}
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed acme: %v", err)
	}

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-mismatch",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   222,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeRefused {
		t.Fatalf("outcome = %v, want refused", res.Outcome)
	}
	if res.ResetReason != "tenant_mismatch" {
		t.Errorf("reason = %q, want tenant_mismatch", res.ResetReason)
	}

	// No run row for the would-be Job.
	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	if _, gerr := st.GetRun(ctx, jobName); !errors.Is(gerr, store.ErrUnknownRun) {
		t.Errorf("run row err = %v, want ErrUnknownRun (nothing attributed)", gerr)
	}

	// No K8s Job.
	jobs, listErr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if listErr != nil {
		t.Fatalf("list jobs: %v", listErr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 (refused delivery must not schedule)", len(jobs.Items))
	}
}

// 2026-09-17 review F1: the delivery HMAC-verified against a
// real tenant while the installation id resolves to no tenant
// row (legacy install). The verified tenant is the
// authoritative attribution: the run row carries its tenant_id
// and the Job carries its PriorityClass.
func TestSubmitJobCore_VerifiedTenantWinsWhenInstallationUnresolved(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		PriorityClass: "boop-low", StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed acme: %v", err)
	}

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-legacy-install",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}

	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	run, gerr := st.GetRun(ctx, jobName)
	if gerr != nil {
		t.Fatalf("run row missing: %v", gerr)
	}
	if run.TenantID != "acme" {
		t.Errorf("run.TenantID = %q, want acme", run.TenantID)
	}

	jobs, listErr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if listErr != nil {
		t.Fatalf("list jobs: %v", listErr)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	if got := jobs.Items[0].Spec.Template.Spec.PriorityClassName; got != "boop-low" {
		t.Errorf("priorityClassName = %q, want boop-low (verified tenant's class)", got)
	}
}

// 2026-09-17 review F2: a comment-triggered review attributes
// to the verified (slug) tenant even when the installation
// lookup would resolve elsewhere — the prs row lands
// for the slug tenant, MarkPRReviewStatus flips it in_flight,
// and the run row carries the same tenant_id.
func TestHandleIssueComment_TracksPRForVerifiedTenant(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &appID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant app id: %v", err)
	}

	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
		senderLogin: "alice", commentID: 7001,
	})
	_ = rt
	kube := kubefake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := issueCommentBody(t, "acme", "boop", 7, "alice", "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(ctx, w, "delivery-1", 12345, "acme", []byte(body))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}

	got, gerr := st.GetPR(ctx, "acme", "acme", "boop", 7)
	if gerr != nil {
		t.Fatalf("tracked pr missing for slug tenant: %v", gerr)
	}
	if got.ReviewStatus != store.PRReviewInFlight {
		t.Errorf("review_status = %q, want in_flight", got.ReviewStatus)
	}
	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	if got.LastReviewRunID != jobName {
		t.Errorf("last_review_run_id = %q, want %q", got.LastReviewRunID, jobName)
	}

	run, rerr := st.GetRun(ctx, jobName)
	if rerr != nil {
		t.Fatalf("run row missing: %v", rerr)
	}
	if run.TenantID != "acme" {
		t.Errorf("run.TenantID = %q, want acme (verified tenant, not the installation lookup)", run.TenantID)
	}
}

// BOOP-510: an @BoopPr review on a SHA whose prior review's Job
// TTL-reaped. The slot check finds no Job, but the runs row does:
// the comment trigger must take the -r1 name and anchor the parent,
// or the runner inherits the prior run's passed stages and refuses
// (the 2026-11-12 PR #973 silent no-op: a Job that completed in 11s
// having reviewed nothing).
func TestBOOP510_IssueCommentRerunWhenPriorJobGone(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &appID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant app id: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		// BOOP-522: the prior run's id is the canonical identity.
		ID: reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0), Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusSucceeded, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed prior run: %v", err)
	}

	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
		senderLogin: "alice", commentID: 7001,
	})
	_ = rt
	kube := kubefake.NewSimpleClientset() // no Job: the prior review's TTL reaped it
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := issueCommentBody(t, "acme", "boop", 7, "alice", "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(ctx, w, "delivery-boop-510", 12345, "acme", []byte(body))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}

	// The Job the comment created carries the -r1 name, not the
	// canonical name the prior run's durable rows still live under.
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 1)
	if jobs.Items[0].Name != want {
		t.Errorf("job name = %q, want %q", jobs.Items[0].Name, want)
	}

	run, rerr := st.GetRun(ctx, want)
	if rerr != nil {
		t.Fatalf("rerun row: %v", rerr)
	}
	if run.ParentRunID != reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0) {
		t.Errorf("parent_run_id = %q, want the prior run", run.ParentRunID)
	}

	got, gerr := st.GetPR(ctx, "acme", "acme", "boop", 7)
	if gerr != nil {
		t.Fatalf("tracked pr: %v", gerr)
	}
	if got.LastReviewRunID != want {
		t.Errorf("last_review_run_id = %q, want %q", got.LastReviewRunID, want)
	}
}

// BOOP-511 (webhook half of BOOP-510): a pull_request webhook delivery
// for a SHA with a terminal canonical run row (succeeded, failed, or
// canceled) and no K8s Job (TTL-reaped) acks duplicate, creates no Job,
// makes no GitHub review-counting calls, and leaves the prior run row
// untouched.
func TestBOOP511_WebhookAcksDuplicateAfterTTL(t *testing.T) {
	for _, status := range []store.RunStatus{store.StatusSucceeded, store.StatusFailed, store.StatusCanceled} {
		t.Run(string(status), func(t *testing.T) {
			ctx := context.Background()
			st := openTestStore(t)
			upsertSeedTenantForHooks(t, st, "acme")
			appID := int64(12345)
			if _, err := st.UpsertTenant(ctx, store.Tenant{
				ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
				GitHubAppID: &appID, StorageQuotaGB: 5,
			}); err != nil {
				t.Fatalf("seed tenant app id: %v", err)
			}
			now := time.Now().UTC().Truncate(time.Millisecond)
			ended := now.Add(time.Minute)
			prior, err := st.UpsertRun(ctx, store.Run{
				// BOOP-522: the prior run's id is the canonical
				// identity, because that is how the webhook path
				// finds the run a redelivery would duplicate.
				ID: reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0), Owner: "acme", Repo: "boop", PRNumber: 7,
				CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				Status:    status, StartedAt: now, EndedAt: &ended, Error: "prior-err",
				CreatedAt: now, UpdatedAt: now, TenantID: "acme",
			})
			if err != nil {
				t.Fatalf("seed prior run: %v", err)
			}

			rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
				prOwner: "acme", prRepo: "boop", prNumber: 7,
				prHeadSHA: "aaaaaaa", prBaseRef: "main",
			})
			kube := kubefake.NewSimpleClientset() // no Job: the prior review's TTL reaped it
			h := newHandlerWithKubeAndGH(t, kube, mgr)
			h.store = st

			body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
			w := httptest.NewRecorder()
			h.handlePullRequest(ctx, w, "delivery-boop-511-webhook", 12345, "acme", []byte(body))
			if w.Code != http.StatusAccepted {
				t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
			}

			var ack struct {
				Status   string `json:"status"`
				Detail   string `json:"detail"`
				Delivery string `json:"delivery"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
				t.Fatalf("decode ack: %v", err)
			}
			want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
			if ack.Status != "duplicate" || ack.Detail != want || ack.Delivery != "delivery-boop-511-webhook" {
				t.Fatalf("ack = %+v, want duplicate/%s/delivery-boop-511-webhook", ack, want)
			}

			jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
			if err != nil {
				t.Fatalf("list jobs: %v", err)
			}
			if len(jobs.Items) != 0 {
				t.Fatalf("jobs = %d, want 0 (terminal canonical row must not create a Job)", len(jobs.Items))
			}
			if calls := len(rt.snapshot()); calls != 0 {
				t.Errorf("github calls = %d, want 0 (claimWebhookJobSlot must short-circuit before CountPriorReviews)", calls)
			}
			got, err := st.GetRun(ctx, want)
			if err != nil {
				t.Fatalf("get prior run: %v", err)
			}
			if got.Status != prior.Status || got.Error != prior.Error || !got.UpdatedAt.Equal(prior.UpdatedAt) {
				t.Errorf("prior run mutated: got (%q, %q, %v), want (%q, %q, %v)",
					got.Status, got.Error, got.UpdatedAt, prior.Status, prior.Error, prior.UpdatedAt)
			}
		})
	}
}

// BOOP-511: a running or pending canonical run row with no K8s Job
// keeps the crash-resume path untouched — no -r{N} rename and no
// duplicate ack.
func TestBOOP511_WebhookRunningRowKeepsCrashResumePath(t *testing.T) {
	for _, status := range []store.RunStatus{store.StatusRunning, store.StatusPending} {
		t.Run(string(status), func(t *testing.T) {
			ctx := context.Background()
			st := openTestStore(t)
			upsertSeedTenantForHooks(t, st, "acme")
			appID := int64(12345)
			if _, err := st.UpsertTenant(ctx, store.Tenant{
				ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
				GitHubAppID: &appID, StorageQuotaGB: 5,
			}); err != nil {
				t.Fatalf("seed tenant app id: %v", err)
			}
			now := time.Now().UTC()
			// BOOP-522: the row's id is the canonical identity,
			// because that is the id the webhook path looks up: the
			// crash-resume path is the one that finds this row.
			if _, err := st.UpsertRun(ctx, store.Run{
				ID: reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0), Owner: "acme", Repo: "boop", PRNumber: 7,
				CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				Status:    status, StartedAt: now, CreatedAt: now, UpdatedAt: now,
				TenantID: "acme",
			}); err != nil {
				t.Fatalf("seed prior run: %v", err)
			}

			_, mgr := newRecordingHandlerForTest(t, recordingOpts{
				prOwner: "acme", prRepo: "boop", prNumber: 7,
				prHeadSHA: "aaaaaaa", prBaseRef: "main",
			})
			kube := kubefake.NewSimpleClientset()
			h := newHandlerWithKubeAndGH(t, kube, mgr)
			h.store = st

			body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
			w := httptest.NewRecorder()
			h.handlePullRequest(ctx, w, "delivery-boop-511-running", 12345, "acme", []byte(body))
			if w.Code != http.StatusAccepted {
				t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
			}

			var ack struct {
				Status string `json:"status"`
				Detail string `json:"detail"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
				t.Fatalf("decode ack: %v", err)
			}
			want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
			if ack.Status != "accepted" || ack.Detail != want {
				t.Fatalf("ack = %+v, want accepted/%s", ack, want)
			}

			jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
			if err != nil {
				t.Fatalf("list jobs: %v", err)
			}
			if len(jobs.Items) != 1 || jobs.Items[0].Name != want {
				t.Fatalf("jobs = %v, want 1 canonical Job %q", jobs.Items, want)
			}
			got, err := st.GetRun(ctx, want)
			if err != nil {
				t.Fatalf("get resumed run: %v", err)
			}
			if got.ParentRunID != "" {
				t.Errorf("parent_run_id = %q, want empty (crash resume keeps the same run)", got.ParentRunID)
			}
		})
	}
}

// failingRunReader faults GetRun so the fail-closed arms of the
// same-SHA dedupe can be pinned without closing the database the
// handler's other reads share. The seam is read-only; writes still run
// against the real store, and the arms' contract is refusing to act on
// an unreadable row, not skipping the write.
type failingRunReader struct {
	err error
}

func (f *failingRunReader) GetRun(ctx context.Context, id string) (store.Run, error) {
	return store.Run{}, f.err
}

// BOOP-511: a run-row read error during the webhook slot check must
// fail closed (500 and no Job), never read as "no prior row".
func TestBOOP511_WebhookStoreErrorFailsClosed(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	kube := kubefake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st
	h.runReads = &failingRunReader{err: errors.New("store unavailable")}

	body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
	w := httptest.NewRecorder()
	// Empty verifiedTenantID exercises the legacy path past pausedReason
	// directly into claimWebhookJobSlot's GetRun lookup.
	h.handlePullRequest(ctx, w, "delivery-boop-511-err", 12345, "", []byte(body))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 on store error; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0 (store error must fail closed)", len(jobs.Items))
	}
}

// BOOP-511: the submitJobCore arm of the same fail-closed rule — a
// prior-run read failure surfaces as an error (500 at the wrapper)
// rather than as "no prior run".
func TestBOOP511_SubmitJobCoreRunReadErrorFailsClosed(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.runReads = &failingRunReader{err: errors.New("store unavailable")}

	_, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop-511-core-err",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.synchronize.coalesced",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err == nil || !strings.Contains(err.Error(), "prior run lookup") {
		t.Fatalf("err = %v, want the prior-run lookup failure surfaced", err)
	}
	if jobs, _ := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{}); len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0 (a run-read failure must fail closed)", len(jobs.Items))
	}
}

// BOOP-511: the webhook wire shape of the submitJobCore duplicate
// branch — the case where the run turns terminal between the slot check
// and the submit. The ack's detail must be the canonical name (the
// wrapper renders JobName, not Detail).
func TestBOOP511_SubmitJobDuplicateAckNamesTheCanonicalRun(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	canonical := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 0)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: canonical, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusSucceeded, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed terminal run: %v", err)
	}

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	w := httptest.NewRecorder()
	created, err := h.submitJob(ctx, w, submitJobArgs{
		delivery:         "delivery-boop-511-ack",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.synchronize.coalesced",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJob: %v", err)
	}
	if created {
		t.Fatalf("submitJob reported a created Job; want the duplicate ack")
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v (body=%s)", err, w.Body.String())
	}
	if ack.Status != "duplicate" || ack.Detail != canonical {
		t.Fatalf("ack = %+v, want duplicate/%s", ack, canonical)
	}
}

// BOOP-511: a failed-Job deletion error is logged and does not change
// the submission outcome — the createJob AlreadyExists race remains the
// backstop that maps a surviving Job to a duplicate.
func TestBOOP511_FailedJobDeleteErrorIsLogged(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	canonical := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	failedJob := newJob(canonical, "acme", "boop", 7, "aaaaaaa", time.Hour)
	failedJob.Status.Failed = 1
	kube := kubefake.NewSimpleClientset(failedJob)
	kube.PrependReactor("delete", "jobs", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("etcd unavailable")
	})

	var logs bytes.Buffer
	h := newSubmitCoreTestHandler(st, kube)
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))

	claimed, status := h.claimJobSlotMode(ctx, "delivery-boop-511-del", "acme", "acme", "boop", 7, "aaaaaaa", true, httptest.NewRecorder())
	if !claimed || status != "" {
		t.Fatalf("claim = (%v, %q), want the slot claimed after the failed delete", claimed, status)
	}
	if !strings.Contains(logs.String(), "delete failed job before replacement") {
		t.Fatalf("delete failure not logged; logs=%s", logs.String())
	}
	if !strings.Contains(logs.String(), "etcd unavailable") {
		t.Fatalf("log line does not name the delete error; logs=%s", logs.String())
	}
}

// BOOP-511: submitJobCore itself enforces the same terminal-row
// duplicate rule for non-explicit-rerun callers (coalesced dispatch,
// synchronize) while keeping the crash-resume path for running rows.
func TestBOOP511_SubmitJobCoreNonExplicitTerminalAcksDuplicate(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	now := time.Now().UTC()
	canonical := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 0)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: canonical, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusFailed, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed terminal run: %v", err)
	}

	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop-511-core-dup",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.synchronize.coalesced",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeDuplicate || res.JobName != canonical || res.Detail != canonical {
		t.Fatalf("res = %+v, want outcomeDuplicate/%s", res, canonical)
	}
	if jobs, _ := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{}); len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0", len(jobs.Items))
	}

	// Running row keeps the canonical name and creates the Job.
	canonical2 := reviewJobName("acme", "acme", "boop", 8, "bbbbbbb1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 0)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: canonical2, Owner: "acme", Repo: "boop", PRNumber: 8,
		CommitSHA: "bbbbbbb1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed running run: %v", err)
	}
	res2, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop-511-core-run",
		owner:            "acme",
		repo:             "boop",
		number:           8,
		headSHA:          "bbbbbbb1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.synchronize.coalesced",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore running: %v", err)
	}
	if res2.Outcome != outcomeAccepted || res2.JobName != canonical2 || res2.ParentRunID != "" {
		t.Fatalf("res2 = %+v, want outcomeAccepted/%s/no parent", res2, canonical2)
	}
}

// BOOP-511: when a failed K8s Job is still within its TTL and the
// canonical run row is already terminal (failed), a pull_request
// webhook acks duplicate without deleting the failed Job or creating
// a replacement.
func TestBOOP511_WebhookFailedJobWithTerminalRowDoesNotDeleteJob(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &appID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant app id: %v", err)
	}
	now := time.Now().UTC()
	jobName := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: jobName, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    store.StatusFailed, StartedAt: now, CreatedAt: now, UpdatedAt: now,
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed prior run: %v", err)
	}

	failedJob := newJob(jobName, "acme", "boop", 7, "aaaaaaa", time.Hour)
	failedJob.Status.Failed = 1
	kube := kubefake.NewSimpleClientset(failedJob)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		prHeadSHA: "aaaaaaa", prBaseRef: "main",
	})
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.store = st

	body := pullRequestBody(t, "acme", "boop", 7, "aaaaaaa", "main", "opened", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(ctx, w, "delivery-boop-511-failed-job", 12345, "acme", []byte(body))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "duplicate" || ack.Detail != jobName {
		t.Fatalf("ack = %+v, want duplicate/%s", ack, jobName)
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 || jobs.Items[0].Status.Failed != 1 {
		t.Fatalf("jobs = %+v, want the original failed Job preserved", jobs.Items)
	}
}
