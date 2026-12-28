package webhook

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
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
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newOnboardingHandler builds a Handler wired against a
// fresh store + a fake kube client. The JobTokenSecret is
// set so OnboardTenantRepo can mint the init Job's
// per-Job token without hitting the boot-guard.
func newOnboardingHandler(t *testing.T) (*Handler, *fake.Clientset) {
	t.Helper()
	s := storetest.Open(t)
	kube := fake.NewSimpleClientset()
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          s,
		kube:           kube,
		jobTokenMinter: stubJobInstallationToken,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}, kube
}

// seedTenant upserts a tenant row so OnboardTenantRepo's
// GetTenant call has something to read.
func seedTenant(t *testing.T, s *store.Store, id string) {
	t.Helper()
	installationID := int64(67890)
	if _, err := s.UpsertTenant(context.Background(), store.Tenant{
		ID:             id,
		DisplayName:    id,
		Plan:           store.PlanTeam,
		GitHubAppID:    &installationID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

// BOOP-14: newTenantRepoResourceNames follows the
// load-bearing naming convention. The receiver, runner,
// and dashboard all reference these names; a future
// change touches one place.
func TestNewTenantRepoResourceNames(t *testing.T) {
	got, err := newTenantRepoResourceNames("acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	want := tenantRepoResourceNames{
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
		InitJob:   "boop-init-acme-alpha-boop",
	}
	if got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

// BOOP-14: empty segments are rejected so a
// misconfigured caller cannot produce "boop--" or
// collide across tenants.
func TestNewTenantRepoResourceNames_RejectsEmpty(t *testing.T) {
	for _, c := range []struct{ tenant, owner, name string }{
		{"", "alpha", "boop"},
		{"acme", "", "boop"},
		{"acme", "alpha", ""},
	} {
		if _, err := newTenantRepoResourceNames(c.tenant, c.owner, c.name); err == nil {
			t.Errorf("(%q, %q, %q): accepted", c.tenant, c.owner, c.name)
		}
	}
}

// BOOP-14: storageQuotaGi normalises the per-tenant
// quota into a Kubernetes resource.Quantity. Non-positive
// values fall back to 1 GiB so a misconfigured tenant
// still gets a usable PVC.
func TestStorageQuotaGi(t *testing.T) {
	cases := []struct {
		in   int
		want string
	}{
		{0, "1Gi"},
		{-1, "1Gi"},
		{1, "1Gi"},
		{10, "10Gi"},
		{100, "100Gi"},
	}
	for _, c := range cases {
		got := storageQuotaGi(c.in)
		if got.String() != c.want {
			t.Errorf("in=%d: got %s, want %s", c.in, got.String(), c.want)
		}
	}
}

// BOOP-14: OnboardTenantRepo creates PVC + Lease +
// init Job + tenant_repos row. Re-call is idempotent
// (already-exists is treated as success).
func TestOnboardTenantRepo_HappyPath(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()

	out, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if out.TenantID != "acme" || out.Owner != "alpha" || out.Name != "boop" {
		t.Errorf("row key = (%q, %q, %q)", out.TenantID, out.Owner, out.Name)
	}
	if out.PVCName != "boop-acme-alpha-boop" {
		t.Errorf("pvc_name = %q", out.PVCName)
	}
	if out.LeaseName != "boop-acme-alpha-boop-lock" {
		t.Errorf("lease_name = %q", out.LeaseName)
	}
	if out.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("onboarding_state = %q, want provisioning", out.OnboardingState)
	}

	// PVC exists in the fake clientset.
	if _, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(ctx, "boop-acme-alpha-boop", metav1.GetOptions{}); err != nil {
		t.Errorf("pvc not found: %v", err)
	}
	// Lease exists.
	if _, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{}); err != nil {
		t.Errorf("lease not found: %v", err)
	}
	// Init Job exists.
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{}); err != nil {
		t.Errorf("init job not found: %v", err)
	}
}

// BOOP-14: re-call is idempotent. An already-existing
// PVC / Lease / Job does not produce an error.
func TestOnboardTenantRepo_Idempotent(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()

	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("first: %v", err)
	}
	// Second call must not error on already-exists.
	out, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main")
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if out.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("state after re-onboard = %q", out.OnboardingState)
	}
}

// BOOP-394: a callerBranch that carries a resolution feeds both
// consumers — the init Job's PR_BASE_REF clones it and the row
// write records it, so under a resolved branch the two agree. A
// repo defaulting to "develop" must clone at origin/develop, not
// origin/main. The fallback arms differ by design: there the env
// carries the fallback while the store's guard keeps the row (see
// TestOnboardTenantRepo_FaultingRowReadDefersToStoreGuard).
func TestOnboardTenantRepo_NonMainDefaultBranch(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	row, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "develop")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if row.DefaultBranch != "develop" {
		t.Errorf("default_branch = %q, want develop", row.DefaultBranch)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, job); baseRef != "develop" {
		t.Errorf("PR_BASE_REF = %q, want develop", baseRef)
	}
	// The env var and the column come from the same value.
	if baseRef := initJobBaseRef(t, job); baseRef != row.DefaultBranch {
		t.Errorf("PR_BASE_REF %q and default_branch %q disagree", baseRef, row.DefaultBranch)
	}
}

// BOOP-394: an empty branch falls back to the tenant_repo row's
// recorded value — the chain's recovery half when the caller and
// the GitHub leg could not resolve — and only a fresh onboarding
// with no row falls back to "main". The env carries that fallback
// while the row write stays empty, so the store's guard keeps the
// recorded branch rather than a guessed value.
func TestOnboardTenantRepo_EmptyBranchPrefersExistingRow(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()
	// Seed the row the installation path wrote (a non-main branch).
	if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        "acme",
		Owner:           "alpha",
		Name:            "boop",
		DefaultBranch:   "develop",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed row: %v", err)
	}
	row, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "")
	if err != nil {
		t.Fatalf("re-onboard: %v", err)
	}
	if row.DefaultBranch != "develop" {
		t.Errorf("default_branch after re-onboard = %q, want develop (kept from the row)", row.DefaultBranch)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, job); baseRef != "develop" {
		t.Errorf("PR_BASE_REF = %q, want develop (the row's value)", baseRef)
	}
}

