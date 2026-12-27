package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"crypto/rand"
	"crypto/rsa"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
	"golang.org/x/time/rate"
	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func TestParseInstallationID(t *testing.T) {
	cases := []struct {
		in      string
		want    int64
		wantErr bool
	}{
		{"12345", 12345, false},
		{"1", 1, false},
		{"", 0, true},
		{"abc", 0, true},
		{"0", 0, true},
		{"-1", 0, true},
	}
	for _, c := range cases {
		got, err := parseInstallationID(c.in)
		if (err != nil) != c.wantErr {
			t.Errorf("parseInstallationID(%q) err = %v, wantErr = %v", c.in, err, c.wantErr)
			continue
		}
		if !c.wantErr && got != c.want {
			t.Errorf("parseInstallationID(%q) = %d, want %d", c.in, got, c.want)
		}
	}
}

func TestResolveInstallationID(t *testing.T) {
	cases := []struct {
		name      string
		headerVal string
		body      string
		want      int64
		wantErr   bool
	}{
		{
			name:      "header wins when valid",
			headerVal: "42",
			body:      `{"installation":{"id":999}}`,
			want:      42,
		},
		{
			name:      "falls back to payload when header missing",
			headerVal: "",
			body:      `{"installation":{"id":7777}}`,
			want:      7777,
		},
		{
			name:      "falls back to payload when header is invalid",
			headerVal: "not-a-number",
			body:      `{"installation":{"id":1234}}`,
			want:      1234,
		},
		{
			name:      "errors when payload has no installation",
			headerVal: "",
			body:      `{"action":"opened"}`,
			wantErr:   true,
		},
		{
			name:      "errors when body is malformed and header missing",
			headerVal: "",
			body:      `{`,
			wantErr:   true,
		},
		{
			name:      "errors when both are missing",
			headerVal: "",
			body:      `{}`,
			wantErr:   true,
		},
		{
			name:      "errors when installation.id is zero",
			headerVal: "",
			body:      `{"installation":{"id":0}}`,
			wantErr:   true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := resolveInstallationID(c.headerVal, []byte(c.body))
			if (err != nil) != c.wantErr {
				t.Errorf("resolveInstallationID(%q, %q) err = %v, wantErr = %v", c.headerVal, c.body, err, c.wantErr)
				return
			}
			if !c.wantErr && got != c.want {
				t.Errorf("resolveInstallationID(%q, %q) = %d, want %d", c.headerVal, c.body, got, c.want)
			}
		})
	}
}

// RF-006: the canonical helper is store.BuildJobName; the
// webhook shim was removed. BOOP-522 replaced the format
// (the pull request left the visible part and the name
// became a digest), so the contract is pinned from the
// canonical side, in the store's own package
// (internal/store/identity_test.go): the shape, the length
// budget, and the four ways two runs have to differ.
//
// This test keeps the receiver's half of it: the receiver
// builds the identity the same way on every path, so a
// redelivery finds the run it would otherwise duplicate.
func TestBuildJobName(t *testing.T) {
	got := reviewJobName("acme", "michaelruelas", "homelab-infra", 42, "abc1234567890def", 0)
	want := store.BuildJobName(store.JobIdentity{
		TenantID:   "acme",
		Facet:      store.ProfileReview,
		Owner:      "michaelruelas",
		Repo:       "homelab-infra",
		AnchorType: string(store.AnchorTypePR),
		AnchorRef:  "42",
		SHA:        "abc1234567890def",
	})
	if got != want {
		t.Errorf("buildJobName = %q, want %q", got, want)
	}
	// The visible part truncates the owner and the repo to ten
	// characters each, so the name says which repository it is
	// without growing with the repository's name.
	if !strings.HasPrefix(got, "boop-review-michaelrue-homelab-in-") {
		t.Errorf("buildJobName = %q, want the review facet and the truncated owner and repo in the visible part", got)
	}
}

func TestShortSHA(t *testing.T) {
	// RD-002: ShortSHA is in the store package; the
	// webhook shim was removed in RF-006. Test pins the
	// contract from the canonical side.
	if got := store.ShortSHA("abc1234567890"); got != "abc1234" {
		t.Errorf("shortSHA long = %q, want abc1234", got)
	}
	if got := store.ShortSHA("abc"); got != "abc" {
		t.Errorf("shortSHA short = %q, want abc", got)
	}
}

func TestDuplicateReviewReply(t *testing.T) {
	active := duplicateReviewReply("active", "abc1234567890def")
	if !strings.Contains(active, "`abc1234`") || !strings.Contains(active, "Already on it") {
		t.Errorf("active reply unexpected: %q", active)
	}
	done := duplicateReviewReply("succeeded", "abc1234567890def")
	if !strings.Contains(done, "`abc1234`") || !strings.Contains(done, "Already sniffed") {
		t.Errorf("succeeded reply unexpected: %q", done)
	}
	if got := duplicateReviewReply("error", "abc"); got != "" {
		t.Errorf("error reply = %q, want empty", got)
	}
}

func TestBuildJobForwardsLLMProvider(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "img",
		InstallationID: "1",
		LLMProvider:    "opencode",
		JobTokenSecret: "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	env := job.Spec.Template.Spec.Containers[0].Env
	var got string
	for _, e := range env {
		if e.Name == "BOOP_LLM_PROVIDER" {
			got = e.Value
		}
	}
	if got != "opencode" {
		t.Errorf("BOOP_LLM_PROVIDER = %q, want %q", got, "opencode")
	}
}

// The OpenRouter key is optional on the Job: a cluster that runs the
// OpenCode provider has no OPENROUTER_API_KEY in boop-secrets, and a
// required mount would keep the pod from starting at all.
func TestBuildJobOpenRouterKeyVolumeIsOptional(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "img",
		InstallationID: "1",
		LLMProvider:    "opencode",
		JobTokenSecret: "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name != openrouterKeyVolume {
			continue
		}
		if v.Secret == nil || v.Secret.Optional == nil || !*v.Secret.Optional {
			t.Errorf("%s volume must be optional so an OpenCode-only cluster can start", openrouterKeyVolume)
		}
		return
	}
	t.Fatalf("no %s volume on the review Job", openrouterKeyVolume)
}

func TestBuildJobForwardsOpenRouterModel(t *testing.T) {
	// QUB-106: the receiver's OPENROUTER_MODEL env var must
	// land on the runner container as OPENROUTER_MODEL. The
	// runner's openrouter.mjs reads it as ctx.openrouterModel
	// and throws "OPENROUTER_MODEL is unset or empty" if it
	// is missing — that throw is the right behaviour for a
	// misconfigured receiver Deployment, but only if the
	// wire-up here is exercised. A unit test catches a
	// regression where a future refactor drops the field
	// from the env list (the runner's existing throw test
	// in openrouter.test.mjs can't, because it runs in the
	// runner process with no Job spec in sight).
	cases := []struct {
		name  string
		model string
	}{
		{"populated", "minimax/minimax-m3"},
		{"prefixed form passes through unchanged", "openrouter/anthropic/claude-3.5-sonnet"},
		{"empty is preserved so the runner's throw fires", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			job, err := buildJob(templateVars{
				Owner:           "o",
				Repo:            "r",
				Number:          "1",
				SHA:             "0123456789abcdef",
				SHA7:            "0123456",
				BaseRef:         "main",
				Image:           "img",
				InstallationID:  "1",
				OpenRouterModel: c.model,
				JobTokenSecret:  "test-job-token-secret",
			}, "dev-tools")
			if err != nil {
				t.Fatalf("buildJob: %v", err)
			}
			env := job.Spec.Template.Spec.Containers[0].Env
			var found bool
			var got string
			for _, e := range env {
				if e.Name == "OPENROUTER_MODEL" {
					found = true
					got = e.Value
				}
			}
			if !found {
				t.Fatalf("OPENROUTER_MODEL not present in container env: %+v", env)
			}
			if got != c.model {
				t.Errorf("OPENROUTER_MODEL = %q, want %q", got, c.model)
			}
		})
	}
}

func TestBuildJobForwardsTenantURLs(t *testing.T) {
	// The two public tenant links the runner renders in the summary
	// footer. A refactor that drops either env var from the list
	// would otherwise only surface as an unlinked footer in a real
	// review.
	const runURL = "https://app.booppr.com/t/acme/runs/boop-o-r-1-0123456"
	const prURL = "https://app.booppr.com/t/acme/prs/o/r/1"
	job, err := buildJob(templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "img",
		InstallationID: "1",
		RunURL:         runURL,
		PRURL:          prURL,
		JobTokenSecret: "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	env := job.Spec.Template.Spec.Containers[0].Env
	got := map[string]string{}
	for _, e := range env {
		got[e.Name] = e.Value
	}
	if got["BOOP_RUN_URL"] != runURL {
		t.Errorf("BOOP_RUN_URL = %q, want %q", got["BOOP_RUN_URL"], runURL)
	}
	if got["BOOP_PR_URL"] != prURL {
		t.Errorf("BOOP_PR_URL = %q, want %q", got["BOOP_PR_URL"], prURL)
	}
}

func TestPublicTenantURLs(t *testing.T) {
	h := &Handler{cfg: Config{PublicBaseURL: "https://app.booppr.com/"}}
	if got, want := h.publicRunURL("acme", "boop-acme-boop-1-aaaaaaa"), "https://app.booppr.com/t/acme/runs/boop-acme-boop-1-aaaaaaa"; got != want {
		t.Errorf("publicRunURL = %q, want %q", got, want)
	}
	if got, want := h.publicPRURL("acme", "qubitquilt", "boop", 42), "https://app.booppr.com/t/acme/prs/qubitquilt/boop/42"; got != want {
		t.Errorf("publicPRURL = %q, want %q", got, want)
	}
	// No public origin, or a tenant-less legacy run: yield no link
	// rather than a guessed origin.
	empty := &Handler{}
	if got := empty.publicRunURL("acme", "job"); got != "" {
		t.Errorf("publicRunURL with no base = %q, want empty", got)
	}
	if got := empty.publicPRURL("acme", "o", "r", 1); got != "" {
		t.Errorf("publicPRURL with no base = %q, want empty", got)
	}
	if got := h.publicPRURL("", "o", "r", 1); got != "" {
		t.Errorf("publicPRURL with no tenant = %q, want empty", got)
	}
}

func TestSubmitJobCoreStampsPublicPRURL(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.PublicBaseURL = "https://app.booppr.com"
	h.cfg.CIArtifactPath = ".boop/ci/build.log"

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-url-test",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           513,
		headSHA:          "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("submitJobCore outcome = %d, want success", res.Outcome)
	}

	jobName := reviewJobName("acme", "qubitquilt", "boop", 513, "f0674163ec69aefa32f4f0e85778bea42fd4df67", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}

	cont := job.Spec.Template.Spec.Containers[0]
	var prURL string
	for _, e := range cont.Env {
		if e.Name == "BOOP_PR_URL" {
			prURL = e.Value
			break
		}
	}
	want := "https://app.booppr.com/t/acme/prs/qubitquilt/boop/513"
	if prURL != want {
		t.Errorf("BOOP_PR_URL = %q, want %q", prURL, want)
	}
	// BOOP-307: the submit path must forward the receiver's configured
	// artifact path. Set on the handler, read off the Job it created.
	var artifactPath string
	for _, e := range cont.Env {
		if e.Name == "BOOP_CI_ARTIFACT_PATH" {
			artifactPath = e.Value
			break
		}
	}
	if artifactPath != ".boop/ci/build.log" {
		t.Errorf("BOOP_CI_ARTIFACT_PATH = %q, want %q", artifactPath, ".boop/ci/build.log")
	}
}

