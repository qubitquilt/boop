package webhook

// BOOP-395: the tenant-repo onboarding path provisioned into a
// hardcoded "dev-tools" namespace while the rest of the receiver
// honors Config.TargetNamespace — so on a cluster with a different
// target namespace, the PVC, Lease, and init Job landed in
// dev-tools and the Lease the review path acquired was not the
// one onboarding created. The tests below set a target namespace
// other than dev-tools and pin:
//
//   - the PVC, Lease, and init Job land in the configured
//     namespace (and nowhere else),
//   - the review path (submitJob) acquires that same Lease
//     object, and
//   - the reconciler releases it there.

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http/httptest"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// boop395Namespace is deliberately not the historical hardcoded
// "dev-tools": every assertion below fails if the onboarding or
// review path falls back to the old constant.
const boop395Namespace = "boop-target"

// jobEnv returns the value of one env var on the Job's first
// container, failing the test when the var is absent — every
// DashboardURL consumer pins the derived value this way (F3).
func jobEnv(t *testing.T, job *batchv1.Job, name string) string {
	t.Helper()
	for _, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == name {
			return env.Value
		}
	}
	t.Fatalf("job %s has no %s env var", job.Name, name)
	return ""
}

// newBOOP395Handler wires a Handler against a fresh store + fake
// kube with the configured target namespace and the fields both
// OnboardTenantRepo and submitJob need. Seeded objects land in
// the fake clientset so tests can pre-place Leases and Jobs.
func newBOOP395Handler(t *testing.T, objs ...runtime.Object) (*Handler, *fake.Clientset, *store.Store) {
	t.Helper()
	s := storetest.Open(t)
	kube := fake.NewSimpleClientset(objs...)
	h := &Handler{
		cfg: Config{
			TargetNamespace: boop395Namespace,
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			JobTokenSecret:  "test-job-token-secret",
		},
		store:          s,
		kube:           kube,
		logger:         slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:          newDeliveryDedup(4096),
		jobTokenMinter: stubJobInstallationToken,
	}
	return h, kube, s
}

// The onboarding path creates the PVC, Lease, and init Job in
// Config.TargetNamespace — the configured value, not the old
// hardcoded "dev-tools" — and the row records the names the
// review path resolves.
func TestOnboardTenantRepo_TargetNamespace(t *testing.T) {
	h, kube, _ := newBOOP395Handler(t)
	seedTenant(t, h.store, "acme")
	ctx := context.Background()

	out, err := h.OnboardTenantRepo(ctx, "acme", "alpha", "boop", "main")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	// The row carries the names the review path resolves later.
	if out.PVCName != "boop-acme-alpha-boop" || out.LeaseName != "boop-acme-alpha-boop-lock" {
		t.Errorf("row names = (%q, %q), want the BOOP-14 convention", out.PVCName, out.LeaseName)
	}

	// All three resources exist in the configured namespace...
	pvc, err := kube.CoreV1().PersistentVolumeClaims(boop395Namespace).Get(ctx, "boop-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("pvc in %s: %v", boop395Namespace, err)
	}
	lease, err := kube.CoordinationV1().Leases(boop395Namespace).Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("lease in %s: %v", boop395Namespace, err)
	}
	job, err := kube.BatchV1().Jobs(boop395Namespace).Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("init job in %s: %v", boop395Namespace, err)
	}
	// ...with object stamps agreeing with the create namespace
	// (the API server rejects a spec stamped with a different
	// namespace than the request's).
	for _, o := range []struct{ kind, got string }{
		{"pvc", pvc.Namespace},
		{"lease", lease.Namespace},
		{"init job", job.Namespace},
	} {
		if o.got != boop395Namespace {
			t.Errorf("%s namespace = %q, want %q", o.kind, o.got, boop395Namespace)
		}
	}
	// F1/F3: the init Job's telemetry URL is derived from the
	// configured namespace, not a hardcoded Service DNS.
	if got := jobEnv(t, job, "BOOP_DASHBOARD_URL"); got != "http://boop-receiver."+boop395Namespace+".svc.cluster.local:8080" {
		t.Errorf("init job BOOP_DASHBOARD_URL = %q, want the %s Service URL", got, boop395Namespace)
	}

	// ...and nothing landed in the old hardcoded namespace.
	if _, err := kube.CoreV1().PersistentVolumeClaims("dev-tools").Get(ctx, "boop-acme-alpha-boop", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("pvc in dev-tools: err = %v, want NotFound", err)
	}
	if _, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("lease in dev-tools: err = %v, want NotFound", err)
	}
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, "boop-init-acme-alpha-boop", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("init job in dev-tools: err = %v, want NotFound", err)
	}
}