// BOOP-394: an empty branch with no existing row falls back to
// "main" so a first onboarding that cannot resolve still produces
// a usable Job and row.
func TestOnboardTenantRepo_EmptyBranchFallsBackToMain(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	row, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if row.DefaultBranch != "main" {
		t.Errorf("default_branch = %q, want main", row.DefaultBranch)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, job); baseRef != "main" {
		t.Errorf("PR_BASE_REF = %q, want main", baseRef)
	}
}

// BOOP-14: the PVC's storage request matches the
// tenant's storage_quota_gb. A future change to the
// conversion (e.g. base-10 units) is one place.
func TestOnboardTenantRepo_PVCMatchesQuota(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	installationID := int64(67890)
	if _, err := h.store.UpsertTenant(context.Background(), store.Tenant{
		ID:             "acme",
		DisplayName:    "acme",
		Plan:           store.PlanTeam,
		GitHubAppID:    &installationID,
		StorageQuotaGB: 42,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get pvc: %v", err)
	}
	q := pvc.Spec.Resources.Requests[corev1.ResourceStorage]
	if q.String() != "42Gi" {
		t.Errorf("pvc storage = %s, want 42Gi", q.String())
	}
}

// BOOP-14: the PVC is RWX so multiple runner pods can
// attach. Required even with Lease serialization because
// the LFS cache lives alongside the working tree.
func TestOnboardTenantRepo_PVCAccessMode(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get pvc: %v", err)
	}
	if len(pvc.Spec.AccessModes) != 1 || pvc.Spec.AccessModes[0] != corev1.ReadWriteMany {
		t.Errorf("access modes = %v, want [RWX]", pvc.Spec.AccessModes)
	}
}

// A missing installation cannot produce a Job with an empty credential
// coordinate, and it must fail before any cluster resource is created.
func TestOnboardTenantRepo_RejectsMissingInstallation(t *testing.T) {
	zero := int64(0)
	for _, tc := range []struct {
		name           string
		installationID *int64
	}{
		{name: "nil"},
		{name: "zero", installationID: &zero},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, kube := newOnboardingHandler(t)
			if _, err := h.store.UpsertTenant(context.Background(), store.Tenant{
				ID:             "acme",
				DisplayName:    "acme",
				Plan:           store.PlanFree,
				GitHubAppID:    tc.installationID,
				StorageQuotaGB: 5,
			}); err != nil {
				t.Fatalf("seed tenant: %v", err)
			}
			_, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main")
			if err == nil || err.Error() != "onboarding: tenant has no GitHub installation" {
				t.Fatalf("onboard err = %v, want missing-installation error", err)
			}
			if actions := kube.Actions(); len(actions) != 0 {
				t.Errorf("kube actions = %+v, want no cluster resources", actions)
			}
		})
	}
}

// BOOP-393: the init Job carries the runner's init-mode env contract and
// the same read-only App-key mount as a review Job. No GitHub token or
// private-key value may ride the Job spec.
func TestOnboardTenantRepo_InitJobContract(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	row, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if len(job.Spec.Template.Spec.Containers) != 1 {
		t.Fatalf("containers = %d, want 1", len(job.Spec.Template.Spec.Containers))
	}
	container := job.Spec.Template.Spec.Containers[0]
	// The runner image has a CMD, not an ENTRYPOINT: Args without
	// Command replaces the CMD and the runtime execs the first arg as
	// the binary ("--init-mode": executable file not found — the init
	// Job never started). Pin both halves of the process line.
	if len(container.Command) != 2 || container.Command[0] != "node" || container.Command[1] != "dist/index.js" {
		t.Errorf("init Job command = %v, want [node dist/index.js]", container.Command)
	}
	if len(container.Args) != 1 || container.Args[0] != "--init-mode" {
		t.Errorf("init Job args = %v, want [--init-mode]", container.Args)
	}
	env := make(map[string]corev1.EnvVar, len(container.Env))
	for _, e := range container.Env {
		env[e.Name] = e
	}
	want := map[string]string{
		"BOOP_INIT_MODE":         "1",
		"PR_OWNER":               "alpha",
		"PR_REPO":                "boop",
		"PR_BASE_REF":            row.DefaultBranch,
		"BOOP_GITHUB_TOKEN_PATH": githubTokenMountPath,
		"BOOP_TENANT_ID":         "acme",
		"BOOP_DASHBOARD_URL":     "http://boop-receiver.dev-tools.svc.cluster.local:8080",
		"BOOP_JOB_NAME":          "boop-init-acme-alpha-boop",
	}
	for name, value := range want {
		e, ok := env[name]
		if !ok {
			t.Errorf("missing env var %s", name)
			continue
		}
		if e.Value != value {
			t.Errorf("env %s = %q, want %q", name, e.Value, value)
		}
	}
	for _, name := range []string{"PR_DEFAULT_BRANCH", "PR_NUMBER", "PR_HEAD_SHA", "BOOP_INSTALLATION_TOKEN", "BOOP_LOCAL_INSTALLATION_TOKEN", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "BOOP_GITHUB_APP_PRIVATE_KEY_PATH"} {
		if _, ok := env[name]; ok {
			t.Errorf("unexpected init Job env var %s", name)
		}
	}
	if len(container.EnvFrom) != 0 {
		t.Errorf("init Job envFrom = %+v, want none so credentials cannot arrive indirectly", container.EnvFrom)
	}
	if token := env["BOOP_DASHBOARD_TOKEN"].Value; token == "" {
		t.Error("BOOP_DASHBOARD_TOKEN is missing or empty")
	}

	// The App private key is no longer mounted anywhere (BOOP-564):
	// the init Job carries the narrowed installation token as a
	// 0400 file at githubTokenMountPath, sourced from the per-Job
	// Secret this submit writes with an ownerReference to the Job.
	var tokenMount *corev1.VolumeMount
	for i := range container.VolumeMounts {
		if container.VolumeMounts[i].Name == githubTokenVolume {
			tokenMount = &container.VolumeMounts[i]
			break
		}
	}
	if tokenMount == nil {
		t.Fatal("init Job has no GitHub token mount")
	}
	if tokenMount.MountPath != githubTokenMountPath || tokenMount.SubPath != githubTokenSecretKey || !tokenMount.ReadOnly {
		t.Errorf("token mount = %+v, want read-only 0400 SubPath mount at %s", *tokenMount, githubTokenMountPath)
	}
	for i := range container.VolumeMounts {
		if container.VolumeMounts[i].Name == "github-app-private-key" {
			t.Errorf("init Job still mounts the App private key (mount %+v)", container.VolumeMounts[i])
		}
	}

	var tokenVolume *corev1.Volume
	for i := range job.Spec.Template.Spec.Volumes {
		if job.Spec.Template.Spec.Volumes[i].Name == githubTokenVolume {
			tokenVolume = &job.Spec.Template.Spec.Volumes[i]
			break
		}
	}
	if tokenVolume == nil || tokenVolume.Secret == nil {
		t.Fatal("init Job has no GitHub token Secret volume")
	}
	secret := tokenVolume.Secret
	if want := githubTokenSecretName("boop-init-acme-alpha-boop"); secret.SecretName != want {
		t.Errorf("token Secret volume = %q, want %q", secret.SecretName, want)
	}
	if secret.DefaultMode == nil || *secret.DefaultMode != secretFileMode {
		t.Errorf("token Secret volume mode = %v, want 0400", secret.DefaultMode)
	}
	if len(secret.Items) != 1 || secret.Items[0].Key != githubTokenSecretKey || secret.Items[0].Path != githubTokenSecretKey {
		t.Errorf("token Secret items = %+v, want only the GITHUB_TOKEN key", secret.Items)
	}
	for i := range job.Spec.Template.Spec.Volumes {
		if job.Spec.Template.Spec.Volumes[i].Name == "github-app-private-key" {
			t.Errorf("init Job still declares the App private key Secret volume")
		}
	}
}