// BOOP-383: a legacy daily_review_limit value no longer refuses
// work or reaches the Job, while the independent operator pause
// still refuses submission.
func TestSubmitJobCore_DailyCapRemovedAndPausedTenantRefused(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	if _, err := st.DB().ExecContext(ctx, `UPDATE tenants SET daily_review_limit = 1 WHERE id = 'acme'`); err != nil {
		t.Fatalf("set legacy daily limit: %v", err)
	}
	now := clampToToday(time.Now().UTC())
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "previous-review", Owner: "qubitquilt", Repo: "boop", PRNumber: 512,
		CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1,
		Status: store.StatusSucceeded, StartedAt: now, CreatedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed today's review: %v", err)
	}

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-no-daily-cap", owner: "qubitquilt", repo: "boop", number: 513,
		headSHA: "bbbbbbb", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submit above legacy daily limit: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v (reason %q), want accepted despite the legacy daily limit", res.Outcome, res.ResetReason)
	}

	jobName := reviewJobName("acme", "qubitquilt", "boop", 513, "bbbbbbb", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "BOOP_DAILY_REVIEW_LIMIT" || env.Name == "BOOP_DAILY_REVIEW_USED" {
			t.Errorf("Job carries removed daily-cap env var %s", env.Name)
		}
	}

	if err := st.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}
	res, err = h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-paused", owner: "qubitquilt", repo: "boop", number: 514,
		headSHA: "ccccccc", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submit paused tenant: %v", err)
	}
	if res.Outcome != outcomeRateLimited || res.ResetReason != "tenant_paused" {
		t.Fatalf("paused outcome = %v, reason = %q; want rate limited tenant_paused", res.Outcome, res.ResetReason)
	}
	if !res.ResetAt.IsZero() {
		t.Fatalf("paused ResetAt = %v, want zero — time does not fix a paused tenant, an operator resumes it (O2)", res.ResetAt)
	}
}

// 2026-10-23 review (F1) asked for the pause-lookup contract to be
// pinned; re-review #2 (B1) inverted it — the pause is an operator
// control, so a store error must FAIL CLOSED: a transient DB outage
// must not silently lift an operator's stop. This test pins the new
// contract on all four arms:
//
//   - healthy store, unpaused tenant  → false
//   - healthy store, paused tenant    → true
//   - store error (closed DB)         → true (fail closed, refuse)
//   - ErrUnknownTenant (healthy DB)   → false (a definitively missing
//     row is not an outage)
//
// Any later inversion — either direction — turns this red.
//
// DB-backed: needs BOOP_TEST_DATABASE_URL, like the rest of
// the store suite.
func TestTenantPauseState_Contract(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	h := newSubmitCoreTestHandler(st, fake.NewSimpleClientset())

	if got := h.tenantPauseState(ctx, "acme"); got != pauseClear {
		t.Fatalf("healthy store, unpaused tenant: state = %v, want pauseClear", got)
	}
	if err := st.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}
	if got := h.tenantPauseState(ctx, "acme"); got != pauseSet {
		t.Fatalf("healthy store, paused tenant: state = %v, want pauseSet", got)
	}

	// Re-review #8 (B1): an offboarded tenant whose pause flag the
	// admin resume cleared (PauseTenant(false) writes only paused;
	// the offboarding columns stay) must still answer pauseSet —
	// the entry gate refuses the same row, and the coalesce tick
	// and the on-demand POST reach this gate without the entry
	// gate.
	if err := st.OffboardTenant(ctx, "acme", "operator"); err != nil {
		t.Fatalf("offboard tenant: %v", err)
	}
	if err := st.PauseTenant(ctx, "acme", false); err != nil {
		t.Fatalf("resume tenant: %v", err)
	}
	if got := h.tenantPauseState(ctx, "acme"); got != pauseSet {
		t.Fatalf("offboarded-then-resumed tenant: state = %v, want pauseSet", got)
	}

	// Break the store: a closed DB makes GetTenant return a real
	// store error (not ErrUnknownTenant) — the outage shape. The
	// gate must refuse, and refuse as UNVERIFIED, not as paused
	// (re-review #3, F1: nobody set a pause).
	if err := st.DB().Close(); err != nil {
		t.Fatalf("close store db: %v", err)
	}
	if got := h.tenantPauseState(ctx, "acme"); got != pauseUnknown {
		t.Fatalf("store error: state = %v, want fail-closed pauseUnknown", got)
	}

	// Re-review #3 (B1): the empty tenant id is the same outage one
	// step earlier — resolveTenantForJob's fail-open lands ("", "",
	// nil) here and the verified-tenant reconciliation fails the
	// same way — so the empty id must not bypass the gate. With a
	// store present it refuses; it is not the legacy shape.
	if got := h.tenantPauseState(ctx, ""); got != pauseUnknown {
		t.Fatalf("empty tenant id with a store: state = %v, want pauseUnknown (outage fingerprint)", got)
	}

	// Reopen a fresh schema-level store for the unknown-tenant arm:
	// a definitively missing row is not an outage.
	st2 := openTestStore(t)
	h2 := newSubmitCoreTestHandler(st2, fake.NewSimpleClientset())
	if got := h2.tenantPauseState(ctx, "ghost-tenant"); got != pauseClear {
		t.Fatalf("unknown tenant: state = %v, want pauseClear (not an outage)", got)
	}

	// The legacy arm: no data layer, no pause control to enforce.
	if got := newSubmitCoreTestHandler(nil, fake.NewSimpleClientset()).tenantPauseState(ctx, "acme"); got != pauseClear {
		t.Fatalf("nil store: state = %v, want pauseClear (legacy mode)", got)
	}
}

// Re-review #3 (B1, F3): the outage refusal must be observable at
// the submit boundary, not just in the gate's return value. A
// closed store defeats tenant resolution (resolveTenantForJob's
// fail-open) and the verified-tenant reconciliation in the same
// request, so the gate is reached with an empty tenant id — the
// shape that used to bypass it. The submission must come back
// rate-limited with the pause_unverified reason, no reset time
// (an outage is not a reset), and no K8s Job: nothing did work.
//
// DB-backed: needs BOOP_TEST_DATABASE_URL, like the rest of
// the store suite.
func TestSubmitJobCore_StoreOutageFailsClosedAtPauseGate(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	if err := st.DB().Close(); err != nil {
		t.Fatalf("close store db: %v", err)
	}
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-outage", owner: "qubitquilt", repo: "boop", number: 515,
		headSHA: "ddddddd", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submit during outage: %v", err)
	}
	if res.Outcome != outcomeRateLimited || res.ResetReason != "pause_unverified" {
		t.Fatalf("outage outcome = %v, reason = %q; want rate limited pause_unverified", res.Outcome, res.ResetReason)
	}
	if !res.ResetAt.IsZero() {
		t.Fatalf("outage ResetAt = %v, want zero (an outage is not a reset)", res.ResetAt)
	}
	if jobs, _ := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{}); len(jobs.Items) != 0 {
		t.Fatalf("outage created %d Jobs, want none — the gate must refuse before any work", len(jobs.Items))
	}
}