// The review path acquires the same Lease object the onboarding
// path created: submitJob takes the holder slot on the Lease in
// Config.TargetNamespace (the createJob reactor observes it), and
// the B-1 deferred release clears it again after the forced
// createJob failure.
func TestSubmitJob_AcquiresOnboardingLeaseInTargetNamespace(t *testing.T) {
	const (
		owner    = "alpha"
		repo     = "boop"
		number   = 42
		headSHA  = "abcdef0123456789abcdef0123456789abcdef01"
		tenantID = "acme"
		// Matches seedTenant's installation id.
		installID = int64(67890)
		delivery  = "boop395-lease-acquire"
	)
	ctx := context.Background()
	h, kube, _ := newBOOP395Handler(t)
	seedTenant(t, h.store, tenantID)

	// Onboard first so the Lease under test is the one the
	// onboarding path really created.
	out, err := h.OnboardTenantRepo(ctx, tenantID, owner, repo, "main")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	// The review path only takes the Lease branch for a ready
	// row; in production the init Job's complete POST flips it.
	if err := h.store.MarkOnboardingState(ctx, tenantID, owner, repo, store.OnboardingReady); err != nil {
		t.Fatalf("mark ready: %v", err)
	}

	// Reactor: at createJob time, record who holds the onboarding
	// Lease in the configured namespace, then fail the create (the
	// B-1 deferred release then owns the clear). The read goes
	// through the ObjectTracker directly — the reactor runs inside
	// Fake.Invokes' lock, and a clientset call from a reactor would
	// re-enter that non-reentrant lock and deadlock.
	var holderAtCreate string
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		leaseObj, err := kube.Tracker().Get(
			coordinationv1.SchemeGroupVersion.WithResource("leases"),
			boop395Namespace, out.LeaseName,
		)
		if err != nil {
			return true, nil, err
		}
		if lease := leaseObj.(*coordinationv1.Lease); lease.Spec.HolderIdentity != nil {
			holderAtCreate = *lease.Spec.HolderIdentity
		}
		return true, nil, errors.New("simulated kube outage")
	})

	w := httptest.NewRecorder()
	ok, _ := h.submitJob(ctx, w, submitJobArgs{
		delivery:         delivery,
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
		t.Fatalf("submitJob returned ok=true; want false (createJob was forced to fail)")
	}

	// The review path acquired the SAME Lease object onboarding
	// created: same namespace, same name, held by this Job.
	jobName := reviewJobName("acme", owner, repo, number, headSHA, 0)
	if holderAtCreate != jobName {
		t.Errorf("Lease %s/%s holder at createJob = %q, want %q (the review path must acquire the onboarding Lease in %s)",
			boop395Namespace, out.LeaseName, holderAtCreate, jobName, boop395Namespace)
	}
	// B-1: the deferred release cleared the holder again — and it
	// can only have done so through the configured namespace.
	lease, err := kube.CoordinationV1().Leases(boop395Namespace).Get(ctx, out.LeaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease after submit: %v", err)
	}
	if lease.Spec.HolderIdentity != nil {
		t.Errorf("Lease holder after submit = %v, want nil (B-1 deferred release)", lease.Spec.HolderIdentity)
	}
}