// BOOP-391: the fake clientset does not validate labels, so check every
// value on the Job and its pod template the way the API server does. Owner
// and repo stay in separate labels so distinct coordinates cannot collide —
// a property that holds within the 63-char label cap the sanitizer enforces
// (2026-10-23 review, O1: longer names truncate, so two repos differing
// only past char 63 would share a label; the raw names on the annotations
// and env vars are the disambiguators).
//
// The tenant label arrives already sanitized by newTenantRepoIdentity,
// so this test pins that the passed value lands on the Job and its pod
// template verbatim and valid. The repo name breaches the 63-char cap,
// the shape the reported failure reached: dropping the repo's
// sanitizeLabelValue wrapper puts the raw value in front of the API
// server's own check and fails it (2026-10-23 review, F2). The owner
// input is a sanitizer fixed point ("my-org" is already a valid label),
// so dropping its wrapper stays green here. The constructor owns the
// tenant-label derivation, and the builder receives the result through
// tenantRepoIdentity rather than deriving it again.
func TestBuildInitJobForTenantRepo_LabelValuesAreValid(t *testing.T) {
	longRepo := "boop-with-a-repository-name-long-enough-to-breach-the-sixty-three-char-label-cap"
	job, err := buildInitJobForTenantRepo(
		"dev-tools",
		tenantRepoResourceNames{
			PVCName: "boop-acme-team-my-org-" + longRepo,
			InitJob: "boop-init-acme-team-my-org-" + longRepo,
		},
		newTenantRepoIdentity("acme/team", "my-org", longRepo),
		"main",
		"67890",
		initJobDashboard{
			URL:   "http://boop-receiver.dev-tools.svc.cluster.local:8080",
			Token: "test-token",
		},
		"runner:dev", 5,
	)
	if err != nil {
		t.Fatalf("build init job: %v", err)
	}

	wantRepo := longRepo[:63]
	if got := job.Labels["boop.qubit/owner"]; got != "my-org" {
		t.Errorf("owner label = %q, want %q", got, "my-org")
	}
	if got := job.Labels["boop.qubit/repo"]; got != wantRepo {
		t.Errorf("repo label = %q, want the 63-char cap %q", got, wantRepo)
	}
	if _, ok := job.Labels["boop.qubit/owner-repo"]; ok {
		t.Error("joined owner-repo label is still present")
	}

	for _, target := range []struct {
		name   string
		labels map[string]string
	}{
		{name: "Job", labels: job.Labels},
		{name: "pod template", labels: job.Spec.Template.Labels},
	} {
		if got := target.labels["boop.qubit/tenant"]; got != "acme-team" {
			t.Errorf("%s tenant label = %q, want %q", target.name, got, "acme-team")
		}
		for key, value := range target.labels {
			if problems := validation.IsValidLabelValue(value); len(problems) > 0 {
				t.Errorf("%s label %q has invalid value %q: %v", target.name, key, value, problems)
			}
		}
	}
}

// Re-review #5 (F1): Kubernetes accepts an empty label value, but here it
// means the caller omitted the shared tenant label. Fail closed instead.
func TestBuildInitJobForTenantRepo_RejectsEmptyTenantLabel(t *testing.T) {
	_, err := buildInitJobForTenantRepo(
		"dev-tools",
		tenantRepoResourceNames{
			PVCName: "boop-acme-my-org-boop",
			InitJob: "boop-init-acme-my-org-boop",
		},
		tenantRepoIdentity{TenantID: "acme", Owner: "my-org", Name: "boop"},
		"main",
		"67890",
		initJobDashboard{URL: "http://dashboard", Token: "test-token"},
		"runner:dev", 5,
	)
	if err == nil {
		t.Fatal("build init job accepted an empty tenant label")
	}
}

// The builder keeps the review Job's installation-ID guard even if a
// future caller bypasses OnboardTenantRepo's tenant-row check.
func TestBuildInitJobForTenantRepo_RejectsInvalidInstallationID(t *testing.T) {
	for _, tc := range []struct {
		name           string
		installationID string
	}{
		{name: "empty"},
		{name: "zero", installationID: "0"},
		{name: "negative", installationID: "-1"},
		{name: "not an integer", installationID: "not-a-number"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := buildInitJobForTenantRepo(
				"dev-tools",
				tenantRepoResourceNames{
					PVCName: "boop-acme-my-org-boop",
					InitJob: "boop-init-acme-my-org-boop",
				},
				newTenantRepoIdentity("acme", "my-org", "boop"),
				"main",
				tc.installationID,
				initJobDashboard{URL: "http://dashboard", Token: "test-token"},
				"runner:dev", 5,
			)
			if err == nil {
				t.Fatal("build init job accepted an invalid installation ID")
			}
		})
	}
}