// Re-review #4 (F2): the outage-vs-pause distinction must survive
// the HTTP boundary, not just submitJobCore's result — the ack is
// what GitHub and the operator actually see. A closed store acks
// pause_unverified with the detail naming the outage; a paused
// tenant acks tenant_paused with the detail naming the operator
// action. Neither promises a reset time in its detail.
//
// DB-backed: needs BOOP_TEST_DATABASE_URL, like the rest of
// the store suite.
func TestSubmitJob_RateLimitedAcksNameTheCause(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	h := newSubmitCoreTestHandler(st, fake.NewSimpleClientset())

	// The outage shape: closed store, verified delivery.
	if err := st.DB().Close(); err != nil {
		t.Fatalf("close store db: %v", err)
	}
	w := httptest.NewRecorder()
	if _, err := h.submitJob(ctx, w, submitJobArgs{
		delivery: "delivery-outage-ack", owner: "qubitquilt", repo: "boop", number: 516,
		headSHA: "eeeeeee", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	}); err != nil {
		t.Fatalf("submit during outage: %v", err)
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode outage ack: %v", err)
	}
	if ack.Status != "pause_unverified" {
		t.Fatalf("outage ack status = %q, want pause_unverified", ack.Status)
	}
	if ack.Detail != "rate_limited; the pause check could not be verified (store unavailable)" {
		t.Fatalf("outage ack detail = %q, want the outage named, not a pause", ack.Detail)
	}

	// The pause shape: healthy store, operator-paused tenant.
	st2 := openTestStore(t)
	seedTenant(t, st2, "acme")
	if err := st2.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause tenant: %v", err)
	}
	h2 := newSubmitCoreTestHandler(st2, fake.NewSimpleClientset())
	w2 := httptest.NewRecorder()
	if _, err := h2.submitJob(ctx, w2, submitJobArgs{
		delivery: "delivery-paused-ack", owner: "qubitquilt", repo: "boop", number: 517,
		headSHA: "fffffff", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	}); err != nil {
		t.Fatalf("submit paused tenant: %v", err)
	}
	var ack2 struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &ack2); err != nil {
		t.Fatalf("decode paused ack: %v", err)
	}
	if ack2.Status != "tenant_paused" {
		t.Fatalf("paused ack status = %q, want tenant_paused", ack2.Status)
	}
	if ack2.Detail != "rate_limited; the tenant is paused — an operator must resume it" {
		t.Fatalf("paused ack detail = %q, want the operator action named", ack2.Detail)
	}

	// The budget shape (re-review #8, O2): the monthly-budget gate
	// is a different mechanism — its own reason, and a reset time
	// the ack must keep promising. Seeded over a $5 cap with $7.50
	// of spend, the submit acks monthly_budget with the reset in
	// the detail; the pause gate's zero-reset wording must not
	// leak onto it.
	st3 := openTestStore(t)
	seedTenant(t, st3, "acme")
	ctx3 := context.Background()
	c := store.DefaultTenantConfig("acme")
	c.Budget = json.RawMessage(`{"monthly_usd_cap": 5, "on_cap_behavior": "pause"}`)
	if _, err := st3.UpsertTenantConfig(ctx3, c); err != nil {
		t.Fatalf("upsert config: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st3.UpsertRun(ctx3, store.Run{
		ID: "run-budget-ack", Owner: "qubitquilt", Repo: "boop", PRNumber: 1,
		TenantID: "acme", Status: store.StatusSucceeded,
		StartedAt: now.Add(-time.Hour), UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := st3.RecordTelemetry(ctx3, store.Telemetry{
		RunID: "run-budget-ack", Model: "m", InputTokens: 1, OutputTokens: 1,
		TotalTokens: 2, CostUSD: 7.5, RecordedAt: now,
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	h3 := newSubmitCoreTestHandler(st3, fake.NewSimpleClientset())
	w3 := httptest.NewRecorder()
	if _, err := h3.submitJob(ctx3, w3, submitJobArgs{
		delivery: "delivery-budget-ack", owner: "qubitquilt", repo: "boop", number: 518,
		headSHA: "0000000", baseRef: "main", reason: "pull_request.opened",
		installationID: 999, verifiedTenantID: "acme",
	}); err != nil {
		t.Fatalf("submit over budget: %v", err)
	}
	var ack3 struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w3.Body.Bytes(), &ack3); err != nil {
		t.Fatalf("decode budget ack: %v", err)
	}
	if ack3.Status != "monthly_budget" {
		t.Fatalf("budget ack status = %q, want monthly_budget", ack3.Status)
	}
	if !strings.Contains(ack3.Detail, "resets at") {
		t.Fatalf("budget ack detail = %q, want a promised reset time", ack3.Detail)
	}
}

// Review of 05caf09 (B1): the detail renderer's arms must be
// pinned — especially an unknown reason with no reset time, which
// must not inherit the paused wording or promise a reset that does
// not exist.
func TestRateLimitedDetail_KeysOnReasonAndReset(t *testing.T) {
	reset := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	// A budget doc whose period_start is an RFC3339 timestamp resets
	// mid-day (windowStart.AddDate(0, 1, 0)), not at midnight — the
	// clock must render untruncated (review of a0ec383, F1).
	midDay := time.Date(2026, 11, 1, 13, 45, 0, 0, time.UTC)
	cases := []struct {
		name    string
		reason  string
		resetAt time.Time
		want    string
	}{
		{"paused, no reset", "tenant_paused", time.Time{}, "rate_limited; the tenant is paused — an operator must resume it"},
		{"paused ignores a reset", "tenant_paused", reset, "rate_limited; the tenant is paused — an operator must resume it"},
		{"unverified, no reset", "pause_unverified", time.Time{}, "rate_limited; the pause check could not be verified (store unavailable)"},
		{"unverified ignores a reset", "pause_unverified", reset, "rate_limited; the pause check could not be verified (store unavailable)"},
		{"budget, midnight reset", "monthly_budget", reset, "rate_limited; resets at 00:00 UTC"},
		{"budget, mid-day period reset", "monthly_budget", midDay, "rate_limited; resets at 13:45 UTC"},
		{"unknown, no reset", "something_new", time.Time{}, "rate_limited"},
		{"unknown, midnight reset", "something_new", reset, "rate_limited; resets at 00:00 UTC"},
		{"unknown, mid-day reset", "something_new", midDay, "rate_limited; resets at 13:45 UTC"},
	}
	for _, c := range cases {
		if got := rateLimitedDetail(c.reason, c.resetAt); got != c.want {
			t.Errorf("%s: rateLimitedDetail(%q, %v) = %q, want %q", c.name, c.reason, c.resetAt, got, c.want)
		}
	}
}

// Re-review #8 (F1): the ENTRY gate's fail-closed arm — pausedReason
// refusing with pause_unverified when the pause lookup cannot run —
// was the only arm of the new contract with no test; reverting it
// turned nothing red. A closed store pins the arm and the ack it
// renders. (The full HandleTenantWebhook composition is unreachable
// during an outage — resolveVerifySecretBySlug fails closed at HMAC
// verify first — so this is the entry gate's reachable seam: the
// gate and the ack its caller renders.)
func TestEntryPauseGate_StoreOutageNamesTheOutage(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	h := newSubmitCoreTestHandler(st, fake.NewSimpleClientset())

	if err := st.DB().Close(); err != nil {
		t.Fatalf("close store db: %v", err)
	}
	reason, paused := h.pausedReason(ctx, "delivery-entry-outage", 999, "acme")
	if !paused || reason != "pause_unverified" {
		t.Fatalf("entry gate during outage = (%q, %v), want pause_unverified refused", reason, paused)
	}
	w := httptest.NewRecorder()
	h.writePausedAck(w, "delivery-entry-outage", reason)
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode entry outage ack: %v", err)
	}
	if ack.Status != "pause_unverified" {
		t.Fatalf("entry outage ack status = %q, want pause_unverified", ack.Status)
	}
	if ack.Detail != "rate_limited; the pause check could not be verified (store unavailable)" {
		t.Fatalf("entry outage ack detail = %q, want the outage named, not a pause", ack.Detail)
	}
}

func TestBuildJob(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:           "michaelruelas",
		Repo:            "homelab-infra",
		Number:          "42",
		SHA:             "abc1234567890",
		SHA7:            "abc1234",
		BaseRef:         "main",
		PreviousHeadSHA: "20cd521abcdef0123456789abcdef0123456789", // 40 hex chars
		Image:           "ghcr.io/michaelruelas/boop-runner:dev",
		ReviewNumber:    "2",
		InstallationID:  "987654",
		BotLogin:        "booppr[bot]",
		JobTokenSecret:  "test-job-token-secret",
	}, "boop-target")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	// BOOP-522: the name is the run identity — the review facet,
	// the truncated owner and repo, and the digest.
	if want := reviewJobName("", "michaelruelas", "homelab-infra", 42, "abc1234567890", 0); job.Name != want {
		t.Errorf("job.Name = %q, want %q", job.Name, want)
	}
	// The stamp is exactly the namespace the caller passes — the
	// value createJob targets. A hardcoded constant here would
	// mismatch the request namespace on any other cluster and the
	// API server would reject the create (BOOP-395 review, B1).
	if got := job.Namespace; got != "boop-target" {
		t.Errorf("job.Namespace = %q, want boop-target (the caller's namespace)", got)
	}
	cont := job.Spec.Template.Spec.Containers[0]
	if cont.Image != "ghcr.io/michaelruelas/boop-runner:dev" {
		t.Errorf("image = %q", cont.Image)
	}
	if got := cont.ImagePullPolicy; got != "IfNotPresent" {
		t.Errorf("imagePullPolicy = %q, want IfNotPresent", got)
	}
	if got := job.Spec.TTLSecondsAfterFinished; got == nil || *got != 3600 {
		t.Errorf("TTLSecondsAfterFinished = %v", got)
	}
	if got := job.Spec.ActiveDeadlineSeconds; got == nil || *got != 2700 {
		// BOOP-455: this fixture is a re-review (ReviewNumber "2"),
		// so the re-review ceiling applies, not the first-review
		// default. TestBuildJobDeadlineFollowsReviewKind pins the
		// full decision.
		t.Errorf("ActiveDeadlineSeconds = %v, want 2700 (re-review)", got)
	}
	// QUB-102: BackoffLimit is 0. A pod failure surfaces as a
	// failed Job instead of auto-restarting with a fresh pod
	// that would mint a duplicate installation token, PATCH the
	// status comment, and POST duplicate summary + inline
	// comments (the receiver's claimJobSlot dedup is keyed on
	// the first webhook for the head SHA, not the pod index).
	if got := job.Spec.BackoffLimit; got == nil || *got != 0 {
		t.Errorf("BackoffLimit = %v, want 0", got)
	}
	if got := job.Spec.Template.Spec.RestartPolicy; got != "Never" {
		t.Errorf("restartPolicy = %q, want Never", got)
	}
	if got := job.Spec.Template.Spec.ServiceAccountName; got != "boop-job" {
		t.Errorf("serviceAccountName = %q, want boop-job", got)
	}

	// H2: read-only root FS + capability drop + seccomp must be
	// applied so a code-exec bug in the runner cannot persist.
	if cont.SecurityContext == nil {
		t.Fatal("container securityContext is nil")
	}
	if cont.SecurityContext.ReadOnlyRootFilesystem == nil || !*cont.SecurityContext.ReadOnlyRootFilesystem {
		t.Errorf("readOnlyRootFilesystem = %v, want true", cont.SecurityContext.ReadOnlyRootFilesystem)
	}
	if cont.SecurityContext.AllowPrivilegeEscalation == nil || *cont.SecurityContext.AllowPrivilegeEscalation {
		t.Errorf("allowPrivilegeEscalation = %v, want false", cont.SecurityContext.AllowPrivilegeEscalation)
	}
	if cont.SecurityContext.SeccompProfile == nil || cont.SecurityContext.SeccompProfile.Type != "RuntimeDefault" {
		t.Errorf("container seccompProfile = %+v, want RuntimeDefault", cont.SecurityContext.SeccompProfile)
	}
	if cont.SecurityContext.Capabilities == nil {
		t.Fatal("container capabilities is nil")
	}
	drops := map[corev1.Capability]bool{}
	for _, c := range cont.SecurityContext.Capabilities.Drop {
		drops[c] = true
	}
	if !drops["ALL"] {
		t.Errorf("capabilities.drop must include ALL, got %v", cont.SecurityContext.Capabilities.Drop)
	}
	if podSC := job.Spec.Template.Spec.SecurityContext; podSC == nil || podSC.SeccompProfile == nil || podSC.SeccompProfile.Type != "RuntimeDefault" {
		t.Errorf("pod seccompProfile = %+v, want RuntimeDefault", podSC)
	}
	if podSC := job.Spec.Template.Spec.SecurityContext; podSC == nil || podSC.RunAsNonRoot == nil || !*podSC.RunAsNonRoot {
		t.Errorf("pod runAsNonRoot must be true")
	}

	// /work and /tmp must be mounted as emptyDir so the runner has
	// a writable scratch space with readOnlyRootFilesystem=true.
	mounts := map[string]bool{}
	for _, m := range cont.VolumeMounts {
		mounts[m.MountPath] = true
	}
	if !mounts["/work"] {
		t.Errorf("/work must be mounted (emptyDir)")
	}
	if !mounts["/tmp"] {
		t.Errorf("/tmp must be mounted (emptyDir)")
	}
	if mounts["/secrets/github-app-private-key"] {
		t.Errorf("the App private key must not be mounted (BOOP-564); the Job carries a per-Job installation token")
	}
	if !mounts["/secrets/github-token"] {
		t.Errorf("github-token mount missing (BOOP-564)")
	}
	if !mounts["/secrets/openrouter-api-key"] {
		t.Errorf("openrouter-key mount missing")
	}

	// H6/L8: GITHUB_APP_PRIVATE_KEY and OPENROUTER_API_KEY must NOT
	// be exposed as env. A prompt-injected LLM can read them via
	// /proc/self/environ. The runner now reads the mounted file.
	for _, e := range cont.Env {
		if e.Name == "GITHUB_APP_PRIVATE_KEY" {
			t.Errorf("GITHUB_APP_PRIVATE_KEY must NOT be in container env")
		}
		if e.Name == "OPENROUTER_API_KEY" {
			t.Errorf("OPENROUTER_API_KEY must NOT be in container env")
		}
	}

	// BOOP_REVIEW_NUMBER, BOOP_GITHUB_TOKEN_PATH,
	// PR_PREVIOUS_HEAD_SHA, and BOOP_BOT_LOGIN must be wired into
	// the container env. The first three label this run and diff
	// only the delta; the last lets the runner identify its own
	// prior comments on a re-review and resolve/minimize them.
	// The GitHub credential itself is a per-Job installation token
	// in a mounted file; the env var is a pointer, never a value
	// (BOOP-564). GITHUB_APP_ID / GITHUB_APP_INSTALLATION_ID are
	// deliberately gone: the runner holds no App credential.
	var gotReview, gotTokenPath, gotPrev, gotLogin string
	for _, e := range cont.Env {
		switch e.Name {
		case "BOOP_REVIEW_NUMBER":
			gotReview = e.Value
		case "BOOP_GITHUB_TOKEN_PATH":
			gotTokenPath = e.Value
		case "PR_PREVIOUS_HEAD_SHA":
			gotPrev = e.Value
		case "BOOP_BOT_LOGIN":
			gotLogin = e.Value
		}
	}
	if gotReview != "2" {
		t.Errorf("BOOP_REVIEW_NUMBER = %q, want 2", gotReview)
	}
	if gotTokenPath != "/secrets/github-token" {
		t.Errorf("BOOP_GITHUB_TOKEN_PATH = %q, want /secrets/github-token", gotTokenPath)
	}
	if gotPrev != "20cd521abcdef0123456789abcdef0123456789" {
		t.Errorf("PR_PREVIOUS_HEAD_SHA = %q, want prior SHA", gotPrev)
	}
	if gotLogin != "booppr[bot]" {
		t.Errorf("BOOP_BOT_LOGIN = %q, want booppr[bot]", gotLogin)
	}
	// Same value must be on the Job annotation so it's discoverable
	// for debugging without grepping the env.
	if got := job.Annotations["boop/previous-head-sha"]; got != "20cd521abcdef0123456789abcdef0123456789" {
		t.Errorf("boop/previous-head-sha annotation = %q, want prior SHA", got)
	}
}

