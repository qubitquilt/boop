package webhook

// BOOP-564 / BOOP-565: the credential boundary and the autofix
// profile split.
//
// The receiver mints a narrowed per-Job GitHub installation token
// from the profile's token_permissions and repository scope, hands
// it to the run as a 0400 file in a per-Job Secret the Job carries
// an ownerReference to (never as a value in the Job spec), and the
// App private key never enters a runner Job. GitHub installation
// tokens last one hour, so the effective activeDeadlineSeconds —
// tenant override included — is capped below that TTL.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// recordingMint captures the arguments the submit path hands the
// minter, so a test can assert the permission set without a GitHub
// round trip.
type recordingMint struct {
	token        string
	err          error
	calls        int
	installation int64
	permissions  map[string]string
	repositories []string
}

func (m *recordingMint) mint(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
	m.calls++
	m.installation = installationID
	m.permissions = permissions
	m.repositories = repositories
	if m.err != nil {
		return "", m.err
	}
	return m.token, nil
}

func testHandlerWithMint(t *testing.T, s *store.Store, kube *fake.Clientset, m jobInstallationTokenMinter) *Handler {
	t.Helper()
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          s,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		jobTokenMinter: m,
	}
}

func submitForTest(t *testing.T, h *Handler) (submitJobResult, error) {
	t.Helper()
	ctx := context.Background()
	seedTenant(t, h.store, "acme")
	return h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop564",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           42,
		headSHA:          "abcdef0123456789abcdef0123456789abcdef01",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	})
}

// The review submission mints a narrowed, repo-scoped token from the
// review profile's data (contents: read; the one repository), writes
// it into a per-Job Secret with an ownerReference, and never lets a
// token value or App key material touch the Job spec.
func TestBOOP564_SubmittedJobCarriesNoAppKeyAndANarrowedTokenSecret(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "narrowed-test-token"}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)

	res, err := submitForTest(t, h)
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted (detail %q)", res.Outcome, res.Detail)
	}

	// The mint was called once, with the review profile's set and
	// the run's repository.
	if mint.calls != 1 {
		t.Fatalf("mint calls = %d, want 1", mint.calls)
	}
	if mint.installation != 999 {
		t.Errorf("installation id = %d, want 999", mint.installation)
	}
	wantPerms := map[string]string{
		"contents":      "read",
		"metadata":      "read",
		"issues":        "write",
		"pull_requests": "write",
	}
	if fmt.Sprint(mint.permissions) != fmt.Sprint(wantPerms) {
		t.Errorf("permissions = %v, want %v", mint.permissions, wantPerms)
	}
	if len(mint.repositories) != 1 || mint.repositories[0] != "boop" {
		t.Errorf("repositories = %v, want [boop]", mint.repositories)
	}

	jobName := store.BuildJobName(reviewIdentity("acme", "qubitquilt", "boop", 42, "abcdef0123456789abcdef0123456789abcdef01", 0))
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}

	// The spec carries no App credential of any kind: not the private
	// key, not the token value, not an App env var.
	spec, err := json.Marshal(job)
	if err != nil {
		t.Fatalf("marshal job: %v", err)
	}
	for _, forbidden := range []string{
		"GITHUB_APP_PRIVATE_KEY",
		"github-app-private-key",
		"GITHUB_APP_ID",
		"GITHUB_APP_INSTALLATION_ID",
		"narrowed-test-token",
	} {
		if strings.Contains(string(spec), forbidden) {
			t.Errorf("job spec contains %q", forbidden)
		}
	}

	// The runner's credential is a pointer to a 0400 file.
	env := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["BOOP_GITHUB_TOKEN_PATH"] != "/secrets/github-token" {
		t.Errorf("BOOP_GITHUB_TOKEN_PATH = %q, want /secrets/github-token", env["BOOP_GITHUB_TOKEN_PATH"])
	}
	if env["BOOP_PROFILE"] != store.ProfileReview {
		t.Errorf("BOOP_PROFILE = %q, want review", env["BOOP_PROFILE"])
	}

	// The per-Job Secret exists, is owned by the Job (the TTL reaps
	// it), and holds only the token.
	secret, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, jobName+"-github-token", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get github token secret: %v", err)
	}
	if string(secret.Data["GITHUB_TOKEN"]) != "" {
		t.Fatal("secret data must be empty when written with StringData")
	}
	if string(secret.StringData["GITHUB_TOKEN"]) != "narrowed-test-token" {
		t.Errorf("secret GITHUB_TOKEN = %q, want the narrowed token", secret.StringData["GITHUB_TOKEN"])
	}
	if len(secret.OwnerReferences) != 1 || secret.OwnerReferences[0].Kind != "Job" || secret.OwnerReferences[0].Name != jobName {
		t.Errorf("owner references = %+v, want one pointing at the Job", secret.OwnerReferences)
	}
}

