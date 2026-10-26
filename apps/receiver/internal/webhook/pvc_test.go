package webhook

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-15: tenantRepoSubPath is the load-bearing link
// between the tenant_repo row's natural key and the K8s
// VolumeMount subPath. A future change to the on-PVC
// layout (e.g. different naming convention) lands here.
func TestTenantRepoSubPath(t *testing.T) {
	cases := []struct {
		tenant, owner, name, want string
	}{
		{"acme", "alpha", "boop", "acme/alpha-boop"},
		{"bravo", "q-x", "y", "bravo/q-x-y"},
		{"", "a", "b", "/a-b"}, // edge: empty tenant — handler must reject upstream
	}
	for _, c := range cases {
		got := tenantRepoSubPath(c.tenant, c.owner, c.name)
		if got != c.want {
			t.Errorf("(%q, %q, %q) = %q, want %q", c.tenant, c.owner, c.name, got, c.want)
		}
	}
}

// BOOP-15: PVCName empty → legacy EmptyDir mount; PVCName
// non-empty → PVC-backed mount with subPath. The VolumeMount's
// Name field has to match the Volume's Name field; the helper
// returns both halves that buildJob stitches together.
func TestPVCWorkMount(t *testing.T) {
	empty := pvcWorkMount("", "")
	if empty.Name != workVolume {
		t.Errorf("empty: name = %q, want %q (legacy EmptyDir)", empty.Name, workVolume)
	}
	if empty.MountPath != workMountPath {
		t.Errorf("empty: mount = %q, want %q", empty.MountPath, workMountPath)
	}
	if empty.SubPath != "" {
		t.Errorf("empty: subPath = %q, want empty", empty.SubPath)
	}
	pvc := pvcWorkMount("boop-acme-alpha-boop", "acme/alpha-boop")
	if pvc.Name != tenantRepoVolume {
		t.Errorf("pvc: name = %q, want %q", pvc.Name, tenantRepoVolume)
	}
	if pvc.MountPath != workMountPath {
		t.Errorf("pvc: mount = %q, want %q", pvc.MountPath, workMountPath)
	}
	if pvc.SubPath != "acme/alpha-boop" {
		t.Errorf("pvc: subPath = %q, want acme/alpha-boop", pvc.SubPath)
	}
}

// BOOP-15: the Volume helper matches the mount helper. Empty
// PVCName → EmptyDir (legacy single-tenant); non-empty →
// PVC-backed with the same Name as the mount.
func TestPVCWorkVolume(t *testing.T) {
	empty := pvcWorkVolume("", "")
	if empty.Name != workVolume {
		t.Errorf("empty: name = %q, want %q", empty.Name, workVolume)
	}
	if empty.VolumeSource.EmptyDir == nil {
		t.Errorf("empty: EmptyDir source is nil; want non-nil")
	}
	pvc := pvcWorkVolume("boop-acme-alpha-boop", "acme/alpha-boop")
	if pvc.Name != tenantRepoVolume {
		t.Errorf("pvc: name = %q, want %q", pvc.Name, tenantRepoVolume)
	}
	if pvc.PersistentVolumeClaim == nil {
		t.Fatal("pvc: PersistentVolumeClaim source is nil")
	}
	if pvc.PersistentVolumeClaim.ClaimName != "boop-acme-alpha-boop" {
		t.Errorf("pvc: ClaimName = %q, want boop-acme-alpha-boop", pvc.PersistentVolumeClaim.ClaimName)
	}
}

// BOOP-15: empty PVCName produces empty env vars so the
// runner's Ctx sees tenantRepo=null and falls into the
// legacy clone-only branch. Non-empty PVCName produces
// BOOP_TENANT_REPO + BOOP_REPO_MOUNT_PATH with the
// subPath and the mount root.
func TestTenantPVCJobEnvVars(t *testing.T) {
	empty := tenantPVCJobEnvVars("", "")
	if len(empty) != 2 {
		t.Fatalf("empty: len = %d, want 2", len(empty))
	}
	for _, e := range empty {
		if e.Value != "" {
			t.Errorf("empty %s = %q, want empty", e.Name, e.Value)
		}
	}
	pvc := tenantPVCJobEnvVars("boop-acme-alpha-boop", "acme/alpha-boop")
	if len(pvc) != 2 {
		t.Fatalf("pvc: len = %d, want 2", len(pvc))
	}
	got := map[string]string{}
	for _, e := range pvc {
		got[e.Name] = e.Value
	}
	if got["BOOP_TENANT_REPO"] != "acme/alpha-boop" {
		t.Errorf("BOOP_TENANT_REPO = %q, want acme/alpha-boop", got["BOOP_TENANT_REPO"])
	}
	if got["BOOP_REPO_MOUNT_PATH"] != workMountPath {
		t.Errorf("BOOP_REPO_MOUNT_PATH = %q, want %q", got["BOOP_REPO_MOUNT_PATH"], workMountPath)
	}
}