// The success path the B1 finding left untested: with the review
// Job's spec stamp agreeing with the request namespace, createJob
// lands the Job in Config.TargetNamespace — the fake clientset
// enforces the same object-stamp/request agreement the API server
// does, so a spec still stamped with the old hardcoded namespace
// fails this create with a BadRequest. The Lease stays held by the
// Job on the success path (the reconciler owns the release), and
// the Job env carries the dashboard URL derived from the
// configured namespace (F1).
func TestSubmitJob_CreatesReviewJobInTargetNamespace(t *testing.T) {
	const (
		owner    = "alpha"
		repo     = "boop"
		number   = 42
		headSHA  = "abcdef0123456789abcdef0123456789abcdef01"
		tenantID = "acme"
		// Matches seedTenant's installation id.
		installID = int64(67890)
		delivery  = "boop395-review-job-create"
	)
	ctx := context.Background()
	h, kube, _ := newBOOP395Handler(t)
	seedTenant(t, h.store, tenantID)

	out, err := h.OnboardTenantRepo(ctx, tenantID, owner, repo, "main")
	if err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if err := h.store.MarkOnboardingState(ctx, tenantID, owner, repo, store.OnboardingReady); err != nil {
		t.Fatalf("mark ready: %v", err)
	}

	w := httptest.NewRecorder()
	ok, err := h.submitJob(ctx, w, submitJobArgs{
		delivery:         delivery,
		owner:            owner,
		repo:             repo,
		number:           number,
		headSHA:          headSHA,
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   installID,
		verifiedTenantID: tenantID,
	})
	if err != nil {
		t.Fatalf("submitJob: %v", err)
	}
	if !ok {
		t.Fatalf("submitJob returned ok=false; want the create to land (status=%d body=%s)", w.Code, w.Body.String())
	}

	// The review Job exists in the configured namespace, stamped
	// with the same namespace.
	jobName := reviewJobName("acme", owner, repo, number, headSHA, 0)
	job, err := kube.BatchV1().Jobs(boop395Namespace).Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("review job in %s: %v", boop395Namespace, err)
	}
	if job.Namespace != boop395Namespace {
		t.Errorf("review job namespace = %q, want %q", job.Namespace, boop395Namespace)
	}
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("review job in dev-tools: err = %v, want NotFound", err)
	}

	// F1: the runner's telemetry URL is derived from the
	// configured namespace, not a hardcoded Service DNS.
	if got := jobEnv(t, job, "BOOP_DASHBOARD_URL"); got != "http://boop-receiver."+boop395Namespace+".svc.cluster.local:8080" {
		t.Errorf("BOOP_DASHBOARD_URL = %q, want the %s Service URL", got, boop395Namespace)
	}

	// The Lease stays held by this Job on the success path — the
	// reconciler releases it when the Job terminates.
	lease, err := kube.CoordinationV1().Leases(boop395Namespace).Get(ctx, out.LeaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != jobName {
		t.Errorf("Lease holder = %v, want %q (held while the review runs)", lease.Spec.HolderIdentity, jobName)
	}
}

// The reconciler releases the Lease in Config.TargetNamespace —
// the same object onboarding created and the review path held.
func TestReconcileJobsOnce_ReleasesOnboardingLeaseInTargetNamespace(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	const (
		owner     = "alpha"
		repo      = "boop"
		runID     = "boop-alpha-boop-1-target-ns"
		leaseName = "boop-acme-alpha-boop-lock"
	)
	appID := int64(12345)
	holder := runID
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      leaseName,
			Namespace: boop395Namespace,
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
		},
	}
	h, kube, st := newBOOP395Handler(t, leaseObj)

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        "acme",
		Owner:           owner,
		Name:            repo,
		PVCName:         "boop-acme-alpha-boop",
		LeaseName:       leaseName,
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          owner,
		Repo:           repo,
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, owner, repo, 1, "aaaaaaa", time.Hour)
	job.Namespace = boop395Namespace
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}
	if err := kube.Tracker().Add(job); err != nil {
		t.Fatalf("seed job: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	got, err := kube.CoordinationV1().Leases(boop395Namespace).Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil (Lease released in %s)", got.Spec.HolderIdentity, boop395Namespace)
	}
}