// The narrowed mint goes through the receiver's GitHub client with
// the profile's permission set and repository scope — the App key
// never leaves the receiver, and the token is scoped to the run's
// repository.
func TestBOOP564_TheSubmittedTokenIsNarrowedAndRepoScopedOnTheWire(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	kube := fake.NewSimpleClientset()

	// The recording transport stands in for GitHub; the handler does
	// not carry a stubbed minter, so the mint travels the real path:
	// App JWT -> create installation token with narrowed permissions.
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "qubitquilt", prRepo: "boop", prNumber: 42,
		prHeadSHA: "abcdef0123456789abcdef0123456789abcdef01", prBaseRef: "main",
	})
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:    s,
		kube:     kube,
		ghClient: mgr,
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	seedTenant(t, s, "acme")
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-boop564-wire",
		owner:            "qubitquilt",
		repo:             "boop",
		number:           42,
		headSHA:          "abcdef0123456789abcdef0123456789abcdef01",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   12345,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v (detail %q), want accepted", res.Outcome, res.Detail)
	}
	found := false
	for _, c := range rt.snapshot() {
		if c.Method != "POST" || !strings.HasSuffix(c.Path, "/access_tokens") {
			continue
		}
		found = true
		var body struct {
			Permissions  map[string]string `json:"permissions"`
			Repositories []string          `json:"repositories"`
		}
		if err := json.Unmarshal([]byte(c.Body), &body); err != nil {
			t.Fatalf("decode the mint request body %q: %v", c.Body, err)
		}
		want := map[string]string{
			"contents":      "read",
			"metadata":      "read",
			"issues":        "write",
			"pull_requests": "write",
		}
		if fmt.Sprint(body.Permissions) != fmt.Sprint(want) {
			t.Errorf("permissions = %v, want %v", body.Permissions, want)
		}
		if len(body.Repositories) != 1 || body.Repositories[0] != "boop" {
			t.Errorf("repositories = %v, want [boop]", body.Repositories)
		}
	}
	if !found {
		t.Fatal("no POST to the access_tokens endpoint was recorded")
	}
}

// A failed mint fails the submission closed: no Job, no Secret, and
// the pending run row is closed rather than left behind.
func TestBOOP564_AFailedMintFailsTheSubmitClosed(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{err: fmt.Errorf("github unavailable")}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)

	res, err := submitForTest(t, h)
	if err == nil {
		t.Fatalf("submitJobCore error = nil, want the mint failure (outcome %v)", res.Outcome)
	}
	jobs, lerr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if lerr != nil {
		t.Fatalf("list jobs: %v", lerr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 — a run without its credential must not exist", len(jobs.Items))
	}
	secrets, lerr := kube.CoreV1().Secrets("dev-tools").List(ctx, metav1.ListOptions{})
	if lerr != nil {
		t.Fatalf("list secrets: %v", lerr)
	}
	if len(secrets.Items) != 0 {
		t.Errorf("secrets = %d, want 0", len(secrets.Items))
	}
}