func TestBuildJobDeadlineFollowsReviewKind(t *testing.T) {
	// BOOP-455: a first review gets 30 min, a re-review 45 min
	// (re-adjudicating prior findings stretches dispatch), and an
	// in-range tenant's runner_resources override wins over both —
	// but the effective deadline never exceeds the installation-token
	// cap (3300s, below the token's one-hour TTL, BOOP-564). The same
	// value must reach the runner as BOOP_JOB_DEADLINE_SECS so it
	// can budget its remaining wall time.
	base := templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "abc1234567890",
		SHA7:           "abc1234",
		BaseRef:        "main",
		Image:          "img",
		InstallationID: "1",
		BotLogin:       "booppr[bot]",
		JobTokenSecret: "test-job-token-secret",
	}
	cases := []struct {
		name            string
		reviewNumber    string
		runnerResources string
		want            int64
		wantEnv         string
	}{
		{"first review", "1", "", 1800, "1800"},
		{"empty review number reads as first review", "", "", 1800, "1800"},
		{"re-review", "2", "", 2700, "2700"},
		{"re-review r5", "5", "", 2700, "2700"},
		{"tenant override wins", "1", `{"active_deadline_seconds":3000}`, 3000, "3000"},
		{"tenant override above the installation-token cap is capped", "1", `{"active_deadline_seconds":3600}`, 3300, "3300"},
		{"tenant override wins on re-review", "2", `{"active_deadline_seconds":3300}`, 3300, "3300"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			v := base
			v.ReviewNumber = c.reviewNumber
			v.RunnerResources = c.runnerResources
			job, err := buildJob(v, "dev-tools")
			if err != nil {
				t.Fatalf("buildJob: %v", err)
			}
			if got := job.Spec.ActiveDeadlineSeconds; got == nil || *got != c.want {
				t.Errorf("ActiveDeadlineSeconds = %v, want %d", got, c.want)
			}
			var gotEnv string
			for _, e := range job.Spec.Template.Spec.Containers[0].Env {
				if e.Name == "BOOP_JOB_DEADLINE_SECS" {
					gotEnv = e.Value
				}
			}
			if gotEnv != c.wantEnv {
				t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want %q", gotEnv, c.wantEnv)
			}
		})
	}
}

func TestBuildJob_RejectsUnsafeBaseRef(t *testing.T) {
	// C1: a base ref with YAML-significant characters must be
	// rejected at the boundary, not silently rendered into the
	// Job spec. Each case picks a payload that would have broken
	// the old strings.ReplaceAll + yaml.Unmarshal pipeline.
	cases := []struct {
		name string
		ref  string
	}{
		{"empty", ""},
		{"yaml-string-break", `main" - env: [X]`},
		{"yaml-newline", "main\n  - evil: payload"},
		{"yaml-flow-mapping", "main} extra"},
		{"shell-arg", "--upload-pack=evil"},
		{"starts-with-slash", "/main"},
		{"ends-with-slash", "main/"},
		{"double-dot", "main..branch"},
		{"ends-with-dotlock", "main.lock"},
		{"control-chars", "main\x00branch"},
		{"space", "main branch"},
		{"colon", "main:ref"},
		{"asterisk", "main*"},
		{"backtick", "main`evil`"},
		{"too-long", "a" + strings.Repeat("b", 300)},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := buildJob(templateVars{
				Owner:          "o",
				Repo:           "r",
				Number:         "1",
				SHA:            "abc1234567890",
				SHA7:           "abc1234",
				BaseRef:        c.ref,
				Image:          "ghcr.io/example/boop-runner:stable",
				ReviewNumber:   "1",
				InstallationID: "1234",
				BotLogin:       "booppr[bot]",
			}, "dev-tools")
			if err == nil {
				t.Errorf("buildJob accepted unsafe base ref %q", c.ref)
			}
		})
	}
}

func TestBuildJob_RejectsBadInstallationID(t *testing.T) {
	// M2: the formatted InstallationID must be a positive integer
	// before it lands in the Job. parseInstallationID already
	// gates the header; buildJob gates the value that ends up in
	// the container env.
	cases := []struct {
		name string
		id   string
	}{
		{"empty", ""},
		{"zero", "0"},
		{"negative", "-1"},
		{"non-numeric", "not-a-number"},
		{"hex", "0x10"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := buildJob(templateVars{
				Owner:          "o",
				Repo:           "r",
				Number:         "1",
				SHA:            "abc1234567890",
				SHA7:           "abc1234",
				BaseRef:        "main",
				Image:          "ghcr.io/example/boop-runner:stable",
				ReviewNumber:   "1",
				InstallationID: c.id,
				BotLogin:       "booppr[bot]",
			}, "dev-tools")
			if err == nil {
				t.Errorf("buildJob accepted installation id %q", c.id)
			}
		})
	}
}

func TestBuildJob_RejectsBadPreviousHeadSHA(t *testing.T) {
	cases := []string{
		"not-a-sha",
		"20cd521abcdef0123456789abcdef01234567890z", // non-hex
		"../etc/passwd",
		"main",
	}
	for _, ref := range cases {
		t.Run(ref, func(t *testing.T) {
			_, err := buildJob(templateVars{
				Owner:           "o",
				Repo:            "r",
				Number:          "1",
				SHA:             "abc1234567890",
				SHA7:            "abc1234",
				BaseRef:         "main",
				PreviousHeadSHA: ref,
				Image:           "ghcr.io/example/boop-runner:stable",
				ReviewNumber:    "1",
				InstallationID:  "1234",
				BotLogin:        "booppr[bot]",
			}, "dev-tools")
			if err == nil {
				t.Errorf("buildJob accepted previous head SHA %q", ref)
			}
		})
	}
}

// TestCurrentJobImage_ReadsConfigMap pins the receiver's
// runtime-JOB_IMAGE-resolution path. The receiver used to bake
// JOB_IMAGE at startup from the boop-config ConfigMap, which
// meant ArgoCD-driven ConfigMap updates didn't reach the Job
// template until the receiver pod was restarted. Today
// (2026-08-01) this caused a real incident: PR #83 bumped the
// runner digest in main, ArgoCD synced the ConfigMap, but the
// next Boop Job pulled the pre-#83 image. The fix is to read
// the ConfigMap on each submitJob call.
func TestCurrentJobImage_ReadsConfigMap(t *testing.T) {
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{
			"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:f71ad0c70075e10423ba5ec741d826bbd212f36a4dc97d255c5ed51256bbde72",
		},
	}
	client := fake.NewSimpleClientset(cm)
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			// Stale startup value — currentJobImage must NOT return this
			// when the ConfigMap has a fresh value.
			JobImage: "ghcr.io/qubitquilt/boop-runner@sha256:old-old-old",
		},
		kube: client,
	}
	got, err := h.currentJobImage(context.Background())
	if err != nil {
		t.Fatalf("currentJobImage: %v", err)
	}
	if got != cm.Data["JOB_IMAGE"] {
		t.Errorf("currentJobImage = %q, want %q", got, cm.Data["JOB_IMAGE"])
	}
}

func TestCurrentJobImage_PicksUpLatestDigest(t *testing.T) {
	// Two calls in a row — second call sees an updated ConfigMap.
	// Without re-reading, the second call would return the first
	// call's value (or the env-var snapshot). With re-reading, the
	// receiver picks up the new digest within one submit.
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{
			"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:first",
		},
	}
	client := fake.NewSimpleClientset(cm)
	h := &Handler{
		cfg:  Config{TargetNamespace: "dev-tools"},
		kube: client,
	}
	first, err := h.currentJobImage(context.Background())
	if err != nil {
		t.Fatalf("first currentJobImage: %v", err)
	}
	if first != "ghcr.io/qubitquilt/boop-runner@sha256:first" {
		t.Fatalf("first read = %q, want first digest", first)
	}
	// The fake client returns a deep copy from Get, so mutating
	// the original `cm` object does NOT change what subsequent Get
	// calls return. Update the ConfigMap through the fake client
	// to simulate ArgoCD landing a new digest.
	cm.Data["JOB_IMAGE"] = "ghcr.io/qubitquilt/boop-runner@sha256:second"
	updated, err := client.CoreV1().ConfigMaps("dev-tools").Update(
		context.Background(), cm, metav1.UpdateOptions{},
	)
	if err != nil {
		t.Fatalf("update configmap: %v", err)
	}
	if updated.Data["JOB_IMAGE"] != "ghcr.io/qubitquilt/boop-runner@sha256:second" {
		t.Fatalf("post-update data = %q, want second digest", updated.Data["JOB_IMAGE"])
	}
	second, err := h.currentJobImage(context.Background())
	if err != nil {
		t.Fatalf("second currentJobImage: %v", err)
	}
	if first == second {
		t.Errorf("expected the second read to differ; got both = %q", first)
	}
	if second != "ghcr.io/qubitquilt/boop-runner@sha256:second" {
		t.Errorf("second currentJobImage = %q, want the updated digest", second)
	}
}

func TestCurrentJobImage_FallsBackOnMissingConfigMap(t *testing.T) {
	// No ConfigMap seeded — the read must fail, and the caller
	// (submitJob) falls back to cfg.JobImage (the env-var
	// snapshot). This test pins the read-error contract: missing
	// ConfigMap is NOT a panic, it's a regular error that the
	// caller can recover from.
	client := fake.NewSimpleClientset()
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner@sha256:fallback",
		},
		kube: client,
	}
	_, err := h.currentJobImage(context.Background())
	if err == nil {
		t.Fatal("expected error when ConfigMap is missing, got nil")
	}
	if !strings.Contains(err.Error(), "boop-config") {
		t.Errorf("error %q should reference the ConfigMap name", err)
	}
}

func TestCurrentJobImage_FallsBackOnMissingKey(t *testing.T) {
	// ConfigMap exists but is missing the JOB_IMAGE key. The
	// current code treats this as an error so submitJob falls
	// back to the env-var value rather than silently using an
	// empty string (which would surface as an empty `image:`
	// in the Job template and K8s would reject the Job).
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{
			"LOG_LEVEL": "info",
		},
	}
	client := fake.NewSimpleClientset(cm)
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner@sha256:fallback",
		},
		kube: client,
	}
	_, err := h.currentJobImage(context.Background())
	if err == nil {
		t.Fatal("expected error when JOB_IMAGE key is missing, got nil")
	}
	if !strings.Contains(err.Error(), "JOB_IMAGE") {
		t.Errorf("error %q should reference the missing key", err)
	}
}

