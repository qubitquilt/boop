package webhook

// BOOP-551: the isolated mode's composition.
//
// The mode is only useful if the pieces that carry it actually carry
// it. These tests drive the two intent-resolution surfaces — the
// delivery path and the re-run path — and assert the fields the Job
// builder consumes, rather than hand-building templateVars and
// hoping the wiring matches.
//
// The mode's canonical statement is in repo_mode.go. These tests are
// its executable half: the mode reaches the Job, and the mode's
// Lease decision is the mode's whole point.

import (
	"context"
	"strings"
	"testing"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// seedReadyTenantRepo gives the tenant a repo whose onboarding is
// done, with a PVC and a Lease name — the shape a review's submit
// path resolves.
func seedReadyTenantRepo(t *testing.T, s *store.Store, tenantID, owner, name string) {
	t.Helper()
	if _, err := s.UpsertTenantRepo(context.Background(), store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            name,
		PVCName:         "boop-" + tenantID + "-" + owner + "-" + name,
		LeaseName:       "boop-" + tenantID + "-" + owner + "-" + name + "-lock",
		DefaultBranch:   "main",
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant repo: %v", err)
	}
}

// The delivery path: the mode reaches the intent, the tenant's quota
// comes with it, and the intent carries NO Lease — because nothing
// two reviews of one repository share needs a serialisation lock.
func TestBOOP551_TheIsolatedDeliveryTakesNoLease(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	seedReadyTenantRepo(t, st, "acme", "acme", "boop")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.RepoMode = RepoModeIsolated

	resolved, _, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
		delivery:         "delivery-boop-551-isolated",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   67890,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	intent := resolved.Intent
	if !intent.Isolated {
		t.Errorf("the intent is not marked isolated")
	}
	if intent.LeaseName != "" {
		t.Errorf("the isolated mode carries the Lease %q; it must carry none", intent.LeaseName)
	}
	// The tenant's quota sizes the private work volume, so it has to
	// ride the intent. seedTenant stores a quota of 5.
	if intent.StorageQuotaGB != 5 {
		t.Errorf("storage quota = %d, want the tenant's 5", intent.StorageQuotaGB)
	}
	// The PVC still comes with the intent: it carries the cache.
	if intent.PVCName == "" {
		t.Errorf("the isolated mode resolved no PVC; the cache lives on it")
	}
}

// The shared mode keeps the Lease. Without this, the isolated case
// would pass because the resolution never produces one.
func TestBOOP551_TheSharedDeliveryKeepsTheLease(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	seedReadyTenantRepo(t, st, "acme", "acme", "boop")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	resolved, _, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
		delivery:         "delivery-boop-551-shared",
		owner:            "acme",
		repo:             "boop",
		number:           7,
		headSHA:          "aaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   67890,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	intent := resolved.Intent
	if intent.Isolated {
		t.Errorf("the shared mode resolved an isolated intent")
	}
	if !strings.HasSuffix(intent.LeaseName, "-lock") {
		t.Errorf("the shared mode lost the repo Lease: %q", intent.LeaseName)
	}
}

// The re-run path resolves its own intent, so the mode has to reach
// it too — otherwise a re-run would check out into the shared
// directory while the review it re-runs checks out into a private
// one.
func TestBOOP551_TheIsolatedRerunResolvesThePVC(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	seedReadyTenantRepo(t, st, "acme", "acme", "boop")
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.RepoMode = RepoModeIsolated

	prior := store.Run{
		ID:             "boop-review-acme-boop-abc",
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: 67890,
		Facet:          store.ProfileReview,
		Attempt:        0,
	}
	if _, err := st.UpsertRun(ctx, prior); err != nil {
		t.Fatalf("UpsertRun: %v", err)
	}

	resolved, err := h.resolveIntentFromPriorRun(ctx, prior, "operator asked", RerunTarget{})
	if err != nil {
		t.Fatalf("resolveIntentFromPriorRun: %v", err)
	}
	if !resolved.Intent.Isolated {
		t.Errorf("the re-run is not marked isolated")
	}
	if resolved.Intent.PVCName == "" {
		t.Errorf("the re-run resolved no PVC; the cache lives on it")
	}
	if resolved.Intent.StorageQuotaGB != 5 {
		t.Errorf("storage quota = %d, want the tenant's 5", resolved.Intent.StorageQuotaGB)
	}
	// A re-run takes no Lease whatever the mode: it is operator
	// initiated and may run while the review it re-runs is going.
	if resolved.Intent.LeaseName != "" {
		t.Errorf("the re-run carries the Lease %q; it must carry none", resolved.Intent.LeaseName)
	}
}

// A tenant whose quota cannot be read gets a volume with NO size
// limit — not a limit of zero. An explicit zero quantity is not the
// same thing as an absent limit, and the kubelet's treatment of a
// zero size limit is not something this repository can verify.
func TestBOOP551_AQuotaOfZeroCarriesNoSizeLimit(t *testing.T) {
	vol := isolatedWorkVolume(0)
	if vol.EmptyDir == nil {
		t.Fatalf("the private work volume is not an emptyDir")
	}
	if vol.EmptyDir.SizeLimit != nil {
		t.Errorf("a quota of 0 wrote the size limit %v; it must write none", vol.EmptyDir.SizeLimit)
	}
	// A real quota still writes one.
	withQuota := isolatedWorkVolume(30)
	if withQuota.EmptyDir.SizeLimit == nil {
		t.Errorf("a quota of 30 wrote no size limit")
	}
}

// The quota lookup's fallback is "no limit", and it says so.
func TestBOOP551_TheStorageQuotaFallbackIsNoLimit(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	kube := kubefake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	if got := h.tenantStorageQuotaGB(ctx, ""); got != 0 {
		t.Errorf("an empty tenant id resolved the quota %d, want 0", got)
	}
	if got := h.tenantStorageQuotaGB(ctx, "no-such-tenant"); got != 0 {
		t.Errorf("an unknown tenant resolved the quota %d, want 0", got)
	}
}