// The autofix profile's set is data on the profile row, read at
// mint time — the receiver carries no permission constant of its
// own for the Job profiles.
func TestBOOP564_MintResolvesBothProfilesFromData(t *testing.T) {
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)

	mint := &recordingMint{token: "x"}
	h := testHandlerWithMint(t, s, kube, mint.mint)

	review := store.Profile{
		Name:             store.ProfileReview,
		TokenPermissions: map[string]string{"contents": "read", "metadata": "read", "issues": "write", "pull_requests": "write"},
		RepositoryScope:  "repo",
	}
	autofix := store.Profile{
		Name:             store.ProfileReviewAutofix,
		TokenPermissions: map[string]string{"contents": "write", "metadata": "read", "issues": "write", "pull_requests": "write"},
		RepositoryScope:  "repo",
	}

	if _, err := h.mintJobInstallationToken(ctx, 999, review, "boop"); err != nil {
		t.Fatalf("mint review token: %v", err)
	}
	if mint.permissions["contents"] != "read" {
		t.Errorf("review contents = %q, want read", mint.permissions["contents"])
	}

	if _, err := h.mintJobInstallationToken(ctx, 999, autofix, "boop"); err != nil {
		t.Fatalf("mint review-autofix token: %v", err)
	}
	if mint.permissions["contents"] != "write" {
		t.Errorf("review-autofix contents = %q, want write", mint.permissions["contents"])
	}

	full := store.Profile{
		Name:             store.ProfileReview,
		TokenPermissions: map[string]string{"contents": "read"},
		RepositoryScope:  "full",
	}
	if _, err := h.mintJobInstallationToken(ctx, 999, full, "boop"); err != nil {
		t.Fatalf("mint full-scope token: %v", err)
	}
	if len(mint.repositories) != 0 {
		t.Errorf("full scope repositories = %v, want nil (the whole installation)", mint.repositories)
	}

	bogus := store.Profile{
		Name:             "bogus",
		TokenPermissions: map[string]string{"contents": "read"},
		RepositoryScope:  "everywhere",
	}
	if _, err := h.mintJobInstallationToken(ctx, 999, bogus, "boop"); err == nil {
		t.Fatal("unknown repository_scope: want an error, not a token")
	}

	noPerms := store.Profile{
		Name:             "empty",
		TokenPermissions: nil,
		RepositoryScope:  "repo",
	}
	if _, err := h.mintJobInstallationToken(ctx, 999, noPerms, "boop"); err == nil {
		t.Fatal("empty permission set: want an error, not a token")
	}
}

