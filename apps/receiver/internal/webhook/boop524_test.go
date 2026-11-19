package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-524: the three resolvers.
//
// Each path that wants a review resolves an intent, and the shared
// submit service takes it. These tests pin what each resolver
// resolves, because the orchestrator enqueues the same shape
// (BOOP-525) and a resolver that resolves it differently is a
// workflow that runs something else.

// The intent a delivery resolves: the coordinates, the profile, the
// attempt, the reason and the cohort.
func TestBOOP524_TheIntentResolvesFromADelivery(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	resolved, res, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
		delivery:          "delivery-boop-524",
		owner:             "acme",
		repo:              "boop",
		number:            7,
		headSHA:           "aaaaaaa",
		baseRef:           "main",
		reason:            "pull_request.opened",
		installationID:    12345,
		triggeredBy:       "alice",
		triggeredByUserID: 4242,
		verifiedTenantID:  "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}
	intent := resolved.Intent
	if intent.TenantID != "acme" {
		t.Errorf("tenant = %q, want acme", intent.TenantID)
	}
	if intent.Owner != "acme" || intent.Repo != "boop" || intent.PRNumber != 7 {
		t.Errorf("coordinates = %s/%s#%d, want acme/boop#7", intent.Owner, intent.Repo, intent.PRNumber)
	}
	if intent.HeadSHA != "aaaaaaa" {
		t.Errorf("head = %q, want aaaaaaa", intent.HeadSHA)
	}
	if intent.Profile != store.ProfileReview {
		t.Errorf("profile = %q, want %q", intent.Profile, store.ProfileReview)
	}
	if intent.Attempt != 0 {
		t.Errorf("attempt = %d, want 0 (the canonical attempt)", intent.Attempt)
	}
	if intent.ReviewNumber != 1 {
		t.Errorf("review number = %d, want 1 (the first review of the pull request)", intent.ReviewNumber)
	}
	if intent.Reason != "pull_request.opened" {
		t.Errorf("reason = %q, want pull_request.opened", intent.Reason)
	}
	if intent.DeliveryID != "delivery-boop-524" {
		t.Errorf("delivery = %q, want the delivery's id", intent.DeliveryID)
	}
	if intent.CohortUserID != 4242 {
		t.Errorf("cohort = %d, want the trigger's user id", intent.CohortUserID)
	}
	if intent.InstallationID != 12345 {
		t.Errorf("installation = %d, want 12345", intent.InstallationID)
	}
	// The intent names the run: the identity the run row's primary
	// key and the Job's name are one string (BOOP-522).
	if want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0); intent.JobName() != want {
		t.Errorf("the intent names %q, want %q", intent.JobName(), want)
	}
}