// BOOP-15: buildJob wires the PVC into the Job spec when
// templateVars.PVCName is set. The VolumeMount at /work
// uses the subPath; the Volume declares the PVC claim.
func TestBuildJob_TenantPVC(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:          "alpha",
		Repo:           "boop",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "ghcr.io/example/boop-runner:dev",
		InstallationID: "1234",
		ReviewNumber:   "1",
		BotLogin:       "booppr[bot]",
		JobTokenSecret: "test-secret",
		PVCName:        "boop-acme-alpha-boop",
		PVCSubPath:     "acme/alpha-boop",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	// Locate the work mount.
	var found bool
	for _, m := range job.Spec.Template.Spec.Containers[0].VolumeMounts {
		if m.Name == tenantRepoVolume {
			found = true
			if m.SubPath != "acme/alpha-boop" {
				t.Errorf("mount SubPath = %q, want acme/alpha-boop", m.SubPath)
			}
			if m.MountPath != workMountPath {
				t.Errorf("mount MountPath = %q, want %q", m.MountPath, workMountPath)
			}
		}
	}
	if !found {
		t.Errorf("tenant-repo VolumeMount missing; mounts: %+v", job.Spec.Template.Spec.Containers[0].VolumeMounts)
	}
	// Locate the PVC Volume.
	var foundVol bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == tenantRepoVolume {
			foundVol = true
			if v.PersistentVolumeClaim == nil {
				t.Fatal("Volume PersistentVolumeClaim source is nil")
			}
			if v.PersistentVolumeClaim.ClaimName != "boop-acme-alpha-boop" {
				t.Errorf("Volume ClaimName = %q, want boop-acme-alpha-boop", v.PersistentVolumeClaim.ClaimName)
			}
		}
	}
	if !foundVol {
		t.Errorf("tenant-repo Volume missing; volumes: %+v", job.Spec.Template.Spec.Volumes)
	}
	// The legacy work volume must NOT be present when
	// the PVC is wired — having both would shadow the
	// PVC mount inside the pod.
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == workVolume {
			t.Errorf("legacy EmptyDir work volume is still present alongside the PVC")
		}
	}
	// Env vars carry the tenantRepo triple.
	var foundRepo, foundMount bool
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_TENANT_REPO" {
			foundRepo = true
			if e.Value != "acme/alpha-boop" {
				t.Errorf("BOOP_TENANT_REPO = %q, want acme/alpha-boop", e.Value)
			}
		}
		if e.Name == "BOOP_REPO_MOUNT_PATH" {
			foundMount = true
			if e.Value != workMountPath {
				t.Errorf("BOOP_REPO_MOUNT_PATH = %q, want %q", e.Value, workMountPath)
			}
		}
	}
	if !foundRepo {
		t.Error("BOOP_TENANT_REPO env var missing")
	}
	if !foundMount {
		t.Error("BOOP_REPO_MOUNT_PATH env var missing")
	}
}

// BOOP-15: legacy single-tenant path (no PVC) keeps the
// EmptyDir work volume and emits empty BOOP_TENANT_REPO
// / BOOP_REPO_MOUNT_PATH env vars.
func TestBuildJob_LegacyEmptyDir(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:          "alpha",
		Repo:           "boop",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		Image:          "ghcr.io/example/boop-runner:dev",
		InstallationID: "1234",
		ReviewNumber:   "1",
		BotLogin:       "booppr[bot]",
		JobTokenSecret: "test-secret",
		// PVCName + PVCSubPath empty.
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	// The legacy work volume must be present.
	var foundEmpty bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == workVolume {
			foundEmpty = true
			if v.PersistentVolumeClaim != nil {
				t.Error("legacy work Volume is unexpectedly PVC-backed")
			}
		}
	}
	if !foundEmpty {
		t.Error("legacy work Volume missing")
	}
	// The tenant-repo Volume must NOT be present.
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == tenantRepoVolume {
			t.Error("tenant-repo Volume should not appear in the legacy path")
		}
	}
	// Env vars are empty strings so the runner's Ctx sees
	// tenantRepo=null.
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_TENANT_REPO" {
			if e.Value != "" {
				t.Errorf("BOOP_TENANT_REPO = %q, want empty in legacy path", e.Value)
			}
		}
		if e.Name == "BOOP_REPO_MOUNT_PATH" {
			if e.Value != "" {
				t.Errorf("BOOP_REPO_MOUNT_PATH = %q, want empty in legacy path", e.Value)
			}
		}
	}
}