// 2026-10-23 review (F3): the PVC and the Lease used to derive the
// tenant label by splitting the resource name, which truncated a
// hyphenated tenant — the PVC said acme while the init Job said
// acme-team, so one kubectl label filter could not select both. All
// three resources now carry the same sanitized tenant value. The fixture's
// raw tenant ends in a dash, so passing it through instead of deriving the
// label cannot satisfy the assertions (re-review #5, F2).
func TestOnboardTenantRepo_TenantLabelConsistentAcrossResources(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme-team-")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme-team-", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-team--alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get pvc: %v", err)
	}
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), "boop-acme-team--alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-team--alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	want := "acme-team"
	for _, target := range []struct {
		name   string
		labels map[string]string
	}{
		{name: "pvc", labels: pvc.Labels},
		{name: "lease", labels: lease.Labels},
		{name: "init job", labels: job.Labels},
		{name: "init pod template", labels: job.Spec.Template.Labels},
	} {
		if got := target.labels["boop.qubit/tenant"]; got != want {
			t.Errorf("%s tenant label = %q, want %q", target.name, got, want)
		}
	}
}

// BOOP-107: the init Job must mount the tenant PVC at the
// same subPath the review Job mounts, so both see one
// working tree.
//
// The bug this pins is easy to reintroduce because the mount
// *path* (/work) was already identical — only the SubPath
// differed, and nothing asserted on it. With the SubPath
// missing, the init Job cloned to <pvc>/repo while reviews
// read <pvc>/<tenant>/<owner>-<name>/repo: the review path's
// empty-PVC probe then failed on every single review, so
// every review re-cloned and the init Job's clone plus its
// full LFS pull were never read by anyone.
//
// The assertion is written as init-mount == review-mount
// (both derived from pvcWorkMount / tenantRepoSubPath)
// rather than as a hardcoded string, so a future change to
// the on-PVC layout moves both sides together instead of
// silently diverging again.
func TestOnboardTenantRepo_InitJobSharesSubPathWithReviewJob(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}

	var got *corev1.VolumeMount
	for i := range job.Spec.Template.Spec.Containers[0].VolumeMounts {
		m := job.Spec.Template.Spec.Containers[0].VolumeMounts[i]
		if m.MountPath == workMountPath {
			got = &m
			break
		}
	}
	if got == nil {
		t.Fatalf("no volume mount at %s; got %+v", workMountPath, job.Spec.Template.Spec.Containers[0].VolumeMounts)
	}

	wantSubPath := tenantRepoSubPath("acme", "alpha", "boop")
	if got.SubPath != wantSubPath {
		t.Errorf("init /work SubPath = %q, want %q (this is the mismatch that made every review re-clone)", got.SubPath, wantSubPath)
	}

	// The real invariant: the init Job's /work mount and a
	// review Job's /work mount are the same mount. pvcWorkMount
	// is the review-side helper, so comparing against it keeps
	// the two from drifting if tenantRepoSubPath ever changes.
	reviewMount := pvcWorkMount("boop-acme-alpha-boop", wantSubPath)
	if got.Name != reviewMount.Name || got.SubPath != reviewMount.SubPath || got.MountPath != reviewMount.MountPath {
		t.Errorf("init mount %+v does not match review mount %+v", *got, reviewMount)
	}
	if got.SubPath == "" {
		t.Error("init /work SubPath is empty; the PVC root is mounted and reviews will not find the tree")
	}
}

// BOOP-14: CompleteTenantRepoOnboarding flips the
// tenant_repo row to "ready" and stamps last_synced_at.
func TestCompleteTenantRepoOnboarding(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()
	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if err := h.CompleteTenantRepoOnboarding(ctx, "acme", "alpha", "boop", "abc1234567890def"); err != nil {
		t.Fatalf("complete: %v", err)
	}
	got, err := h.store.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.OnboardingState != store.OnboardingReady {
		t.Errorf("state = %q, want ready", got.OnboardingState)
	}
	if got.LastSyncedSHA != "abc1234567890def" {
		t.Errorf("last_synced_sha = %q", got.LastSyncedSHA)
	}
	if got.LastSyncedAt == nil {
		t.Error("last_synced_at not stamped")
	}
}

// adminOnboardSessionToken mints a session JWT carrying the
// platform_admin claim (BOOP-75: the onboarding repos route
// gates on a platform admin, not the per-Job token).
func adminOnboardSessionToken(t *testing.T, secret string) string {
	t.Helper()
	sessions, err := auth.NewSessionManager(secret)
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	claims := auth.SessionClaims{}
	claims.Subject = "9090"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return tok
}

// BOOP-14: AdminOnboardTenantRepo returns the assigned
// names in the JSON response. The dashboard's admin UI
// reads this body to show "PVC created, Lease created,
// init Job submitted".
//
// BOOP-75: the route is registered under the session +
// platform-admin gate the rest of /api/admin/* uses; the
// test composes the middleware like main.go and
// authenticates with a session cookie.
func TestAdminOnboardTenantRepo_HappyPath(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: h.store}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/tenants/{id}/repos",
		authH.RequireSession(authH.RequirePlatformAdmin(h.AdminOnboardTenantRepo)))

	claims := auth.SessionClaims{}
	claims.Subject = "9090"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	body := `{"owner":"alpha","name":"boop"}`
	req := httptest.NewRequest("POST", "/api/admin/tenants/acme/repos", stringReader(body))
	req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	var resp OnboardTenantRepoResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.PVCName != "boop-acme-alpha-boop" {
		t.Errorf("pvc = %q", resp.PVCName)
	}
	if resp.OnboardingState != "provisioning" {
		t.Errorf("state = %q", resp.OnboardingState)
	}
}

// BOOP-75: a non-platform-admin session is 403 on the
// onboarding route — the former per-Job-token callers were
// operator-driven, and a dashboard session without the
// platform_admin claim never had admin privileges anywhere
// else on the prefix.
func TestAdminOnboardTenantRepo_NonAdminForbidden(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: h.store}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/tenants/{id}/repos",
		authH.RequireSession(authH.RequirePlatformAdmin(h.AdminOnboardTenantRepo)))
	claims := auth.SessionClaims{}
	claims.Subject = "777"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	body := `{"owner":"alpha","name":"boop"}`
	req := httptest.NewRequest("POST", "/api/admin/tenants/acme/repos", stringReader(body))
	req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", w.Code)
	}
}