// F3: the rerun path hands the runner a dashboard URL derived from
// the configured namespace, and lands the rerun Job there — the
// fake clientset enforces the same object-stamp/request agreement
// the API server does, so the buildJob call site's namespace
// argument is exercised for real.
func TestCreateRerunJob_DashboardURLInTargetNamespace(t *testing.T) {
	ctx := context.Background()
	// The rerun path resolves JOB_IMAGE from the boop-config
	// ConfigMap in the target namespace (same wiring the dev-tools
	// rerun harness seeds), so seed it at boop-target.
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-config",
			Namespace: boop395Namespace,
		},
		Data: map[string]string{
			"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:test",
		},
	}
	h, kube, _ := newBOOP395Handler(t, cm)
	prior := seedTestRun(t, h, store.StatusFailed)

	newID, err := h.CreateRerunJob(ctx, prior, "boop395 url check", RerunTarget{})
	if err != nil {
		t.Fatalf("CreateRerunJob: %v", err)
	}
	job, err := kube.BatchV1().Jobs(boop395Namespace).Get(ctx, newID, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("rerun job in %s: %v", boop395Namespace, err)
	}
	if job.Namespace != boop395Namespace {
		t.Errorf("rerun job namespace = %q, want %q", job.Namespace, boop395Namespace)
	}
	if got := jobEnv(t, job, "BOOP_DASHBOARD_URL"); got != "http://boop-receiver."+boop395Namespace+".svc.cluster.local:8080" {
		t.Errorf("rerun job BOOP_DASHBOARD_URL = %q, want the %s Service URL", got, boop395Namespace)
	}
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, newID, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("rerun job in dev-tools: err = %v, want NotFound", err)
	}
}

// F3: the retrospective path builds its vars through
// retroTemplateVars (the receiverServiceURL consumer) and submits
// at the configured namespace; the Job carries the derived URL.
func TestSubmitRetrospectiveJob_DashboardURLInTargetNamespace(t *testing.T) {
	ctx := context.Background()
	h, kube, _ := newBOOP395Handler(t)

	if err := h.submitRetrospectiveJob(ctx, h.retroTemplateVars(), boop345Candidate(), "seed-1"); err != nil {
		t.Fatalf("submitRetrospectiveJob: %v", err)
	}
	retros, err := kube.BatchV1().Jobs(boop395Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: "app=boop-retrospective",
	})
	if err != nil {
		t.Fatalf("list retro jobs in %s: %v", boop395Namespace, err)
	}
	if len(retros.Items) != 1 {
		t.Fatalf("retro jobs in %s = %d, want 1", boop395Namespace, len(retros.Items))
	}
	retro := retros.Items[0]
	if retro.Namespace != boop395Namespace {
		t.Errorf("retro job namespace = %q, want %q", retro.Namespace, boop395Namespace)
	}
	if got := jobEnv(t, &retro, "BOOP_DASHBOARD_URL"); got != "http://boop-receiver."+boop395Namespace+".svc.cluster.local:8080" {
		t.Errorf("retro job BOOP_DASHBOARD_URL = %q, want the %s Service URL", got, boop395Namespace)
	}
	stale, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{
		LabelSelector: "app=boop-retrospective",
	})
	if err != nil {
		t.Fatalf("list retro jobs in dev-tools: %v", err)
	}
	if len(stale.Items) != 0 {
		t.Errorf("retro jobs in dev-tools = %d, want 0", len(stale.Items))
	}
}