// BOOP-15: resolveTenantPVCLease happy path — tenant
// + repo row present + ready. BOOP-16 widened the
// return shape to also carry the Lease name; the PVC +
// subPath fields stay the same.
func TestResolveTenantPVC_HappyPath(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	appID := int64(12345)
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if err := h.store.MarkOnboardingState(ctx, "acme", "alpha", "boop", store.OnboardingReady); err != nil {
		t.Fatalf("mark ready: %v", err)
	}
	pvc, subPath, lease := h.resolveTenantPVCLease(ctx, 12345, "alpha", "boop")
	if pvc == "" {
		t.Fatal("pvc empty; expected boop-acme-alpha-boop")
	}
	if subPath != "acme/alpha-boop" {
		t.Errorf("subPath = %q, want acme/alpha-boop", subPath)
	}
	if lease != "boop-acme-alpha-boop-lock" {
		t.Errorf("lease = %q, want boop-acme-alpha-boop-lock", lease)
	}
}

// BOOP-15: a tenant_repo row exists but onboarding_state
// is not "ready". resolveTenantPVCLease returns empty
// strings.
func TestResolveTenantPVC_NotReady(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	appID := int64(12345)
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	// onboarding_state is "provisioning" — resolveTenantPVCLease
	// must return empty.
	pvc, subPath, lease := h.resolveTenantPVCLease(ctx, 12345, "alpha", "boop")
	if pvc != "" || subPath != "" || lease != "" {
		t.Errorf("pvc = %q, subPath = %q, lease = %q; want all empty (state != ready)", pvc, subPath, lease)
	}
}

// BOOP-15: missing tenant_repo row (the per-repo "not
// onboarded" case). The receiver falls back to the legacy
// clone path.
func TestResolveTenantPVC_TenantRepoMissing(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	appID := int64(12345)
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// No OnboardTenantRepo call — tenant_repo row does
	// not exist.
	pvc, subPath, lease := h.resolveTenantPVCLease(ctx, 12345, "alpha", "boop")
	if pvc != "" || subPath != "" || lease != "" {
		t.Errorf("pvc = %q, subPath = %q, lease = %q; want all empty", pvc, subPath, lease)
	}
}

// BOOP-15: unknown installation_id (no tenant row).
func TestResolveTenantPVC_UnknownInstallation(t *testing.T) {
	h, _ := newOnboardingHandler(t)
	ctx := context.Background()
	pvc, subPath, lease := h.resolveTenantPVCLease(ctx, 99999, "alpha", "boop")
	if pvc != "" || subPath != "" || lease != "" {
		t.Errorf("pvc = %q, subPath = %q, lease = %q; want all empty", pvc, subPath, lease)
	}
}

// BOOP-15: store disabled (DBPath empty) returns empty.
func TestResolveTenantPVC_StoreDisabled(t *testing.T) {
	h := &Handler{
		cfg:    Config{WebhookSecret: "x", JobTokenSecret: "x"},
		store:  nil,
		logger: slogDiscard(),
	}
	pvc, subPath, lease := h.resolveTenantPVCLease(context.Background(), 1, "alpha", "boop")
	if pvc != "" || subPath != "" || lease != "" {
		t.Errorf("pvc = %q, subPath = %q, lease = %q; want all empty", pvc, subPath, lease)
	}
}

// slogDiscard returns a logger that drops every record.
// Tests use it to silence the warn-log calls inside
// resolveTenantPVC's defensive paths.
func slogDiscard() *slog.Logger {
	return slog.New(slog.NewJSONHandler(io.Discard, nil))
}