// BOOP-14: AdminOnboardTenantRepo rejects missing
// owner/name in the body. The admin UI's form validation
// is client-side, but a CLI caller might bypass that.
func TestAdminOnboardTenantRepo_RejectsEmptyFields(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	for _, body := range []string{
		`{"owner":"","name":"boop"}`,
		`{"owner":"alpha","name":""}`,
		`{}`,
	} {
		req := httptest.NewRequest("POST", "/api/admin/tenants/acme/repos", stringReader(body))
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: adminOnboardSessionToken(t, "test-session-jwt-secret")})
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		// Only the handler is exercised here: with the
		// middleware composed in the happy-path test, this
		// subtest pins the field validation itself.
		h.AdminOnboardTenantRepo(w, req)
		if w.Code != http.StatusBadRequest {
			t.Errorf("body=%q: status = %d, want 400", body, w.Code)
		}
	}
}

// BOOP-14: InternalOnboardingComplete flips state to
// ready via the init Job's per-Job token. A wrong token
// is a 401.
func TestInternalOnboardingComplete_HappyPath(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/internal/onboarding/{tenant}/{owner}/{name}/complete", h.InternalOnboardingComplete)
	jobName := "boop-init-acme-alpha-boop"
	tok, err := mintJobToken(h.cfg.JobTokenSecret, jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	body := `{"head_sha":"deadbeef"}`
	req := httptest.NewRequest("POST", "/api/internal/onboarding/acme/alpha/boop/complete", stringReader(body))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	got, _ := h.store.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if got.OnboardingState != store.OnboardingReady {
		t.Errorf("state = %q", got.OnboardingState)
	}
	if got.LastSyncedSHA != "deadbeef" {
		t.Errorf("last_synced_sha = %q", got.LastSyncedSHA)
	}
}

// BOOP-14: a token minted for a different init Job is
// rejected — the gate's URL-segment :id anchor matches
// only the right Job's token.
func TestInternalOnboardingComplete_WrongTokenRejected(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/internal/onboarding/{tenant}/{owner}/{name}/complete", h.InternalOnboardingComplete)

	// Token minted for a different Job name.
	otherTok, _ := mintJobToken(h.cfg.JobTokenSecret, "boop-init-acme-alpha-other", time.Now().Add(time.Hour))
	req := httptest.NewRequest("POST", "/api/internal/onboarding/acme/alpha/boop/complete", stringReader("{}"))
	req.Header.Set("X-BOOP-Runner-Token", otherTok)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", w.Code)
	}
}

// stringReader is a tiny io.Reader wrapper for test
// bodies; pulls in "strings" only here so the test file
// does not need to import io at the top.
func stringReader(s string) *stringsReader {
	return &stringsReader{s: s}
}

type stringsReader struct {
	s string
	i int
}

func (r *stringsReader) Read(p []byte) (int, error) {
	if r.i >= len(r.s) {
		return 0, errEOF
	}
	n := copy(p, r.s[r.i:])
	r.i += n
	return n, nil
}

var errEOF = readEOF{}

type readEOF struct{}

func (readEOF) Error() string { return "EOF" }

// BOOP-394: resolveDefaultBranch fetches the repository's default
// branch through the App's installation client — the admin /
// tenant-console paths' resolution leg. The recording transport
// routes on URL path only, so the access-token mint and the repo
// GET both land on the same fixture.
func TestResolveDefaultBranch_ResolvesFromGitHub(t *testing.T) {
	s := storetest.Open(t)
	seedTenant(t, s, "acme") // seeds installation 67890
	rt := &recordingRoundTripper{}
	rt.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app/installations/67890/access_tokens":
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		case req.URL.Path == "/repos/alpha/boop":
			return jsonResp(200, `{"name":"boop","default_branch":"develop"}`), nil
		}
		return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	h := &Handler{
		cfg:      Config{JobTokenSecret: "test-job-token-secret"},
		store:    s,
		ghClient: boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints, HTTPClient: &http.Client{Transport: rt}}),
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	if got := h.resolveDefaultBranch(context.Background(), "acme", "alpha", "boop"); got != "develop" {
		t.Errorf("resolveDefaultBranch = %q, want develop", got)
	}
}

// BOOP-394: an unresolvable branch is "", never a guessed branch.
// The empty value hands OnboardTenantRepo the fallback chain
// (existing row, then main); returning "main" here would clobber a
// correct default_branch whenever GitHub is unreachable.
func TestResolveDefaultBranch_UnresolvableReturnsEmpty(t *testing.T) {
	s := storetest.Open(t)
	seedTenant(t, s, "acme")
	rt := &recordingRoundTripper{}
	rt.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app/installations/67890/access_tokens":
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		}
		return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	h := &Handler{
		cfg:      Config{JobTokenSecret: "test-job-token-secret"},
		store:    s,
		ghClient: boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints, HTTPClient: &http.Client{Transport: rt}}),
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	if got := h.resolveDefaultBranch(context.Background(), "acme", "alpha", "boop"); got != "" {
		t.Errorf("resolveDefaultBranch = %q, want empty on a failed resolution", got)
	}
	// No GitHub client configured at all is the same answer.
	h.ghClient = nil
	if got := h.resolveDefaultBranch(context.Background(), "acme", "alpha", "boop"); got != "" {
		t.Errorf("resolveDefaultBranch with no ghClient = %q, want empty", got)
	}
}

// BOOP-75: every route under /api/admin/* now runs the same
// dashboard-session + platform-admin gate. main.go wires
// RequireSession(RequirePlatformAdmin(h.AdminOnboardTenantRepo));
// these pin that composition: a platform-admin session is
// accepted past the gate (and proceeds to provisioning), a
// member session is 403 at the middleware, and a session
// token is required — the old in-handler per-Job token gate
// no longer decides this route.
func TestAdminOnboardTenantRepo_SessionGate(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")

	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{4242})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/tenants/{id}/repos",
		authH.RequireSession(authH.RequirePlatformAdmin(h.AdminOnboardTenantRepo)))

	doPost := func(tok string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/admin/tenants/acme/repos", stringReader(`{"owner":"alpha","name":"boop"}`))
		req.Header.Set("Content-Type", "application/json")
		if tok != "" {
			req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w
	}

	tok, err := sessions.Mint("acme", 4242, store.RoleAdmin)
	if err != nil {
		t.Fatalf("mint platform admin: %v", err)
	}
	if w := doPost(tok); w.Code != http.StatusAccepted {
		t.Errorf("platform admin status = %d, want 202; body=%s", w.Code, w.Body.String())
	}

	memberTok, err := sessions.Mint("acme", 777, store.RoleMember)
	if err != nil {
		t.Fatalf("mint member: %v", err)
	}
	if w := doPost(memberTok); w.Code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", w.Code)
	}

	if w := doPost(""); w.Code != http.StatusUnauthorized {
		t.Errorf("no session status = %d, want 401", w.Code)
	}
}