// The effective deadline — tenant override included — is capped
// below the one-hour installation-token TTL.
func TestBOOP564_TheEffectiveDeadlineIsCappedBelowTheTokenTTL(t *testing.T) {
	base := templateVars{
		Owner:          "o",
		Repo:           "r",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		InstallationID: "1",
		ReviewNumber:   "1",
		Image:          "img",
		JobTokenSecret: "test-job-token-secret",
	}

	// A tenant override above the cap is capped.
	v := base
	v.RunnerResources = `{"active_deadline_seconds":5400}`
	if got := effectiveJobDeadlineSecs(v); got != installationDeadlineCapSecs {
		t.Errorf("tenant override 5400 -> %d, want the cap %d", got, installationDeadlineCapSecs)
	}

	// A profile deadline above the cap is capped.
	v = base
	v.Profile = store.Profile{Name: store.ProfileReview, JobDeadlineSeconds: 3600}
	if got := effectiveJobDeadlineSecs(v); got != installationDeadlineCapSecs {
		t.Errorf("profile deadline 3600 -> %d, want the cap %d", got, installationDeadlineCapSecs)
	}

	// A profile deadline under the cap wins over the tenant default.
	v = base
	v.Profile = store.Profile{Name: store.ProfileReview, JobDeadlineSeconds: 900}
	if got := effectiveJobDeadlineSecs(v); got != 900 {
		t.Errorf("profile deadline 900 -> %d, want 900", got)
	}

	// A re-review's default (45 min) is under the cap.
	v = base
	v.ReviewNumber = "5"
	if got := effectiveJobDeadlineSecs(v); got != jobReReviewActiveDeadlineSecs {
		t.Errorf("re-review default -> %d, want %d", got, jobReReviewActiveDeadlineSecs)
	}

	// The Job spec and the runner's budget signal agree on the cap.
	v = base
	v.RunnerResources = `{"active_deadline_seconds":7200}`
	job, err := buildJob(v, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != installationDeadlineCapSecs {
		t.Errorf("activeDeadlineSeconds = %v, want %d", job.Spec.ActiveDeadlineSeconds, installationDeadlineCapSecs)
	}
	if got := jobEnv(t, job, "BOOP_JOB_DEADLINE_SECS"); got != fmt.Sprint(installationDeadlineCapSecs) {
		t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want %d", got, installationDeadlineCapSecs)
	}
	if installationDeadlineCapSecs >= installationTokenTTLSecs {
		t.Errorf("the cap %d must be below the token TTL %d", installationDeadlineCapSecs, installationTokenTTLSecs)
	}
}

// The onboarding init Job: no App private key anywhere; the narrowed
// token mounts as a 0400 file from a per-Job Secret with an
// ownerReference. A failed mint refuses the submit with no cluster
// side effects at all.
func TestBOOP564_InitJobCarriesNoAppKeyAndMintsANarrowedToken(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "init-narrowed-token"}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)
	seedTenant(t, s, "acme")

	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}

	if mint.calls != 1 {
		t.Fatalf("mint calls = %d, want 1", mint.calls)
	}
	if mint.permissions["contents"] != "read" {
		t.Errorf("init token contents = %q, want read", mint.permissions["contents"])
	}
	if _, ok := mint.permissions["issues"]; ok {
		t.Errorf("init token carries issues = %q, want no issue access", mint.permissions["issues"])
	}
	if len(mint.repositories) != 1 || mint.repositories[0] != "boop" {
		t.Errorf("repositories = %v, want [boop]", mint.repositories)
	}

	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	spec, err := json.Marshal(jobs.Items[0])
	if err != nil {
		t.Fatalf("marshal init job: %v", err)
	}
	for _, forbidden := range []string{
		"GITHUB_APP_PRIVATE_KEY",
		"github-app-private-key",
		"GITHUB_APP_ID",
		"GITHUB_APP_INSTALLATION_ID",
		"init-narrowed-token",
	} {
		if strings.Contains(string(spec), forbidden) {
			t.Errorf("init job spec contains %q", forbidden)
		}
	}

	initJob := jobs.Items[0].Name
	env := map[string]string{}
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["BOOP_GITHUB_TOKEN_PATH"] != "/secrets/github-token" {
		t.Errorf("BOOP_GITHUB_TOKEN_PATH = %q, want /secrets/github-token", env["BOOP_GITHUB_TOKEN_PATH"])
	}
	secret, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, initJob+"-github-token", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init github token secret: %v", err)
	}
	if secret.StringData["GITHUB_TOKEN"] != "init-narrowed-token" {
		t.Errorf("init secret GITHUB_TOKEN = %q, want the narrowed token", secret.StringData["GITHUB_TOKEN"])
	}

	// A failed mint refuses the submit with zero cluster side effects.
	failing := &recordingMint{err: fmt.Errorf("github unavailable")}
	kube2 := fake.NewSimpleClientset()
	s2 := openTestStore(t)
	h2 := testHandlerWithMint(t, s2, kube2, failing.mint)
	seedTenant(t, s2, "acme")
	if _, err := h2.OnboardTenantRepo(ctx, "acme", "alpha", "repo", "main"); err == nil {
		t.Fatal("onboard error = nil, want the mint failure")
	}
	jobs, err = kube2.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 — no init Job without its credential", len(jobs.Items))
	}
	// No row either: the tenant_repos write has not happened yet.
	// (The mint is before the first cluster side effect.)
	if _, err := s2.GetTenantRepo(ctx, "acme", "alpha", "repo"); err == nil {
		t.Error("tenant_repos row written despite the failed mint")
	}
}