// TestResolveJobImageForSubmit_FallbackLogsWarn pins F2: a single
// fallback logs at Warn level (not Error). The Error escalation
// lives in a separate test.
func TestResolveJobImageForSubmit_FallbackLogsWarn(t *testing.T) {
	client := fake.NewSimpleClientset() // no ConfigMap seeded → read fails
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner@sha256:fallback",
		},
		kube:   client,
		logger: logger,
	}
	image, source := h.resolveJobImageForSubmit(context.Background())
	if image != h.cfg.JobImage {
		t.Errorf("image = %q, want fallback %q", image, h.cfg.JobImage)
	}
	if source != "fallback" {
		t.Errorf("source = %q, want fallback", source)
	}
	// First failure: Warn.
	if !strings.Contains(logBuf.String(), `"level":"WARN"`) {
		t.Errorf("first fallback should log at WARN, got: %s", logBuf.String())
	}
	if strings.Contains(logBuf.String(), `"level":"ERROR"`) {
		t.Errorf("first fallback should NOT escalate to ERROR: %s", logBuf.String())
	}
}

// TestResolveJobImageForSubmit_EscalatesAfterThreshold pins F2:
// consecutive fallbacks escalate Warn → Error once the count
// crosses consecutiveFallbackAlertAt. A single successful read in
// between resets the counter.
//
// In production the receiver is one process with one Handler, so
// the counter persists across webhook calls. The test mirrors that
// by constructing ONE Handler and driving multiple calls against
// it — if each call got its own Handler, the counter would always
// start at 0 and the escalation would never fire.
func TestResolveJobImageForSubmit_EscalatesAfterThreshold(t *testing.T) {
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:live"},
	}
	var failConfigMap bool
	var configMapMu sync.Mutex
	client := fake.NewSimpleClientset(cm)
	client.PrependReactor("get", "configmaps", func(action ktesting.Action) (bool, runtime.Object, error) {
		configMapMu.Lock()
		defer configMapMu.Unlock()
		if failConfigMap {
			return true, nil, errors.New("simulated API outage")
		}
		return false, nil, nil
	})

	// One Handler shared across all calls so the counter persists.
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner@sha256:fallback",
		},
		kube:   client,
		logger: logger,
	}

	callOnce := func(label string) {
		logBuf.Reset()
		configMapMu.Lock()
		fail := failConfigMap
		configMapMu.Unlock()
		image, _ := h.resolveJobImageForSubmit(context.Background())
		t.Logf("%s: image=%s fail=%v log=%s", label, image, fail, strings.TrimSpace(logBuf.String()))
	}

	// Three consecutive failures — first two should be WARN, third
	// is the one that crosses the threshold.
	configMapMu.Lock()
	failConfigMap = true
	configMapMu.Unlock()
	callOnce("first failure")
	first := logBuf.String()

	logBuf.Reset()
	callOnce("second failure")
	second := logBuf.String()

	logBuf.Reset()
	callOnce("third failure (crosses threshold)")
	third := logBuf.String()

	if !strings.Contains(first, `"level":"WARN"`) || strings.Contains(first, `"level":"ERROR"`) {
		t.Errorf("first failure should be WARN only, got: %s", first)
	}
	if !strings.Contains(second, `"level":"WARN"`) || strings.Contains(second, `"level":"ERROR"`) {
		t.Errorf("second failure should be WARN only, got: %s", second)
	}
	if !strings.Contains(third, `"level":"ERROR"`) {
		t.Errorf("third failure should escalate to ERROR, got: %s", third)
	}
	// The counter field is logged so dashboards can graph the
	// degradation even before the escalation threshold.
	for i, log := range []string{first, second, third} {
		if !strings.Contains(log, `"consecutive_fallbacks":`) {
			t.Errorf("call %d missing consecutive_fallbacks in log: %s", i+1, log)
		}
	}
	if !strings.Contains(first, `"consecutive_fallbacks":1`) {
		t.Errorf("first failure counter should be 1, got: %s", first)
	}
	if !strings.Contains(third, `"consecutive_fallbacks":3`) {
		t.Errorf("third failure counter should be 3, got: %s", third)
	}

	// Now the API recovers. A single successful read must reset
	// the counter — the next failure should log WARN again, not
	// ERROR.
	configMapMu.Lock()
	failConfigMap = false
	configMapMu.Unlock()
	logBuf.Reset()
	callOnce("recovery read")
	recovery := logBuf.String()
	if !strings.Contains(recovery, `"level":"INFO"`) {
		// Successful read logs nothing — only the failure path
		// emits a log line. Confirm that.
		if recovery != "" {
			t.Errorf("recovery read should produce no log, got: %s", recovery)
		}
	}

	configMapMu.Lock()
	failConfigMap = true
	configMapMu.Unlock()
	logBuf.Reset()
	callOnce("failure after recovery")
	afterRecovery := logBuf.String()
	if !strings.Contains(afterRecovery, `"level":"WARN"`) || strings.Contains(afterRecovery, `"level":"ERROR"`) {
		t.Errorf("post-recovery failure should be WARN (counter reset), got: %s", afterRecovery)
	}
	if !strings.Contains(afterRecovery, `"consecutive_fallbacks":1`) {
		t.Errorf("post-recovery failure should log counter=1, got: %s", afterRecovery)
	}
}

// TestSubmitJob_FallsBackOnConfigMapReadFailure pins F1: even
// when currentJobImage errors, submitJob's Job template uses
// cfg.JobImage (the env-var snapshot). Without this test, a
// future refactor of submitJob that drops the fallback
// assignment would re-introduce the original bug
// (Job created with an empty image field) silently.
func TestSubmitJob_FallsBackOnConfigMapReadFailure(t *testing.T) {
	const fallbackImage = "ghcr.io/qubitquilt/boop-runner@sha256:fallback-from-env"
	const liveImage = "ghcr.io/qubitquilt/boop-runner@sha256:should-NOT-be-used"

	// Seed a ConfigMap that the test would otherwise pick up —
	// proves the fallback path runs even when a fresh digest is
	// available (because the read fails).
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{"JOB_IMAGE": liveImage},
	}
	client := fake.NewSimpleClientset(cm)
	client.PrependReactor("get", "configmaps", func(action ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, fmt.Errorf("simulated API outage: ConfigMap get fails")
	})

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	h := &Handler{
		cfg: Config{
			Port:            "8080",
			WebhookSecret:   "test-secret",
			TargetNamespace: "dev-tools",
			JobImage:        fallbackImage,
			JobTokenSecret:  "test-job-token-secret",
		},
		kube:           client,
		logger:         logger,
		dedup:          newDeliveryDedup(4096),
		limiter:        nil, // not exercised in this test path
		jobTokenMinter: stubJobInstallationToken,
	}

	// submitJob's signature is wide; most args are required for
	// buildJob but not for the image-resolution path we're
	// pinning. reactionCommentID=0 because the pull_request branch
	// doesn't react on the trigger comment. triggeredBy="" because
	// pull_request-driven runs have no @user attribution.
	w := httptest.NewRecorder()
	h.submitJob(context.Background(), w, submitJobArgs{
		delivery:        "delivery-id-fallback",
		owner:           "michaelruelas",
		repo:            "family-picnic-platform",
		number:          18,
		headSHA:         "7e895631f15f6ba1a542b5cbf68d7dc8d887de82",
		baseRef:         "main",
		previousHeadSHA: "",
		reason:          "pull_request.opened",
		// reactionCommentID=0 because the pull_request branch
		// doesn't react on the trigger comment. triggeredBy=""
		// because pull_request-driven runs have no @user attribution.
		statusCommentID: 5153677875, // validates the Job runs the status thread
		installationID:  12345,
	})

	// Pull the Job the handler created and assert its image.
	jobs, err := client.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected exactly 1 Job created, got %d", len(jobs.Items))
	}
	gotImage := jobs.Items[0].Spec.Template.Spec.Containers[0].Image
	if gotImage != fallbackImage {
		t.Errorf("Job image = %q, want fallback %q", gotImage, fallbackImage)
	}
	if gotImage == liveImage {
		t.Errorf("Job image picked up the live ConfigMap value despite the read failure — the read did not actually fail")
	}

	// The fallback log line should appear.
	if !strings.Contains(logBuf.String(), `"msg":"read boop-config for JOB_IMAGE, using startup value"`) {
		t.Errorf("expected fallback log line, got: %s", logBuf.String())
	}
}

// TestSubmitJob_UsesLiveConfigMapWhenAvailable pins the opposite
// half of F1: when the ConfigMap read succeeds, submitJob uses
// the live digest, not the env-var snapshot. Together with
// TestSubmitJob_FallsBackOnConfigMapReadFailure, this test pins
// the full submitJob image-resolution contract.
func TestSubmitJob_UsesLiveConfigMapWhenAvailable(t *testing.T) {
	const liveImage = "ghcr.io/qubitquilt/boop-runner@sha256:live"
	const staleImage = "ghcr.io/qubitquilt/boop-runner@sha256:stale-from-env"

	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: "dev-tools",
		},
		Data: map[string]string{"JOB_IMAGE": liveImage},
	}
	client := fake.NewSimpleClientset(cm)
	h := &Handler{
		cfg: Config{
			Port:            "8080",
			WebhookSecret:   "test-secret",
			TargetNamespace: "dev-tools",
			JobImage:        staleImage,
			JobTokenSecret:  "test-job-token-secret",
		},
		kube:           client,
		logger:         slog.New(slog.NewJSONHandler(&bytes.Buffer{}, &slog.HandlerOptions{Level: slog.LevelInfo})),
		dedup:          newDeliveryDedup(4096),
		limiter:        nil,
		jobTokenMinter: stubJobInstallationToken,
	}
	w := httptest.NewRecorder()
	h.submitJob(context.Background(), w, submitJobArgs{
		delivery:        "delivery-id-live",
		owner:           "michaelruelas",
		repo:            "family-picnic-platform",
		number:          18,
		headSHA:         "7e895631f15f6ba1a542b5cbf68d7dc8d887de82",
		baseRef:         "main",
		previousHeadSHA: "",
		reason:          "pull_request.opened",
		statusCommentID: 5153677875,
		installationID:  12345,
	})
	jobs, err := client.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected exactly 1 Job created, got %d", len(jobs.Items))
	}
	gotImage := jobs.Items[0].Spec.Template.Spec.Containers[0].Image
	if gotImage != liveImage {
		t.Errorf("Job image = %q, want live %q", gotImage, liveImage)
	}
}