// failingTenantRepoReader faults GetTenantRepo so the onboarding
// tests can reach the failed-row-read arm of the branch fallback
// (PR #704 review): the contract under test is what onboarding
// does when the row read fails while the row itself exists — a
// transient store failure the concrete store type cannot produce
// on demand. Mirrors failingPendingReviewReader, the pendingReads
// seam's test double. The seam is read-only: writes still run
// against the real store, and the store's empty-means-no-change
// guard — not the seam — decides what a conflicting row keeps.
type failingTenantRepoReader struct {
	inner *store.Store
	err   error
}

func (f *failingTenantRepoReader) GetTenantRepo(ctx context.Context, tenantID, owner, name string) (store.TenantRepo, error) {
	if f.err != nil {
		return store.TenantRepo{}, f.err
	}
	return f.inner.GetTenantRepo(ctx, tenantID, owner, name)
}

// newCapturingOnboardingHandler builds a Handler wired like
// newOnboardingHandler but routes the structured log output into
// a buffer the test can assert on — the default handler discards
// it, so removing a diagnostic or one of its fields would
// otherwise still pass (PR #704 review, F2).
func newCapturingOnboardingHandler(t *testing.T) (*Handler, *fake.Clientset, *bytes.Buffer) {
	t.Helper()
	s := storetest.Open(t)
	kube := fake.NewSimpleClientset()
	buf := &bytes.Buffer{}
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          s,
		kube:           kube,
		jobTokenMinter: stubJobInstallationToken,
		logger:         slog.New(slog.NewJSONHandler(buf, nil)),
	}, kube, buf
}

// findLogLine decodes the captured JSON log lines and returns the
// first one whose msg matches, failing the test when absent.
func findLogLine(t *testing.T, buf *bytes.Buffer, msg string) map[string]any {
	t.Helper()
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("decode log line %q: %v", line, err)
		}
		if m["msg"] == msg {
			return m
		}
	}
	t.Fatalf("no log line with msg %q in:\n%s", msg, buf.String())
	return nil
}

// initJobBaseRef returns the init Job's PR_BASE_REF value, failing
// the test when the env var is absent — the found-flag pattern, so
// a dropped or renamed key cannot pass silently (PR #704 review).
func initJobBaseRef(t *testing.T, job *batchv1.Job) string {
	t.Helper()
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "PR_BASE_REF" {
			return e.Value
		}
	}
	t.Fatalf("init job has no PR_BASE_REF env var: %+v", job.Spec.Template.Spec.Containers[0].Env)
	return ""
}

// assertNoLogLine fails the test when a line with msg was
// captured — the inverse of findLogLine, for pinning that a clean
// resolution emitted no fallback noise.
func assertNoLogLine(t *testing.T, buf *bytes.Buffer, msg string) {
	t.Helper()
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if raw == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			continue
		}
		if m["msg"] == msg {
			t.Fatalf("unexpected log line %q: %s", msg, raw)
		}
	}
}

// logField renders a decoded slog JSON field for comparison — the
// handler emits numbers as float64 regardless of the source type.
func logField(t *testing.T, line map[string]any, key string) string {
	t.Helper()
	v, ok := line[key]
	if !ok {
		t.Fatalf("log line %+v has no %q field", line, key)
	}
	return fmt.Sprint(v)
}