// The Secret the runner reads is mounted into the review Job at a
// 0400 file path; nothing in the pod needs the App key.
func TestBOOP564_TheReviewJobMountsTheTokenAsAFile(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "narrowed-test-token"}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)
	res, err := submitForTest(t, h)
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}
	jobName := store.BuildJobName(reviewIdentity("acme", "qubitquilt", "boop", 42, "abcdef0123456789abcdef0123456789abcdef01", 0))
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	foundMount := false
	for _, m := range job.Spec.Template.Spec.Containers[0].VolumeMounts {
		if m.Name == "github-token" {
			foundMount = true
			if m.MountPath != "/secrets/github-token" || m.SubPath != "GITHUB_TOKEN" || !m.ReadOnly {
				t.Errorf("github-token mount = %+v, want read-only file at /secrets/github-token", m)
			}
		}
		if m.Name == "github-app-private-key" {
			t.Errorf("the App private key mount is present: %+v", m)
		}
	}
	if !foundMount {
		t.Fatal("the review Job has no github-token mount")
	}
	vol := false
	for _, v := range job.Spec.Template.Spec.Volumes {
		switch v.Name {
		case "github-token":
			vol = true
			if v.Secret == nil || v.Secret.SecretName != jobName+"-github-token" {
				t.Errorf("github-token volume source = %+v, want the per-Job Secret", v.Secret)
			}
			if v.Secret != nil && v.Secret.DefaultMode != nil && *v.Secret.DefaultMode != 0o400 {
				t.Errorf("github-token Secret defaultMode = %o, want 400", *v.Secret.DefaultMode)
			}
		case "github-app-private-key":
			t.Errorf("the App private key volume is present: %+v", v)
		}
	}
	if !vol {
		t.Fatal("the review Job has no github-token volume")
	}
}

// BOOP-565 (maintainer's 2026-11-18 call, Option B): the one
// receiver routing the auto_fix flag performs. A run whose resolved
// flags carry auto_fix=true is dispatched as review-autofix — a
// separate facet and run id under BOOP-522, and a token with
// contents: write. Every other flag routes nothing.
func TestBOOP565_AnAutoFixFlaggedRunExecutesAsReviewAutofix(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "narrowed-test-token"}
	kube := fake.NewSimpleClientset()
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)
	seedTenant(t, s, "acme")

	if _, err := h.store.UpsertFeatureFlag(ctx, store.FeatureFlag{
		TenantID:   "acme",
		FlagKey:    "auto_fix",
		Enabled:    true,
		RolloutPct: 100,
	}); err != nil {
		t.Fatalf("seed the auto_fix flag: %v", err)
	}

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:          "delivery-boop565",
		owner:             "qubitquilt",
		repo:              "boop",
		number:            42,
		headSHA:           "abcdef0123456789abcdef0123456789abcdef01",
		baseRef:           "main",
		reason:            "pull_request.opened",
		installationID:    999,
		triggeredBy:       "alice",
		triggeredByUserID: 4242,
		verifiedTenantID:  "acme",
	})
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v (detail %q), want accepted", res.Outcome, res.Detail)
	}

	// The minted token carries the review-autofix permission set.
	if mint.permissions["contents"] != "write" {
		t.Errorf("contents = %q, want write (the review-autofix set)", mint.permissions["contents"])
	}

	jobName := store.BuildJobName(facetIdentity("acme", "qubitquilt", "boop", 42,
		"abcdef0123456789abcdef0123456789abcdef01", 0, store.ProfileReviewAutofix))
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get the review-autofix job: %v", err)
	}
	if got := job.Labels["boop/facet"]; got != store.ProfileReviewAutofix {
		t.Errorf("job facet label = %q, want %q", got, store.ProfileReviewAutofix)
	}
	env := map[string]string{}
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["BOOP_PROFILE"] != store.ProfileReviewAutofix {
		t.Errorf("BOOP_PROFILE = %q, want %q", env["BOOP_PROFILE"], store.ProfileReviewAutofix)
	}
	if !strings.Contains(env["BOOP_FEATURE_FLAGS_JSON"], `"auto_fix":true`) {
		t.Errorf("BOOP_FEATURE_FLAGS_JSON = %q, want the auto_fix flag stamped", env["BOOP_FEATURE_FLAGS_JSON"])
	}
	// A review of this same SHA would be a different run id.
	reviewName := store.BuildJobName(reviewIdentity("acme", "qubitquilt", "boop", 42,
		"abcdef0123456789abcdef0123456789abcdef01", 0))
	if jobName == reviewName {
		t.Fatal("the review-autofix run id collides with the review run id — the facet must be part of the identity")
	}
}