// A request the pause gate refuses must not read the tenant's
// configuration row. The gates answer without the configuration, so
// the read happens after them: a refused request does no work it does
// not need, and the configuration read's own comment says so.
//
// The read is made observable by counting the scans of the
// configuration table: a refused request must leave that counter
// where it was.
func TestBOOP524_ARefusedRequestDoesNotReadTheTenantConfiguration(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	// The tenant is paused, so the pause gate refuses it.
	if err := st.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause the tenant: %v", err)
	}

	// Hold the configuration table under a lock that any read of it
	// would wait on. The pause gate reads the tenants table, so it
	// is unaffected; a read of the configuration would block until
	// the context ran out.
	lockConn, err := st.DB().Conn(ctx)
	if err != nil {
		t.Fatalf("take a connection: %v", err)
	}
	defer lockConn.Close()
	if _, err := lockConn.ExecContext(ctx, `BEGIN`); err != nil {
		t.Fatalf("begin the lock transaction: %v", err)
	}
	if _, err := lockConn.ExecContext(ctx, `LOCK TABLE tenant_config IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatalf("lock the configuration table: %v", err)
	}

	// A context with a budget: a blocking read would spend it.
	readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	resolved, res, err := h.resolveIntentFromDelivery(readCtx, submitJobArgs{
		delivery:          "delivery-boop-524",
		owner:             "acme",
		repo:              "boop",
		number:            7,
		headSHA:           "aaaaaaa",
		baseRef:           "main",
		reason:            "pull_request.opened",
		installationID:    12345,
		triggeredBy:       "alice",
		triggeredByUserID: 4242,
		verifiedTenantID:  "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	if res.Outcome != outcomeRateLimited || res.ResetReason != "tenant_paused" {
		t.Fatalf("outcome = %v, reason = %q; want rate limited tenant_paused", res.Outcome, res.ResetReason)
	}
	// The refused request carries no configuration: it never read it.
	if resolved.Inline != nil {
		t.Errorf("the refused request read the tenant configuration: %+v", resolved.Inline)
	}
	// And the read never happened: the context still has its budget,
	// so nothing waited on the lock the read would have blocked on.
	if readCtx.Err() != nil {
		t.Errorf("the refused request waited on the configuration table: %v", readCtx.Err())
	}
}

// A submit that wrote its run row but failed to create its Job is
// retried by GitHub. The retry resumes the same run, so it must
// answer the same review number: the row the first attempt wrote is
// the row the retry counts, and without care the retry answers the
// pull request's second review for a run that is its first.
func TestBOOP524_AResumedRunKeepsItsReviewNumber(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	args := submitJobArgs{
		delivery:          "delivery-boop-524",
		owner:             "acme",
		repo:              "boop",
		number:            7,
		headSHA:           "aaaaaaa",
		baseRef:           "main",
		reason:            "pull_request.opened",
		installationID:    12345,
		triggeredBy:       "alice",
		triggeredByUserID: 4242,
		verifiedTenantID:  "acme",
	}

	// The first attempt: the run row is written, then the Job
	// creation fails and the delivery is retried.
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0),
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 12345,
		Status:         store.StatusPending,
		StartedAt:      time.Now().UTC(),
		Facet:          store.ProfileReview,
	}); err != nil {
		t.Fatalf("seed the run row: %v", err)
	}

	resolved, res, err := h.resolveIntentFromDelivery(ctx, args)
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}
	if got := resolved.Intent.ReviewNumber; got != 1 {
		t.Errorf("review number = %d, want 1 (the resumed run keeps the number its row carries)", got)
	}
}

// The intent an on-demand request resolves.
func TestBOOP524_TheIntentResolvesFromAnOnDemandRequest(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	resolved, res, err := h.resolveIntentFromOnDemand(ctx, submitJobArgs{
		delivery:          "on-demand-acme-acme-boop-7-4242",
		owner:             "acme",
		repo:              "boop",
		number:            7,
		headSHA:           "aaaaaaa",
		baseRef:           "main",
		reason:            "on_demand_review.by=alice",
		triggeredBy:       "alice",
		triggeredByUserID: 4242,
		installationID:    12345,
		explicitRerun:     true,
		verifiedTenantID:  "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromOnDemand: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}
	intent := resolved.Intent
	if !intent.ExplicitRerun {
		t.Error("the intent is not marked as a deliberate re-review")
	}
	if intent.CohortUserID != 4242 {
		t.Errorf("cohort = %d, want the requesting user's id", intent.CohortUserID)
	}
	if intent.TriggeredBy != "alice" {
		t.Errorf("triggered by = %q, want alice", intent.TriggeredBy)
	}
	if intent.Attempt != 0 {
		t.Errorf("attempt = %d, want 0 (nothing was reviewed before)", intent.Attempt)
	}
}

// The intent a re-run resolves: the same review, with the next
// attempt, in the cohort of the review it re-runs.
func TestBOOP524_TheIntentResolvesFromAPriorRun(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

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

	resolved, err := h.resolveIntentFromPriorRun(ctx, prior, "the lint failed again", RerunTarget{Scope: "sniff", Stage: "summary"})
	if err != nil {
		t.Fatalf("resolveIntentFromPriorRun: %v", err)
	}
	intent := resolved.Intent
	if intent.Attempt != 1 {
		t.Errorf("attempt = %d, want 1 (the next attempt for the coordinate)", intent.Attempt)
	}
	if intent.ParentRunID != prior.ID {
		t.Errorf("parent = %q, want the prior run %q", intent.ParentRunID, prior.ID)
	}
	if !intent.LineageRerun {
		t.Error("the intent is not marked as a lineage re-run")
	}
	if intent.RetriggerScope != "sniff" || intent.RetriggerStage != "summary" {
		t.Errorf("retrigger = %q/%q, want sniff/summary", intent.RetriggerScope, intent.RetriggerStage)
	}
	if intent.Reason != "rerun: the lint failed again" {
		t.Errorf("reason = %q, want the rerun's reason", intent.Reason)
	}
	if intent.ReviewNumber != 2 {
		t.Errorf("review number = %d, want 2 (the second review of the pull request)", intent.ReviewNumber)
	}
	// The re-run takes no Lease: it may legitimately run while the
	// review it re-runs is still going.
	if intent.LeaseName != "" {
		t.Errorf("the intent names the Lease %q, want none", intent.LeaseName)
	}
	if want := reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 1); intent.JobName() != want {
		t.Errorf("the intent names %q, want %q", intent.JobName(), want)
	}
}

// The intent is the orchestrator's wire shape (BOOP-525), so it has to
// survive a round trip through JSON.
func TestBOOP524_TheIntentIsJSONSerializable(t *testing.T) {
	intent := ReviewIntent{
		TenantID:        "acme",
		Owner:           "acme",
		Repo:            "boop",
		PRNumber:        7,
		HeadSHA:         "aaaaaaa",
		PreviousHeadSHA: "bbbbbbb",
		BaseRef:         "main",
		Profile:         store.ProfileReview,
		Attempt:         2,
		ReviewNumber:    3,
		Reason:          "pull_request.opened",
		DeliveryID:      "delivery-boop-524",
		CohortUserID:    4242,
		TriggeredBy:     "alice",
		RetriggerScope:  "sniff",
		RetriggerStage:  "summary",
		InstallationID:  12345,
	}
	raw, err := json.Marshal(intent)
	if err != nil {
		t.Fatalf("marshal the intent: %v", err)
	}
	var back ReviewIntent
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatalf("unmarshal the intent: %v", err)
	}
	if back.TenantID != intent.TenantID || back.Owner != intent.Owner || back.Repo != intent.Repo ||
		back.PRNumber != intent.PRNumber || back.HeadSHA != intent.HeadSHA ||
		back.PreviousHeadSHA != intent.PreviousHeadSHA || back.BaseRef != intent.BaseRef ||
		back.Profile != intent.Profile || back.Attempt != intent.Attempt ||
		back.ReviewNumber != intent.ReviewNumber || back.Reason != intent.Reason ||
		back.DeliveryID != intent.DeliveryID || back.CohortUserID != intent.CohortUserID ||
		back.TriggeredBy != intent.TriggeredBy || back.RetriggerScope != intent.RetriggerScope ||
		back.RetriggerStage != intent.RetriggerStage || back.InstallationID != intent.InstallationID {
		t.Errorf("the intent did not survive the round trip:\n got %+v\nwant %+v", back, intent)
	}
}

// The wire shape is a contract (BOOP-524).
//
// The orchestrator enqueues the intent (BOOP-525), so the JSON is what
// the workflow reads. The test pins the keys: a field added to the
// intent has to be added here, in the same commit, or the receiver and
// the workflow disagree about what a review carries and the change
// lands without anyone deciding it.
func TestBOOP524_TheWireShapeIsPinned(t *testing.T) {
	intent := ReviewIntent{
		TenantID:          "acme",
		Owner:             "acme",
		Repo:              "boop",
		PRNumber:          7,
		AnchorType:        string(store.AnchorTypePR),
		AnchorRef:         "7",
		HeadSHA:           "aaaaaaa",
		PreviousHeadSHA:   "bbbbbbb",
		BaseRef:           "main",
		Profile:           store.ProfileReview,
		Attempt:           2,
		ReviewNumber:      3,
		Reason:            "pull_request.opened",
		DeliveryID:        "delivery-boop-524",
		CohortUserID:      4242,
		TriggeredBy:       "alice",
		RetriggerScope:    "sniff",
		RetriggerStage:    "summary",
		InstallationID:    12345,
		StatusCommentID:   11,
		ReactionCommentID: 12,
		ExplicitRerun:     true,
		ParentRunID:       "boop-review-acme-boop-1-aaaaaaa",
		LeaseName:         "boop-acme-acme-boop-lock",
		PVCName:           "boop-acme-acme-boop",
		PVCSubPath:        "acme/boop",
		PriorityClass:     "boop-medium",
		ReviewMaxDepth:    "apex",
		ModelRoutingJSON:  "{}",
		RuntimeClass:      "gvisor",
		NodeSelector:      map[string]string{"kubernetes.io/os": "linux"},
		LineageRerun:      true,
	}
	raw, err := json.Marshal(intent)
	if err != nil {
		t.Fatalf("marshal the intent: %v", err)
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("decode the intent's wire shape %s: %v", raw, err)
	}
	got := make([]string, 0, len(payload))
	for key := range payload {
		got = append(got, key)
	}
	sort.Strings(got)
	want := []string{
		"anchor_ref",
		"anchor_type",
		"attempt",
		"base_ref",
		"cohort_user_id",
		"delivery_id",
		"explicit_rerun",
		"head_sha",
		"installation_id",
		"lease_name",
		"lineage_rerun",
		"model_routing_json",
		"node_selector",
		"owner",
		"parent_run_id",
		"pr_number",
		"previous_head_sha",
		"priority_class",
		"profile",
		"pvc_name",
		"pvc_sub_path",
		"reaction_comment_id",
		"reason",
		"repo",
		"retrigger_scope",
		"retrigger_stage",
		"review_max_depth",
		"review_number",
		"runtime_class",
		"status_comment_id",
		"tenant_id",
		"triggered_by",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("the wire shape changed:\n got %v\nwant %v", got, want)
	}
}

// BOOP-524: without the data layer the review number comes from the
// pull request's own comments.
//
// The store is the count's home, but a store-disabled install still
// numbers its reviews, and the number is the label the runner posts
// ("## Boop re-review #N"). Counting the bot's prior comments is the
// source the receiver used before the coordinate count existed: a
// pull request that already carries two reviews is review three, not
// review one.
func TestBOOP524_WithoutTheStoreTheReviewNumberComesFromTheComments(t *testing.T) {
	ctx := context.Background()
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 7,
		priorReviews: 2,
	})
	// No store: the data layer is disabled.
	h := &Handler{
		ghClient: mgr,
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	number, err := h.resolveReviewNumber(ctx, h.issueClient(12345), "acme", "acme", "boop", 7, store.ProfileReview)
	if err != nil {
		t.Fatalf("resolve the review number: %v", err)
	}
	if number != 3 {
		t.Errorf("review number = %d, want 3 (the pull request already carries two reviews)", number)
	}
}

// BOOP-524: a verified delivery is never run unattributed.
//
// The delivery verified for a tenant and the receiver could not
// attribute it. An unattributed review runs on the platform key, with
// no tenant policy and no tenant on the run row, so the lookup fails
// the delivery closed: a tenant that is gone is refused, and a store
// that cannot answer is an error the delivery retries.
func TestBOOP524_AVerifiedDeliveryIsNotRunUnattributed(t *testing.T) {
	t.Run("the tenant is gone", func(t *testing.T) {
		ctx := context.Background()
		st := openTestStore(t) // no tenant rows: nothing resolves
		kube := kubefake.NewSimpleClientset()
		h := newSubmitCoreTestHandler(st, kube)

		_, res, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
			delivery:         "delivery-boop-524-ghost",
			owner:            "acme",
			repo:             "boop",
			number:           7,
			headSHA:          "aaaaaaa",
			baseRef:          "main",
			reason:           "pull_request.opened",
			installationID:   12345,
			verifiedTenantID: "ghost",
		})
		if err != nil {
			t.Fatalf("resolveIntentFromDelivery: %v", err)
		}
		if res.Outcome != outcomeRefused || res.ResetReason != "no_tenant" {
			t.Errorf("outcome = %v/%s, want refused/no_tenant", res.Outcome, res.ResetReason)
		}
	})

	t.Run("the store cannot answer", func(t *testing.T) {
		ctx := context.Background()
		st := openTestStore(t)
		kube := kubefake.NewSimpleClientset()
		h := newSubmitCoreTestHandler(st, kube)
		// The store is gone: every read fails, and a failed read is
		// not an answer.
		if err := st.Close(); err != nil {
			t.Fatalf("close the store: %v", err)
		}

		_, res, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
			delivery:         "delivery-boop-524-outage",
			owner:            "acme",
			repo:             "boop",
			number:           7,
			headSHA:          "aaaaaaa",
			baseRef:          "main",
			reason:           "pull_request.opened",
			installationID:   12345,
			verifiedTenantID: "acme",
		})
		if err != nil {
			t.Fatalf("resolveIntentFromDelivery: %v", err)
		}
		// The delivery is refused, and it is refused the way the
		// pause gate refuses an unverifiable pause: the outage is
		// named and no reset is promised.
		if res.Outcome != outcomeRateLimited || res.ResetReason != "pause_unverified" {
			t.Errorf("outcome = %v/%s, want rate limited/pause_unverified", res.Outcome, res.ResetReason)
		}
		if res.Detail != rateLimitedDetail("pause_unverified", time.Time{}) {
			t.Errorf("detail = %q, want the outage named", res.Detail)
		}
	})
}

// BOOP-524: the submit service is the only code that builds a review
// Job.
//
// The test reads the package's own source: a path that grew its own
// Job spec would be invisible to every other test, and the shape the
// orchestrator depends on (one submit service, one ordering) would
// quietly become two.
//
// The retrospective is the one exception, and it is not a review: it
// has no pull request, no GitHub access and its own builder by design
// (retro_job.go).
func TestBOOP524_TheSubmitServiceIsTheOnlyJobBuilder(t *testing.T) {
	dir := packageDir(t)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read the package directory: %v", err)
	}
	var builders, creators []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		source := string(raw)
		if strings.Contains(source, "= buildJob(") || strings.Contains(source, "=buildJob(") {
			builders = append(builders, name)
		}
		if strings.Contains(source, "h.createJob(") {
			creators = append(creators, name)
		}
	}
	sort.Strings(builders)
	sort.Strings(creators)

	if len(builders) != 1 || builders[0] != "submit.go" {
		t.Errorf("buildJob is called from %v, want only submit.go (the shared submit service)", builders)
	}
	wantCreators := []string{"retro_job.go", "submit.go"}
	if len(creators) != len(wantCreators) {
		t.Errorf("createJob is called from %v, want %v", creators, wantCreators)
	} else {
		for i, name := range wantCreators {
			if creators[i] != name {
				t.Errorf("createJob is called from %v, want %v", creators, wantCreators)
				break
			}
		}
	}
}

// packageDir is the directory this test's package lives in.
func packageDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("the test's own path is unknown")
	}
	return filepath.Dir(file)
}