// PR #704 review, F2: resolveDefaultBranch's failure warns only
// matter if a test can see them. Every failure return is pinned
// with its message and fields.
func TestResolveDefaultBranch_FailureLogs(t *testing.T) {
	s := storetest.Open(t)
	ctx := context.Background()

	t.Run("no github client", func(t *testing.T) {
		buf := &bytes.Buffer{}
		h := &Handler{store: s, logger: slog.New(slog.NewJSONHandler(buf, nil))}
		if got := h.resolveDefaultBranch(ctx, "acme", "alpha", "boop"); got != "" {
			t.Fatalf("resolveDefaultBranch = %q, want empty", got)
		}
		line := findLogLine(t, buf, "resolve default branch: no github client or store")
		for key, want := range map[string]string{"tenant": "acme", "owner": "alpha", "name": "boop"} {
			if got := logField(t, line, key); got != want {
				t.Errorf("log %s = %q, want %q", key, got, want)
			}
		}
	})

	t.Run("read tenant failed", func(t *testing.T) {
		// A bogus tenant id drives GetTenant to ErrUnknownTenant —
		// no store seam needed (PR #704 review: this arm is
		// pinnable with the recording client).
		buf := &bytes.Buffer{}
		priv, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatalf("rsa.GenerateKey: %v", err)
		}
		endpoints, err := boopgithub.FromBase("http://github.test")
		if err != nil {
			t.Fatalf("FromBase: %v", err)
		}
		h := &Handler{
			store:    s,
			logger:   slog.New(slog.NewJSONHandler(buf, nil)),
			ghClient: boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints}),
		}
		if got := h.resolveDefaultBranch(ctx, "ghost", "alpha", "boop"); got != "" {
			t.Fatalf("resolveDefaultBranch = %q, want empty", got)
		}
		line := findLogLine(t, buf, "resolve default branch: read tenant")
		for key, want := range map[string]string{"tenant": "ghost", "owner": "alpha", "name": "boop"} {
			if got := logField(t, line, key); got != want {
				t.Errorf("log %s = %q, want %q", key, got, want)
			}
		}
		if got := logField(t, line, "err"); got == "" {
			t.Error("log err is empty; the read failure must ride the line")
		}
	})

	t.Run("tenant has no installation", func(t *testing.T) {
		appID := int64(0)
		if _, err := s.UpsertTenant(ctx, store.Tenant{
			ID: "noapp", DisplayName: "noapp", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
			GitHubAppID: &appID, StorageQuotaGB: 5,
		}); err != nil {
			t.Fatalf("seed tenant: %v", err)
		}
		buf := &bytes.Buffer{}
		priv, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatalf("rsa.GenerateKey: %v", err)
		}
		endpoints, err := boopgithub.FromBase("http://github.test")
		if err != nil {
			t.Fatalf("FromBase: %v", err)
		}
		h := &Handler{
			store:    s,
			logger:   slog.New(slog.NewJSONHandler(buf, nil)),
			ghClient: boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints}),
		}
		if got := h.resolveDefaultBranch(ctx, "noapp", "alpha", "boop"); got != "" {
			t.Fatalf("resolveDefaultBranch = %q, want empty", got)
		}
		line := findLogLine(t, buf, "resolve default branch: tenant has no github installation")
		if got := logField(t, line, "tenant"); got != "noapp" {
			t.Errorf("log tenant = %q, want noapp", got)
		}
	})

	t.Run("github call failed", func(t *testing.T) {
		seedTenant(t, s, "acme") // installation 67890
		buf := &bytes.Buffer{}
		rt := &recordingRoundTripper{}
		rt.handler = func(req *http.Request) (*http.Response, error) {
			switch {
			case req.URL.Path == "/app/installations/67890/access_tokens":
				return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
			}
			return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
		}
		priv, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatalf("rsa.GenerateKey: %v", err)
		}
		endpoints, err := boopgithub.FromBase("http://github.test")
		if err != nil {
			t.Fatalf("FromBase: %v", err)
		}
		h := &Handler{
			store:    s,
			logger:   slog.New(slog.NewJSONHandler(buf, nil)),
			ghClient: boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints, HTTPClient: &http.Client{Transport: rt}}),
		}
		if got := h.resolveDefaultBranch(ctx, "acme", "alpha", "boop"); got != "" {
			t.Fatalf("resolveDefaultBranch = %q, want empty", got)
		}
		line := findLogLine(t, buf, "resolve default branch: github call failed")
		for key, want := range map[string]string{"tenant": "acme", "owner": "alpha", "name": "boop", "installation": "67890"} {
			if got := logField(t, line, key); got != want {
				t.Errorf("log %s = %q, want %q", key, got, want)
			}
		}
		if got := logField(t, line, "err"); got == "" {
			t.Error("log err is empty; the GitHub failure must ride the line")
		}
	})
}

// PR #704 review (round 2): no test reached the failed-row-read
// arm of the branch fallback — the concrete store type has no
// seam to force a read error. The tenantRepoReads seam plus the
// capturing logger pins both the outcome and the log line, and
// the guard the arm exists for: when the GitHub lookup and the
// row read both fail, the Job clones the "main" last resort while
// a row the read could not see keeps its recorded branch — the
// store's empty-means-no-change guard decides, not the guess.
func TestOnboardTenantRepo_FaultingRowReadDefersToStoreGuard(t *testing.T) {
	s := storetest.Open(t)
	seedTenant(t, s, "acme")
	// The row the installation path wrote: the value a transient
	// read failure must not let the fallback rewrite.
	if _, err := s.UpsertTenantRepo(context.Background(), store.TenantRepo{
		TenantID:        "acme",
		Owner:           "alpha",
		Name:            "boop",
		DefaultBranch:   "develop",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed row: %v", err)
	}

	h, kube, buf := newCapturingOnboardingHandler(t)
	h.store = s

	// GitHub leg fails (the outage half of the double failure)…
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	rt := &recordingRoundTripper{}
	rt.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app/installations/67890/access_tokens":
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		}
		return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
	}
	h.ghClient = boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints, HTTPClient: &http.Client{Transport: rt}})
	// …and the row read fails (the store half).
	h.tenantRepoReads = &failingTenantRepoReader{inner: s, err: errors.New("injected tenant-repo read failure")}

	out, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}

	// The Job clones the chain's last resort…
	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, job); baseRef != "main" {
		t.Errorf("PR_BASE_REF = %q, want main (the chain's last resort)", baseRef)
	}
	// …while the row keeps the branch the read could not see.
	if out.DefaultBranch != "develop" {
		t.Errorf("returned default_branch = %q, want develop (the store guard kept it)", out.DefaultBranch)
	}
	row, err := s.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get row: %v", err)
	}
	if row.DefaultBranch != "develop" {
		t.Errorf("row default_branch = %q, want develop (a guessed main would have rewritten it)", row.DefaultBranch)
	}

	// The logs carry the double failure with its context: the
	// GitHub leg names the installation and the error, the row
	// read names its error, and the row-value arm never fired.
	line := findLogLine(t, buf, "resolve default branch: github call failed")
	if got := logField(t, line, "installation"); got != "67890" {
		t.Errorf("log installation = %q, want 67890", got)
	}
	if got := logField(t, line, "err"); got == "" {
		t.Error("github-call-failed log has an empty err")
	}
	line = findLogLine(t, buf, "onboarding: tenant_repo read failed; default branch falls back to main")
	if got := logField(t, line, "err"); got != "injected tenant-repo read failure" {
		t.Errorf("log err = %q, want the injected failure", got)
	}
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			continue
		}
		if m["msg"] == "onboarding: default branch unresolved; using the row's recorded value" {
			t.Fatalf("row-value arm fired on a failed read: %s", raw)
		}
	}
}

// PR #704 review, F1: a genuinely absent row and a failed read
// must land in distinguishable log lines. The no-row arm runs on
// the same chain with the seam unwired.
func TestOnboardTenantRepo_NoRowFallbackLog(t *testing.T) {
	h, kube, buf := newCapturingOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", ""); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	line := findLogLine(t, buf, "onboarding: no tenant_repo row; default branch falls back to main")
	if _, hasErr := line["err"]; hasErr {
		t.Errorf("no-row log carries an err field: %+v", line)
	}
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{}); err != nil {
		t.Fatalf("get init job: %v", err)
	}
}