// The rerun path: a re-run runs the profile the prior run ran under,
// regardless of the current flag state — the intent carries the
// prior facet, and the runner's own fix stage still gates on the
// CURRENT flag, so a flag flipped off mid-chain stops pushes without
// changing the run identity.
func TestBOOP565_RerunPreservesThePriorFacet(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name      string
		prior     string
		flagOn    bool
		wantFacet string
	}{
		{"prior review, flag off", store.ProfileReview, false, store.ProfileReview},
		{"prior review, flag on", store.ProfileReview, true, store.ProfileReview},
		{"prior review-autofix, flag off", store.ProfileReviewAutofix, false, store.ProfileReviewAutofix},
		{"prior review-autofix, flag on", store.ProfileReviewAutofix, true, store.ProfileReviewAutofix},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := storetest.Open(t)
			seedTenant(t, s, "acme")
			if tc.flagOn {
				if _, err := s.UpsertFeatureFlag(ctx, store.FeatureFlag{
					TenantID:   "acme",
					FlagKey:    "auto_fix",
					Enabled:    true,
					RolloutPct: 100,
				}); err != nil {
					t.Fatalf("seed the auto_fix flag: %v", err)
				}
			}
			mint := &recordingMint{token: "x"}
			kube := fake.NewSimpleClientset()
			h := testHandlerWithMint(t, s, kube, mint.mint)

			prior := store.Run{
				ID:             "boop-acme-repo-42-abcdef1",
				TenantID:       "acme",
				Owner:          "acme",
				Repo:           "repo",
				PRNumber:       42,
				CommitSHA:      "abcdef1234567890abcdef12",
				BaseRef:        "main",
				ReviewNumber:   1,
				InstallationID: 12345,
				Status:         store.StatusSucceeded,
				StartedAt:      time.Now().UTC(),
				Facet:          tc.prior,
			}
			if _, err := s.UpsertRun(ctx, prior); err != nil {
				t.Fatalf("seed prior run: %v", err)
			}

			jobName, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
			if err != nil {
				t.Fatalf("CreateRerunJob: %v", err)
			}
			job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("get rerun job: %v", err)
			}
			if got := job.Labels["boop/facet"]; got != tc.wantFacet {
				t.Errorf("rerun facet = %q, want %q", got, tc.wantFacet)
			}
			env := map[string]string{}
			for _, e := range job.Spec.Template.Spec.Containers[0].Env {
				env[e.Name] = e.Value
			}
			if env["BOOP_PROFILE"] != tc.wantFacet {
				t.Errorf("rerun BOOP_PROFILE = %q, want %q", env["BOOP_PROFILE"], tc.wantFacet)
			}
		})
	}
}