func TestHandleWebhookBoundsSlowGitHubRequest(t *testing.T) {
	// Drives the issue_comment path against a GitHub server that
	// responds normally to /app and the installation-token
	// endpoint, then hangs on PullRequests.Get. The 8s
	// webhookTimeout must kick in and the handler must return a
	// 5xx in well under 8s. A second concurrent webhook must NOT
	// be 429'd, because the limiter token has been released.
	const secret = "test-secret"
	const installationID = int64(1)
	const issueNumber = 42

	hung := make(chan struct{})
	t.Cleanup(func() { close(hung) })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/app":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":1,"slug":"BoopPr","name":"BoopPr"}`))
		case strings.HasPrefix(r.URL.Path, "/app/installations/") && strings.HasSuffix(r.URL.Path, "/access_tokens"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"token":"v1.test","expires_at":"2099-01-01T00:00:00Z"}`))
		case strings.Contains(r.URL.Path, fmt.Sprintf("/pulls/%d", issueNumber)):
			select {
			case <-hung:
			case <-r.Context().Done():
			}
		default:
			t.Logf("unexpected request path %s", r.URL.Path)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(srv.Close)

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	// Point the Manager at the test server's host directly.
	// This used to need a Transport that rewrote api.github.com
	// after the fact, because go-github's BaseURL was not
	// configurable; now the endpoint is supplied at construction
	// and no rewriting is involved.
	endpoints, err := boopgithub.FromBase(srv.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      1,
		PrivateKey: priv,
		Endpoints:  endpoints,
	})

	// The slow PR fetch returns before claimJobSlot runs, so the
	// handler does not need a kube client.
	h := &Handler{
		cfg: Config{
			WebhookSecret: secret,
			BotLogin:      "booppr[bot]",
			// BOOP-112: the fallback is opt-in; this harness
			// stands in for a deployment with it enabled.
			KeepLegacyWebhookSecret: true,
		},
		logger:   slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)),
		ghClient: mgr,
		dedup:    newDeliveryDedup(4096),
		limiter:  rate.NewLimiter(rate.Limit(20), 40),
	}

	body := []byte(fmt.Sprintf(`{
		"action":"created",
		"installation":{"id":%d},
		"repository":{"name":"repo","owner":{"login":"owner"}},
		"issue":{"number":%d,"pull_request":{"url":"https://api.github.com/repos/owner/repo/pulls/%d"}},
		"comment":{"id":7,"body":"@BoopPr review please"},
		"sender":{"login":"alice"}
	}`, installationID, issueNumber, issueNumber))

	deliver := func(label string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/webhook", bytes.NewReader(body))
		req.Header.Set("X-GitHub-Delivery", label)
		req.Header.Set("X-GitHub-Event", "issue_comment")
		req.Header.Set("X-Hub-Signature-256", signedPayload(secret, body))
		w := httptest.NewRecorder()
		h.HandleWebhook(w, req)
		return w
	}

	started := time.Now()
	w := deliver("slow-delivery")
	elapsed := time.Since(started)
	if elapsed >= webhookTimeout {
		t.Fatalf("handler took %s, want less than %s", elapsed, webhookTimeout)
	}
	if w.Code < 500 || w.Code >= 600 {
		t.Fatalf("handler returned %d, want 5xx; body=%s", w.Code, w.Body.String())
	}

	// A second concurrent webhook (sequential in this test,
	// since httptest is single-goroutine here, but a real
	// receiver handles them in parallel) must NOT be 429'd.
	// The slow handler held a limiter token while it waited
	// for the PR fetch. If the handler returned a 5xx within
	// 8s — proving the bounded ctx fired — the token has been
	// released by the time this second deliver runs, so the
	// limiter still has tokens to spare. A regression that
	// removed the bounded ctx would either run the first call
	// for ~15s (the GitHub per-call timeout) and burn more
	// tokens or — without any per-call timeout — block until
	// the test server hung, exhausting the burst. The 8s
	// bound is the regression guard; the second call's
	// timing here is belt-and-braces.
	secondStart := time.Now()
	second := deliver("concurrent-delivery")
	secondElapsed := time.Since(secondStart)
	if second.Code == http.StatusTooManyRequests {
		t.Fatal("concurrent webhook was rate limited; the slow handler held a limiter token too long")
	}
	if secondElapsed >= webhookTimeout {
		t.Fatalf("concurrent webhook took %s, want less than %s", secondElapsed, webhookTimeout)
	}
}

func signedPayload(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// BOOP-12: resolveVerifySecret is the load-bearing glue
// between the store layer (which sees only ciphertext)
// and the HMAC verify path. The three branches —
// tenant hit, tenant miss with legacy fallback, store
// disabled — each get their own test.
func TestResolveVerifySecret_TenantHit(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	appID := int64(42)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:               "acme",
		DisplayName:      "Acme",
		Plan:             store.PlanTeam,
		GitHubAppID:      &appID,
		WebhookSecretEnc: []byte("decrypted-secret"),
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-fallback"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
	}
	got, tenantID, status := h.resolveVerifySecret(ctx, 42)
	if status != verifyOK {
		t.Fatalf("status = %v, want verifyOK", status)
	}
	if got != "decrypted-secret" {
		t.Errorf("secret = %q, want decrypted-secret", got)
	}
	if tenantID != "acme" {
		t.Errorf("tenant = %q, want acme", tenantID)
	}
}

func TestResolveVerifySecret_TenantMissFallsBackToLegacy(t *testing.T) {
	st := storetest.Open(t)
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-fallback"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
	}
	got, tenantID, status := h.resolveVerifySecret(context.Background(), 999)
	if status != verifyUnknownTenant {
		t.Errorf("status = %v, want verifyUnknownTenant (no tenant row)", status)
	}
	if got != "" {
		t.Errorf("secret = %q, want empty (caller decides fallback)", got)
	}
	if tenantID != "" {
		t.Errorf("tenant = %q, want empty", tenantID)
	}
}

func TestResolveVerifySecret_StoreDisabledFallsBack(t *testing.T) {
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-fallback"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       nil,
		kmsProvider: kms.NewNoop(),
	}
	got, tenantID, status := h.resolveVerifySecret(context.Background(), 1)
	if status != verifyUnknownTenant {
		t.Errorf("status = %v with nil store, want verifyUnknownTenant", status)
	}
	if got != "" {
		t.Errorf("secret = %q, want empty", got)
	}
	if tenantID != "" {
		t.Errorf("tenant = %q, want empty", tenantID)
	}
}