// PR #704 review: every fallback test drove the GitHub leg into
// failure, so a regression that made rowBranch always return empty
// would keep the suite green — and a renamed default branch would
// then stop updating the column. This pins the success path: the
// GitHub leg resolves, the Job clones the resolution, and the row
// write carries it, so a row recorded under an older branch
// updates to the repo's current truth.
func TestOnboardTenantRepo_GitHubResolutionWritesRow(t *testing.T) {
	s := storetest.Open(t)
	seedTenant(t, s, "acme") // installation 67890
	// A row from a prior onboarding, recorded under the old branch.
	if _, err := s.UpsertTenantRepo(context.Background(), store.TenantRepo{
		TenantID:        "acme",
		Owner:           "alpha",
		Name:            "boop",
		DefaultBranch:   "main",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed row: %v", err)
	}

	h, kube, buf := newCapturingOnboardingHandler(t)
	h.store = s
	// GitHub resolves the repo's NEW default branch — the rename case.
	rt := &recordingRoundTripper{}
	rt.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app/installations/67890/access_tokens":
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		case req.URL.Path == "/repos/alpha/boop":
			return jsonResp(200, `{"name":"boop","default_branch":"trunk"}`), nil
		}
		return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	h.ghClient = boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints, HTTPClient: &http.Client{Transport: rt}})

	out, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}

	job, err := kube.BatchV1().Jobs("dev-tools").Get(context.Background(), "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get init job: %v", err)
	}
	if baseRef := initJobBaseRef(t, job); baseRef != "trunk" {
		t.Errorf("PR_BASE_REF = %q, want trunk (the GitHub resolution)", baseRef)
	}
	if out.DefaultBranch != "trunk" {
		t.Errorf("returned default_branch = %q, want trunk", out.DefaultBranch)
	}
	row, err := s.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get row: %v", err)
	}
	if row.DefaultBranch != "trunk" {
		t.Errorf("row default_branch = %q, want trunk (the resolution writes; a rename must update the column)", row.DefaultBranch)
	}
	// A clean resolution emits no fallback noise.
	assertNoLogLine(t, buf, "resolve default branch: github call failed")
	assertNoLogLine(t, buf, "onboarding: default branch unresolved; using the row's recorded value")
	assertNoLogLine(t, buf, "onboarding: tenant_repo read failed; default branch falls back to main")
	assertNoLogLine(t, buf, "onboarding: no tenant_repo row; default branch falls back to main")
}

// The claim requests RWX, which decides which StorageClasses can bind
// it. An unset class must stay unset (nil, not "") so the cluster
// default applies; a configured class must be written through. On a
// cluster whose default provisioner is ReadWriteOnce-only, "unset"
// leaves the claim Pending forever and onboarding hangs with nothing
// on screen to explain it — which is why the class is configurable.
func TestOnboardTenantRepo_PVCStorageClass(t *testing.T) {
	t.Run("unset keeps the cluster default", func(t *testing.T) {
		h, kube := newOnboardingHandler(t)
		seedTenant(t, h.store, "acme")
		if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
			t.Fatalf("onboard: %v", err)
		}
		pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-alpha-boop", metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get pvc: %v", err)
		}
		if pvc.Spec.StorageClassName != nil {
			t.Errorf("storageClassName = %q, want unset", *pvc.Spec.StorageClassName)
		}
	})

	t.Run("configured is written through", func(t *testing.T) {
		h, kube := newOnboardingHandler(t)
		h.cfg.TenantPVCStorageClass = "nfs-client"
		seedTenant(t, h.store, "acme")
		if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
			t.Fatalf("onboard: %v", err)
		}
		pvc, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(context.Background(), "boop-acme-alpha-boop", metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get pvc: %v", err)
		}
		if pvc.Spec.StorageClassName == nil || *pvc.Spec.StorageClassName != "nfs-client" {
			t.Errorf("storageClassName = %v, want nfs-client", pvc.Spec.StorageClassName)
		}
	})
}

// Resync is the recovery path for a failed onboarding, and the init Job
// name is deterministic because the completion callback's token is
// anchored to it. A finished Job must therefore be replaced, not
// treated as "already exists, nothing to do": that turned resync into a
// silent no-op for the whole hour the Job outlived its TTL, while the
// row went back to "provisioning" with nothing that would ever finish.
func TestOnboardTenantRepo_ResyncReplacesFinishedInitJob(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()
	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("first onboard: %v", err)
	}

	// The shape K8s leaves behind after an init pod dies.
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	job.Status.Failed = 1
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:    batchv1.JobFailed,
		Status:  corev1.ConditionTrue,
		Message: "deadline exceeded",
	}}
	if _, err := kube.BatchV1().Jobs("dev-tools").UpdateStatus(ctx, job, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("update job status: %v", err)
	}

	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("resync: %v", err)
	}
	replaced, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get replaced job: %v", err)
	}
	if jobIsTerminal(replaced) {
		t.Errorf("init job still terminal after resync: status = %+v", replaced.Status)
	}
}

// A running init Job is a genuine in-flight onboarding: resync must
// leave it alone rather than delete the clone it is in the middle of.
func TestOnboardTenantRepo_ResyncKeepsRunningInitJob(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()
	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("first onboard: %v", err)
	}
	// A marker, not CreationTimestamp: buildInitJobForTenantRepo sets
	// none and the fake clientset's tracker assigns none either, so
	// both Jobs carry the zero time and comparing them could never
	// fail — a guard that a destructive regression would pass.
	before, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	before.Annotations["regression-marker"] = "original"
	if _, err := kube.BatchV1().Jobs("dev-tools").Update(ctx, before, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("mark job: %v", err)
	}

	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("resync: %v", err)
	}
	after, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job after resync: %v", err)
	}
	if after.Annotations["regression-marker"] != "original" {
		t.Error("running init Job was replaced: a fresh Job would not carry the marker")
	}
}

// The completion callback updates the row by key and treats a missing
// row as a no-op. A Job that finished before the row existed would
// therefore report success into nothing and leave the row
// "provisioning" forever, so the row has to be written first.
func TestOnboardTenantRepo_RowExistsBeforeInitJob(t *testing.T) {
	h, kube := newOnboardingHandler(t)
	seedTenant(t, h.store, "acme")
	var rowFound bool
	kube.PrependReactor("create", "jobs", func(k8stesting.Action) (bool, runtime.Object, error) {
		_, err := h.store.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
		rowFound = err == nil
		return false, nil, nil
	})
	if _, err := h.OnboardTenantRepo(context.Background(), "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if !rowFound {
		t.Error("tenant_repo row did not exist when the init Job was created")
	}
}