// BOOP-564 adversarial review (composition tests, finding
// token-secret-rollback-composition): a failure to create the
// -github-token Secret AFTER the Job exists must surface the error,
// delete the Job, and leave the run row closed — never marked
// running forever with no Job behind it (finding TRAP-1).
func TestBOOP564_TheGitHubTokenSecretFailureRollsBackTheJobAndClosesTheRun(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "narrowed-test-token"}
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("create", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		create, ok := a.(k8stesting.CreateAction)
		if !ok {
			return false, nil, nil
		}
		secret, ok := create.GetObject().(*corev1.Secret)
		if !ok || !strings.HasSuffix(secret.Name, "-github-token") {
			return false, nil, nil
		}
		return true, nil, apierrors.NewInternalError(errors.New("etcd unavailable"))
	})
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)

	res, err := submitForTest(t, h)
	if err == nil {
		t.Fatalf("submitJobCore error = nil, want the Secret failure surfaced (outcome %v)", res.Outcome)
	}
	if !strings.Contains(err.Error(), "github token secret") {
		t.Errorf("error = %v, want it to name the token Secret create", err)
	}

	jobName := store.BuildJobName(reviewIdentity("acme", "qubitquilt", "boop", 42, "abcdef0123456789abcdef0123456789abcdef01", 0))
	if _, gerr := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{}); !apierrors.IsNotFound(gerr) {
		t.Errorf("Job %s survived the rollback; get err = %v", jobName, gerr)
	}

	// The run row must be canceled, not left running with nothing
	// behind it.
	run, rerr := s.GetRun(ctx, jobName)
	if rerr != nil {
		t.Fatalf("get run row after rollback: %v", rerr)
	}
	if run.Status != store.StatusCanceled {
		t.Errorf("run row status = %q, want canceled (the Job it tracked was rolled back)", run.Status)
	}
}

// The same rollback contract on the onboarding path: a failed
// -github-token Secret create deletes the init Job it was written
// for. The init path has no run row to close — the Job is the whole
// durable side effect — so it asserts the Job is gone.
func TestBOOP564_TheInitGitHubTokenSecretFailureRollsBackTheInitJob(t *testing.T) {
	ctx := context.Background()
	mint := &recordingMint{token: "init-narrowed-token"}
	kube := fake.NewSimpleClientset()
	kube.PrependReactor("create", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		create, ok := a.(k8stesting.CreateAction)
		if !ok {
			return false, nil, nil
		}
		secret, ok := create.GetObject().(*corev1.Secret)
		if !ok || !strings.HasSuffix(secret.Name, "-github-token") {
			return false, nil, nil
		}
		return true, nil, apierrors.NewInternalError(errors.New("etcd unavailable"))
	})
	s := openTestStore(t)
	h := testHandlerWithMint(t, s, kube, mint.mint)
	seedTenant(t, s, "acme")

	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "repo", "main"); err == nil {
		t.Fatal("OnboardTenantRepo error = nil, want the Secret failure surfaced")
	} else if !strings.Contains(err.Error(), "github token secret") {
		t.Errorf("error = %v, want it to name the token Secret create", err)
	}

	jobs, lerr := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if lerr != nil {
		t.Fatalf("list jobs: %v", lerr)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("init Jobs = %d, want 0 — the rollback deletes the Job the token was for", len(jobs.Items))
	}
}