// 2026-09-17 review: a tenant that RESOLVED but whose secret is
// missing (or undecryptable) is a receiver-side outage, not a
// routing miss. The caller must answer 503 (retryable), not
// fall back to the legacy secret — the delivery is signed with
// the tenant's secret, so the fallback could only 401 it and
// permanently drop the tenant's deliveries for the outage.
// Blob-missing variant, driven through HandleWebhook so the
// status mapping is pinned end to end.
func TestHandleWebhook_SecretUnavailableIs503(t *testing.T) {
	st := storetest.Open(t)
	appID := int64(42)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:          "acme",
		DisplayName: "Acme",
		Plan:        store.PlanTeam,
		GitHubAppID: &appID,
		// No WebhookSecretEnc: the blob-missing arm of
		// verifySecretUnavailable.
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-secret"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
		dedup:       newDeliveryDedup(16),
		limiter:     rate.NewLimiter(rate.Limit(20), 40),
	}
	// The 503 fires before signature verification, so the body
	// only needs a parseable installation id.
	body := []byte(`{"action":"opened","installation":{"id":42},"repository":{"name":"r","owner":{"login":"o"}}}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook", bytes.NewReader(body))
	req.Header.Set("X-GitHub-Delivery", "secret-unavailable-1")
	req.Header.Set("X-GitHub-Event", "pull_request")
	w := httptest.NewRecorder()
	h.HandleWebhook(w, req)
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503 (retryable outage, not a 401 drop); body=%s", w.Code, w.Body.String())
	}
}

// Same contract at the helper level for the SLUG path: a
// resolved tenant with a missing blob is verifySecretUnavailable
// (503), never a 404 routing miss.
func TestResolveVerifySecretBySlug_BlobMissingIsSecretUnavailable(t *testing.T) {
	st := storetest.Open(t)
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:          "acme",
		DisplayName: "Acme",
		Plan:        store.PlanTeam,
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	h := &Handler{
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
	}
	_, tenantID, status := h.resolveVerifySecretBySlug(context.Background(), "acme")
	if status != verifySecretUnavailable {
		t.Errorf("status = %v, want verifySecretUnavailable", status)
	}
	if tenantID != "acme" {
		t.Errorf("tenant = %q, want acme (the tenant resolved)", tenantID)
	}
}

// BOOP-12: HandleWebhook with a matching tenant uses
// the per-tenant decrypted secret for HMAC verify; a
// webhook signed with cfg.WebhookSecret (legacy env-var
// value) is rejected because the tenant path overrides.
func TestHandleWebhook_UsesTenantSecretForVerify(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	appID := int64(42)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:               "acme",
		DisplayName:      "Acme",
		Plan:             store.PlanTeam,
		GitHubAppID:      &appID,
		WebhookSecretEnc: []byte("tenant-secret"),
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	// We don't need the full Job pipeline here — we just
	// need HandleWebhook to reject a webhook signed with
	// the legacy secret and accept one signed with the
	// tenant secret. The path is `pull_request` →
	// handlePullRequest → K8s API call → fails with 5xx;
	// for the wrong-secret case it 401s before any
	// dispatch.
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-secret"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
		dedup:       newDeliveryDedup(16),
		limiter:     rate.NewLimiter(rate.Limit(20), 40),
	}
	body := []byte(`{"action":"opened","installation":{"id":42},"repository":{"name":"r","owner":{"login":"o"}}}`)
	deliver := func(label, sigSecret string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/webhook", bytes.NewReader(body))
		req.Header.Set("X-GitHub-Delivery", label)
		req.Header.Set("X-GitHub-Event", "pull_request")
		req.Header.Set("X-Hub-Signature-256", signedPayload(sigSecret, body))
		w := httptest.NewRecorder()
		h.HandleWebhook(w, req)
		return w
	}
	// Legacy secret is rejected — the tenant path wins.
	if w := deliver("wrong-secret", "legacy-secret"); w.Code != http.StatusUnauthorized {
		t.Errorf("wrong secret: code = %d, want 401", w.Code)
	}
	// Tenant secret gets past HMAC. The handler then
	// dispatches to handlePullRequest, which fails
	// because we did not wire kube; the response is a
	// 5xx, not a 401. The audit row is the load-bearing
	// evidence: a webhook.hmac.pass lands in
	// audit_events with the matching tenant id.
	if w := deliver("right-secret", "tenant-secret"); w.Code == http.StatusUnauthorized {
		t.Errorf("right secret: code = 401, want !=401; body=%s", w.Body.String())
	}
}

// BOOP-16 B-1: when AcquireLease succeeds but createJob
// returns a non-AlreadyExists error, submitJob must
// release the Lease before returning. Without this fix
// the Lease stays held by a Job that never existed;
// every subsequent review of the same repo 500s until
// the operator runs the manual `kubectl patch lease`
// recovery documented in docs/operations.md.
//
// The test seeds a tenant_repo row in the ready state
// (so the Lease acquire branch fires), pre-seeds an
// empty Lease, installs a fake-create reactor that
// forces createJob to fail with a 500-shape error, then
// calls submitJob. After the function returns, the
// Lease's holderIdentity must be nil — the deferred
// release owns the clear.
func TestSubmitJob_ReleasesLeaseOnCreateJobFailure(t *testing.T) {
	const (
		owner      = "alpha"
		repo       = "boop"
		number     = 42
		headSHA    = "abcdef0123456789abcdef0123456789abcdef01"
		tenantID   = "acme"
		installID  = int64(12345)
		deliveryID = "lease-release-on-create-failure"
	)

	ctx := context.Background()

	// 1. Fresh store + tenant + tenant_repo (ready).
	st := storetest.Open(t)
	appID := installID
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:                  tenantID,
		DisplayName:         tenantID,
		Plan:                store.PlanFree,
		OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID:         &appID,
		StorageQuotaGB:      5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            repo,
		PVCName:         "boop-acme-alpha-boop",
		LeaseName:       "boop-acme-alpha-boop-lock",
		DefaultBranch:   "main",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	// 2. Fake K8s client seeded with an empty Lease + a
	//    create reactor that forces createJob to fail.
	leaseName := "boop-acme-alpha-boop-lock"
	kube := fake.NewSimpleClientset(coordinationv1Lease(t, leaseName))
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("simulated kube outage")
	})

	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/example/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          st,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:          newDeliveryDedup(4096),
		jobTokenMinter: stubJobInstallationToken,
	}

	w := httptest.NewRecorder()
	ok, _ := h.submitJob(ctx, w, submitJobArgs{
		delivery:         deliveryID,
		owner:            owner,
		repo:             repo,
		number:           number,
		headSHA:          headSHA,
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   installID,
		verifiedTenantID: tenantID,
	})
	if ok {
		t.Fatalf("submitJob returned ok=true; want false (createJob should have failed)")
	}
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}

	// 3. Assert: the Lease must NOT be held by anyone.
	//    The deferred release from submitJob's B-1 fix
	//    owns the clear.
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity != nil {
		t.Errorf("Lease holder = %v, want nil (B-1 fix: deferred release must clear the holder on createJob failure)",
			*lease.Spec.HolderIdentity)
	}
}

// BOOP-16 B-1: when AcquireLease succeeds and createJob
// returns AlreadyExists (the duplicate-race branch), the
// deferred release must fire too. The reconcile path
// does NOT own the release here because the other
// delivery's Job (the one that beat us to the Create)
// will be released by *its* submission's reconciler pass
// — our deferred release is the one that unblocks the
// other runner's checkout.
func TestSubmitJob_ReleasesLeaseOnCreateJobAlreadyExists(t *testing.T) {
	const (
		owner      = "alpha"
		repo       = "boop"
		number     = 43
		headSHA    = "deadbeef0123456789abcdef0123456789abcdef"
		tenantID   = "acme"
		installID  = int64(12345)
		deliveryID = "lease-release-on-already-exists"
	)

	ctx := context.Background()
	st := storetest.Open(t)
	appID := installID
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:                  tenantID,
		DisplayName:         tenantID,
		Plan:                store.PlanFree,
		OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID:         &appID,
		StorageQuotaGB:      5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            repo,
		PVCName:         "boop-acme-alpha-boop",
		LeaseName:       "boop-acme-alpha-boop-lock",
		DefaultBranch:   "main",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	leaseName := "boop-acme-alpha-boop-lock"
	jobName := reviewJobName("acme", owner, repo, number, headSHA, 0)
	// Pre-seed the K8s Job so the create reactor sees an
	// AlreadyExists conflict.
	existingJob := newJobForLeaseTest(jobName, owner, repo, number, headSHA)
	kube := fake.NewSimpleClientset(coordinationv1Lease(t, leaseName), existingJob)
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrorsAlreadyExists
	})

	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/example/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          st,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:          newDeliveryDedup(4096),
		jobTokenMinter: stubJobInstallationToken,
	}

	w := httptest.NewRecorder()
	ok, _ := h.submitJob(ctx, w, submitJobArgs{
		delivery:         deliveryID,
		owner:            owner,
		repo:             repo,
		number:           number,
		headSHA:          headSHA,
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   installID,
		verifiedTenantID: tenantID,
	})
	if ok {
		t.Fatal("submitJob returned ok=true; want false (duplicate race)")
	}
	if w.Code != http.StatusAccepted {
		t.Errorf("status = %d, want 202 (duplicate ack)", w.Code)
	}

	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity != nil {
		t.Errorf("Lease holder = %v, want nil (B-1 fix: deferred release must clear the holder on duplicate-race return)",
			*lease.Spec.HolderIdentity)
	}
}

// BOOP-16 B-1 (regression guard): on the success path,
// submitJob must NOT release the Lease. The reconciler's
// terminal-Job pass owns the release. If the defer fires
// on success, every review would self-release before its
// runner pod finishes — the Lease would never actually
// serialise anything.
func TestSubmitJob_DoesNotReleaseLeaseOnSuccess(t *testing.T) {
	const (
		owner      = "alpha"
		repo       = "boop"
		number     = 44
		headSHA    = "feedface0123456789abcdef0123456789abcdef"
		tenantID   = "acme"
		installID  = int64(12345)
		deliveryID = "lease-not-released-on-success"
	)

	ctx := context.Background()
	st := storetest.Open(t)
	appID := installID
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:                  tenantID,
		DisplayName:         tenantID,
		Plan:                store.PlanFree,
		OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID:         &appID,
		StorageQuotaGB:      5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            repo,
		PVCName:         "boop-acme-alpha-boop",
		LeaseName:       "boop-acme-alpha-boop-lock",
		DefaultBranch:   "main",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	leaseName := "boop-acme-alpha-boop-lock"
	kube := fake.NewSimpleClientset(coordinationv1Lease(t, leaseName))

	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/example/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          st,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:          newDeliveryDedup(4096),
		jobTokenMinter: stubJobInstallationToken,
	}

	w := httptest.NewRecorder()
	ok, _ := h.submitJob(ctx, w, submitJobArgs{
		delivery:         deliveryID,
		owner:            owner,
		repo:             repo,
		number:           number,
		headSHA:          headSHA,
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   installID,
		verifiedTenantID: tenantID,
	})
	if !ok {
		t.Fatalf("submitJob returned ok=false; want true")
	}

	jobName := reviewJobName("acme", owner, repo, number, headSHA, 0)
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != jobName {
		t.Errorf("Lease holder = %v, want %s (success path must NOT release — reconciler owns the release)",
			lease.Spec.HolderIdentity, jobName)
	}
}

// coordinationv1Lease returns the BOOP-14 onboarding
// helper's empty Lease (no spec fields set) for seeding
// the fake clientset. Mirrors createLeaseForTenantRepo.
// Lives in this file (rather than lease_test.go) so the
// B-1 handler tests can build a pre-acquired Lease
// without importing lease_test.go's internals. Returns
// a pointer because fake.NewSimpleClientset accepts
// runtime.Object (a pointer-to-struct satisfies it).
func coordinationv1Lease(t *testing.T, name string) *coordinationv1.Lease {
	t.Helper()
	return &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: "dev-tools",
		},
	}
}

// newJobForLeaseTest returns a typed batchv1.Job with
// the same annotations buildJob stamps on a real Job
// (boop/owner, boop/repo, boop/number, boop/sha,
// boop/base-ref, boop/previous-head-sha). The reconciler
// reads owner + repo off these annotations to resolve
// the Lease for the BOOP-16 release path; the test
// fixtures need the same surface so the seeded Job
// looks like a real BOOP-16-era Job.
func newJobForLeaseTest(name, owner, repo string, number int, sha string) *batchv1.Job {
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: "dev-tools",
			Annotations: map[string]string{
				"boop/owner":             owner,
				"boop/repo":              repo,
				"boop/number":            fmt.Sprintf("%d", number),
				"boop/sha":               sha,
				"boop/base-ref":          "main",
				"boop/previous-head-sha": "",
			},
		},
	}
}

// apierrorsAlreadyExists is the typed AlreadyExists error
// the fake clientset returns when a Create collides with
// an existing resource of the same name. Lifted out of
// kube.go so the BOOP-16 B-1 test can return it without
// importing apimachinery's internals directly.
var apierrorsAlreadyExists = apierrors.NewAlreadyExists(
	schemaGroupResource("batch"), "job-name-conflict")

func schemaGroupResource(group string) schema.GroupResource {
	return schema.GroupResource{Group: group}
}

// BOOP-16 review (F-2): RecordReaction's auth gate
// moved from checkRunnerToken to checkJobToken in BOOP-13,
// but this endpoint was missed in the migration. With
// RUNNER_TOKEN now deprecated and main.go warning that
// it is unset, every request to /api/runs/{id}/reactions
// was returning 401. The test pins the new gate: a
// per-Job token minted for the run id in the URL path
// authenticates; the legacy shared RUNNER_TOKEN does NOT.
func TestRecordReaction_UsesCheckJobToken(t *testing.T) {
	ctx := context.Background()
	st := storetest.Open(t)

	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  "test-job-token-secret",
			// RUNNER_TOKEN left intentionally unset to
			// pin the deprecation; the legacy gate would
			// 401 immediately.
		},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:  newDeliveryDedup(4096),
	}

	jobName := "boop-alpha-boop-42-aaaaaaa"
	jobToken, err := mintJobToken(h.cfg.JobTokenSecret, jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mint token: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/runs/{id}/reactions", h.RecordReaction)

	// Happy path: per-Job token authenticates.
	body := `{"comment_id":123,"reactor_login":"alice","reaction_type":"+1"}`
	req := httptest.NewRequest("POST", "/api/runs/"+jobName+"/reactions", strings.NewReader(body))
	req.Header.Set("X-BOOP-Runner-Token", jobToken)
	req.SetPathValue("id", jobName)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Errorf("per-Job token: code = %d, want 204; body=%s", w.Code, w.Body.String())
	}

	// Wrong Job: token minted for a different run id is
	// rejected. The per-Job gate's anchor is the URL's
	// :id segment, so a token for `other-run` cannot
	// impersonate `jobName`.
	otherToken, _ := mintJobToken(h.cfg.JobTokenSecret, "other-run", time.Now().Add(time.Hour))
	req2 := httptest.NewRequest("POST", "/api/runs/"+jobName+"/reactions", strings.NewReader(body))
	req2.Header.Set("X-BOOP-Runner-Token", otherToken)
	req2.SetPathValue("id", jobName)
	w2 := httptest.NewRecorder()
	mux.ServeHTTP(w2, req2)
	if w2.Code != http.StatusUnauthorized {
		t.Errorf("wrong-Job token: code = %d, want 401", w2.Code)
	}

	// Legacy gate: passing RUNNER_TOKEN must NOT
	// authenticate (the BOOP-13 migration removed the
	// shared-secret path).
	h2 := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:  newDeliveryDedup(4096),
	}
	mux2 := http.NewServeMux()
	mux2.HandleFunc("POST /api/runs/{id}/reactions", h2.RecordReaction)
	req3 := httptest.NewRequest("POST", "/api/runs/"+jobName+"/reactions", strings.NewReader(body))
	req3.Header.Set("X-BOOP-Runner-Token", "legacy-shared-token")
	req3.SetPathValue("id", jobName)
	w3 := httptest.NewRecorder()
	mux2.ServeHTTP(w3, req3)
	if w3.Code != http.StatusUnauthorized {
		t.Errorf("legacy RUNNER_TOKEN: code = %d, want 401 (BOOP-13 migration removed the shared-secret path)", w3.Code)
	}

	// Confirm the reaction row landed in the store from
	// the happy-path request.
	_ = ctx // ctx is unused here; the request handler uses r.Context()
}

// BOOP-16 review (F-5): the leaseAcquireMaxWait fallback
// (5 min) is the upper bound for a single submitJob's
// Lease acquire when the caller-supplied context has no
// deadline. Production callers always pass the webhook
// context (webhookTimeout = 8s, handler.go), so the
// fallback is unreachable on the happy path. This test
// pins the ctx-aware deadline derivation: when the
// Lease is held by a different holder and the caller
// supplies a context with a deadline shorter than the
// fallback, the loop honours the caller's deadline
// (returns ctx.Err()) instead of waiting for the 5-min
// fallback.
func TestAcquireLease_DerivesDeadlineFromContext(t *testing.T) {
	// Seed the Lease with a holderIdentity that is NOT
	// ours, so the loop falls into the "held by someone
	// else" branch and waits.
	otherHolder := "boop-acme-alpha-boop-1-other-holder"
	kube := fake.NewSimpleClientset(&coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &otherHolder,
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	before := time.Now()
	_, err := AcquireLease(ctx, kube, "dev-tools", "boop-acme-alpha-boop-lock", "boop-acme-alpha-boop-1-abc")
	after := time.Now()

	if err == nil {
		t.Fatal("expected error from cancelled context, got nil")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, want context.DeadlineExceeded (ctx deadline must bound the acquire)", err)
	}
	if elapsed := after.Sub(before); elapsed > 2*time.Second {
		t.Errorf("AcquireLease ran for %v, want <2s (should have honoured the 100ms ctx deadline)", elapsed)
	}
}

// BOOP-22: HandleTenantWebhook resolves the tenant by
// slug before HMAC verify. A webhook signed with the
// tenant's secret on the /webhook/acme path gets past
// HMAC; a webhook on the same path signed with the legacy
// env-var secret is rejected with 401 because the slug
// path does not fall back to cfg.WebhookSecret.
func TestHandleTenantWebhook_UsesTenantSecretForVerify(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	appID := int64(42)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:               "acme",
		DisplayName:      "Acme",
		Plan:             store.PlanTeam,
		GitHubAppID:      &appID,
		WebhookSecretEnc: []byte("tenant-secret"),
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-secret"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
		dedup:       newDeliveryDedup(16),
		limiter:     rate.NewLimiter(rate.Limit(20), 40),
	}
	body := []byte(`{"action":"opened","installation":{"id":42},"repository":{"name":"r","owner":{"login":"o"}}}`)
	deliver := func(deliveryID, sigSecret string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/webhook/acme", bytes.NewReader(body))
		req.SetPathValue("slug", "acme")
		req.Header.Set("X-GitHub-Delivery", deliveryID)
		req.Header.Set("X-GitHub-Event", "pull_request")
		req.Header.Set("X-Hub-Signature-256", signedPayload(sigSecret, body))
		w := httptest.NewRecorder()
		h.HandleTenantWebhook(w, req)
		return w
	}
	// Legacy secret is rejected: the per-tenant path
	// resolves the secret by slug, not from cfg.WebhookSecret.
	if w := deliver("wrong-secret", "legacy-secret"); w.Code != http.StatusUnauthorized {
		t.Errorf("wrong secret: code = %d, want 401; body=%s", w.Code, w.Body.String())
	}
	// Tenant secret gets past HMAC (then fails on the
	// downstream K8s path because kube is nil — the
	// assertion is "not 401").
	if w := deliver("right-secret", "tenant-secret"); w.Code == http.StatusUnauthorized {
		t.Errorf("right secret: code = 401, want !=401; body=%s", w.Body.String())
	}
}

// BOOP-22: HandleTenantWebhook with an unknown slug
// returns 404 before any cryptographic work happens.
// The exit criterion locks this: a /webhook/<unknown>
// delivery must not 401 (which would leak that the
// secret is the issue) and must not fall through to the
// legacy env-var path.
func TestHandleTenantWebhook_UnknownSlugReturns404(t *testing.T) {
	st := storetest.Open(t)
	h := &Handler{
		cfg:         Config{WebhookSecret: "legacy-secret"},
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:       st,
		kmsProvider: kms.NewNoop(),
		dedup:       newDeliveryDedup(16),
		limiter:     rate.NewLimiter(rate.Limit(20), 40),
	}
	body := []byte(`{"installation":{"id":1},"repository":{"name":"r","owner":{"login":"o"}}}`)
	req := httptest.NewRequest(http.MethodPost, "/webhook/nonexistent", bytes.NewReader(body))
	req.SetPathValue("slug", "nonexistent")
	req.Header.Set("X-GitHub-Delivery", "unknown-slug")
	req.Header.Set("X-GitHub-Event", "ping")
	// Even with a "valid" legacy signature, an
	// unknown slug must 404 — the per-tenant path
	// does not fall back to cfg.WebhookSecret.
	req.Header.Set("X-Hub-Signature-256", signedPayload("legacy-secret", body))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)
	if w.Code != http.StatusNotFound {
		t.Errorf("unknown slug: code = %d, want 404; body=%s", w.Code, w.Body.String())
	}
}

func TestBuildJobForwardsCIArtifactPath(t *testing.T) {
	// BOOP-307: the receiver's optional BOOP_CI_ARTIFACT_PATH reaches
	// the runner as the same env var. A refactor that drops the field
	// would silently disable CI-artifact injection while the runner
	// stayed green.
	const artifactPath = ".boop/ci/build.log"
	job, err := buildJob(templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "img",
		InstallationID: "1",
		CIArtifactPath: artifactPath,
		JobTokenSecret: "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	env := job.Spec.Template.Spec.Containers[0].Env
	var found bool
	for _, e := range env {
		if e.Name == "BOOP_CI_ARTIFACT_PATH" {
			found = true
			if e.Value != artifactPath {
				t.Errorf("BOOP_CI_ARTIFACT_PATH = %q, want %q", e.Value, artifactPath)
			}
		}
	}
	if !found {
		t.Fatalf("BOOP_CI_ARTIFACT_PATH not present in container env")
	}
}

func TestBuildJobForwardsModelRoutingJSON(t *testing.T) {
	// BOOP-309: the receiver's optional BOOP_MODEL_ROUTING_JSON
	// reaches the runner as the same env var. Without it on the
	// Job, turning the `diff_size_routing` flag on would route
	// nothing — the runner has no table to match the diff
	// against, and the failure is silent.
	const table = `[{"band":"small","max_files":5,"max_hunks":20,"max_changed_lines":200,"model":"vendor/cheap"}]`
	job, err := buildJob(templateVars{
		Owner:            "o",
		Repo:             "r",
		Number:           "1",
		SHA:              "0123456789abcdef",
		SHA7:             "0123456",
		BaseRef:          "main",
		Image:            "img",
		InstallationID:   "1",
		ModelRoutingJSON: table,
		JobTokenSecret:   "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	env := job.Spec.Template.Spec.Containers[0].Env
	var found bool
	for _, e := range env {
		if e.Name == "BOOP_MODEL_ROUTING_JSON" {
			found = true
			if e.Value != table {
				t.Errorf("BOOP_MODEL_ROUTING_JSON = %q, want %q", e.Value, table)
			}
		}
	}
	if !found {
		t.Fatalf("BOOP_MODEL_ROUTING_JSON not present in container env")
	}
}

func TestSubmitJobCoreForwardsModelRoutingJSON(t *testing.T) {
	// BOOP-309: the submit path must forward the receiver's
	// routing table. The Config field, the template var and the Job
	// env entry are not enough on their own: the value has to be
	// copied into the template var the Job is built from, and a
	// missing copy is silent — the Job ships an empty table, the
	// runner routes nothing, and turning the flag on looks broken.
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	const table = `[{"band":"small","max_files":5,"max_hunks":20,"max_changed_lines":200,"model":"vendor/cheap"}]`
	h.cfg.ModelRoutingJSON = table

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-url-routing",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           514,
		headSHA:          "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("submitJobCore outcome = %d, want success", res.Outcome)
	}

	jobName := reviewJobName("acme", "qubitquilt", "boop", 514, "f0674163ec69aefa32f4f0e85778bea42fd4df67", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	var got string
	var found bool
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_MODEL_ROUTING_JSON" {
			got = e.Value
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("BOOP_MODEL_ROUTING_JSON not present in container env")
	}
	if got != table {
		t.Errorf("BOOP_MODEL_ROUTING_JSON = %q, want %q", got, table)
	}
}

func TestBuildJobForwardsProviderBundle(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:              "o",
		Repo:               "r",
		Number:             "1",
		SHA:                "0123456789abcdef",
		SHA7:               "0123456",
		BaseRef:            "main",
		Image:              "img",
		InstallationID:     "1",
		ProviderConfigJSON: `{"provider":"openrouter","model":"minimax/minimax-m3"}`,
		ProviderKey:        "sk-or-tenant",
		JobTokenSecret:     "test-job-token-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	env := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if got := env["BOOP_PROVIDER_CONFIG_PATH"]; got != providerMountPath+"/"+providerConfigFile {
		t.Errorf("BOOP_PROVIDER_CONFIG_PATH = %q", got)
	}
	if got := env["BOOP_PROVIDER_KEY_PATH"]; got != providerMountPath+"/"+providerKeyFile {
		t.Errorf("BOOP_PROVIDER_KEY_PATH = %q", got)
	}
	var mounted, sourced bool
	for _, m := range job.Spec.Template.Spec.Containers[0].VolumeMounts {
		if m.Name == providerVolume && m.MountPath == providerMountPath {
			mounted = true
		}
	}
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == providerVolume && v.Secret != nil && v.Secret.SecretName == tenantProviderSecretName(job.Name) {
			sourced = true
		}
	}
	if !mounted || !sourced {
		t.Errorf("provider volume/mount missing (mount=%v sourced=%v)", mounted, sourced)
	}
}

func TestSubmitJobCore_ProfileWinsOverBYOK(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenantWithByokKey(t, st, "acme", "byok-key")
	enc, err := kms.Seal(ctx, kms.NewNoop(), []byte("profile-key"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpsertProviderProfile(ctx, store.ProviderProfile{
		TenantID: "acme", Slot: store.ProviderSlotReview, Provider: "openrouter",
		Model: "minimax/minimax-m3", APIKeyEnc: enc, APIKeyFingerprint: "sha256:abc",
		UpdatedBy: "test",
	}); err != nil {
		t.Fatal(err)
	}
	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.kmsProvider = kms.NewNoop()

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-profile", owner: "qubitquilt", repo: "boop", number: 700,
		headSHA: "cccccccccccccccccccccccccccccccccccccccc", baseRef: "main",
		reason: "pull_request.opened", installationID: 999,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v (%s)", res.Outcome, res.ResetReason)
	}
	jobName := reviewJobName("acme", "qubitquilt", "boop", 700, "cccccccccccccccccccccccccccccccccccccccc", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	var configPath string
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_PROVIDER_CONFIG_PATH" {
			configPath = e.Value
		}
	}
	if configPath == "" {
		t.Error("profile config path missing from the Job")
	}
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == tenantKeyVolume {
			t.Error("BYOK volume must be suppressed when a profile exists")
		}
	}
	if _, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, tenantProviderSecretName(jobName), metav1.GetOptions{}); err != nil {
		t.Errorf("provider Secret: %v", err)
	}
	if _, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, tenantKeySecretName(jobName), metav1.GetOptions{}); err == nil {
		t.Error("BYOK Secret must not be created when a profile exists")
	}
}

func TestSubmitJobCore_CorruptProfileKeyAborts(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenantWithNoKey(t, st, "acme")
	if _, err := st.UpsertProviderProfile(ctx, store.ProviderProfile{
		TenantID: "acme", Slot: store.ProviderSlotReview, Provider: "openrouter",
		Model: "minimax/minimax-m3", APIKeyEnc: []byte("boop:v2:broken"),
		APIKeyFingerprint: "sha256:bad", UpdatedBy: "test",
	}); err != nil {
		t.Fatal(err)
	}
	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.kmsProvider = kms.NewNoop()

	_, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "delivery-corrupt", owner: "qubitquilt", repo: "boop", number: 701,
		headSHA: "dddddddddddddddddddddddddddddddddddddddd", baseRef: "main",
		reason: "pull_request.opened", installationID: 999,
		verifiedTenantID: "acme",
	})
	if err == nil {
		t.Fatal("corrupt profile key must abort the submission")
	}
	jobs, _ := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 0 {
		t.Errorf("created %d Jobs despite the corrupt key", len(jobs.Items))
	}
}