// BOOP-564 bounded retry (PR #1291 follow-ups F1, F2): one transient
// mint failure recovers on the second call, returning that second
// token; a persistent failure makes exactly two attempts and returns
// an error; a canceled context ends the pause early and never makes
// the second attempt. The paused duration is bounded so the test
// does not pay the full 300ms per case.
func TestBOOP564_MintRetryRecoversExhaustsAndRespectsCancellation(t *testing.T) {
	profile := store.Profile{
		Name:             store.ProfileReview,
		TokenPermissions: map[string]string{"contents": "read", "metadata": "read", "issues": "write", "pull_requests": "write"},
		RepositoryScope:  "repo",
	}

	t.Run("recovers on the second attempt", func(t *testing.T) {
		calls := 0
		h := &Handler{
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			jobTokenMinter: func(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
				calls++
				if calls == 1 {
					return "", fmt.Errorf("transient GitHub error")
				}
				return "token-from-second-attempt", nil
			},
		}
		token, err := h.mintJobInstallationToken(context.Background(), 999, profile, "boop")
		if err != nil {
			t.Fatalf("mint: %v, want a successful retry", err)
		}
		if token != "token-from-second-attempt" {
			t.Errorf("token = %q, want the second attempt's token", token)
		}
		if calls != 2 {
			t.Errorf("mint calls = %d, want exactly 2", calls)
		}
	})

	t.Run("exhausts after two attempts", func(t *testing.T) {
		calls := 0
		h := &Handler{
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			jobTokenMinter: func(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
				calls++
				return "", fmt.Errorf("persistent GitHub error")
			},
		}
		if _, err := h.mintJobInstallationToken(context.Background(), 999, profile, "boop"); err == nil {
			t.Fatal("mint error = nil, want the persistent failure surfaced")
		}
		if calls != 2 {
			t.Errorf("mint calls = %d, want exactly 2 (bounded retry, no loop)", calls)
		}
	})

	t.Run("canceled context ends the pause early", func(t *testing.T) {
		// Cancel while the first attempt is in flight, so the
		// context-aware timer sees the cancellation instead of
		// sleeping out the full pause (F1).
		ctx, cancel := context.WithCancel(context.Background())
		calls := 0
		h := &Handler{
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			jobTokenMinter: func(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
				calls++
				cancel()
				return "", fmt.Errorf("transient GitHub error")
			},
		}
		start := time.Now()
		if _, err := h.mintJobInstallationToken(ctx, 999, profile, "boop"); err == nil {
			t.Fatal("mint error = nil, want the canceled context surfaced")
		}
		if calls != 1 {
			t.Errorf("mint calls = %d, want 1 — cancellation must stop the retry", calls)
		}
		if elapsed := time.Since(start); elapsed >= mintRetryPause {
			t.Errorf("mint took %v, want a cancellation-aware pause shorter than %v", elapsed, mintRetryPause)
		}
	})

	t.Run("cancellation during the pause stops the retry", func(t *testing.T) {
		// The first mint fails immediately; cancel a little later,
		// while the context-aware pause is in flight. Whichever
		// select case becomes ready, cancellation must win — no
		// second mint and no waiting out the full interval.
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go func() {
			time.Sleep(20 * time.Millisecond)
			cancel()
		}()
		calls := 0
		h := &Handler{
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			jobTokenMinter: func(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
				calls++
				return "", fmt.Errorf("transient GitHub error")
			},
		}
		start := time.Now()
		if _, err := h.mintJobInstallationToken(ctx, 999, profile, "boop"); err == nil {
			t.Fatal("mint error = nil, want the canceled context surfaced")
		}
		if calls != 1 {
			t.Errorf("mint calls = %d, want 1 — cancellation during the pause must stop the retry", calls)
		}
		if elapsed := time.Since(start); elapsed >= mintRetryPause {
			t.Errorf("mint took %v, want the pause cut short by cancellation (< %v)", elapsed, mintRetryPause)
		}
	})

	t.Run("timer/context race: cancellation wins even when the timer case is selected", func(t *testing.T) {
		// This test must fail if the post-timer ctx.Err() guard is
		// removed. With a ~zero pause and a context already canceled
		// by the first mint, BOTH select cases are ready when the
		// select runs; Go picks one at random. Without the guard,
		// the timer branch would start a second mint about half the
		// time. Repeated iterations make that near-certain, while
		// with the guard every iteration returns after one call.
		for i := 0; i < 64; i++ {
			ctx, cancel := context.WithCancel(context.Background())
			calls := 0
			h := &Handler{
				logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
				mintRetryPause: time.Nanosecond,
				jobTokenMinter: func(ctx context.Context, installationID int64, permissions map[string]string, repositories []string) (string, error) {
					calls++
					cancel()
					return "", fmt.Errorf("transient GitHub error")
				},
			}
			if _, err := h.mintJobInstallationToken(ctx, 999, profile, "boop"); err == nil {
				t.Fatalf("iteration %d: mint error = nil, want the canceled context surfaced", i)
			}
			if calls != 1 {
				t.Fatalf("iteration %d: mint calls = %d, want 1 — cancellation must win the timer race", i, calls)
			}
			cancel()
		}
	})
}
