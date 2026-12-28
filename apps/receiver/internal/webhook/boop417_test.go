package webhook

// BOOP-293: the tenant BYOK OpenRouter key rides the review Job
// as a mounted file, not a plaintext env Value.
//
// The old shape put the decrypted key in
// `BOOP_OPENROUTER_API_KEY`, which is stored unencrypted in etcd
// and readable by anyone who can `kubectl get job -o yaml`. The
// new shape is a per-Job Secret the receiver creates, an
// ownerReference so it dies with the Job, and
// BOOP_OPENROUTER_API_KEY_PATH as the pointer that selects it.
//
// These tests pin the pod-spec half (what the Job carries) and
// the Secret lifecycle half (what the receiver creates). The
// env-block half lives with the BOOP-40 decrypt test in
// phase12_tenant_api_test.go.

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const boop417Key = "sk-or-byok-417"

// The runner config test reads this same fixture from the runner tree, so
// this test requires a full checkout containing both receiver and runner.
// Test rendered Jobs rather than constants so a one-sided change to either
// builder fails here.
func TestBOOP443OpenRouterEnvContract(t *testing.T) {
	data, err := os.ReadFile("../../../runner/src/lib/testdata/boop443-openrouter-env-contract.json")
	if err != nil {
		t.Fatalf("read OpenRouter contract fixture: %v", err)
	}
	var contract struct {
		EnvName      string `json:"envName"`
		PlatformPath string `json:"platformPath"`
		TenantPath   string `json:"tenantPath"`
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatalf("parse OpenRouter contract fixture: %v", err)
	}
	if contract.EnvName == "" || contract.PlatformPath == "" || contract.TenantPath == "" || contract.PlatformPath == contract.TenantPath {
		t.Fatal("OpenRouter contract must name an env var and two distinct paths")
	}

	for _, tc := range []struct {
		name    string
		withKey bool
		path    string
	}{
		{"platform", false, contract.PlatformPath},
		{"tenant", true, contract.TenantPath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			vars := boop345Vars()
			if tc.withKey {
				vars.TenantOpenRouterKey = boop417Key
			}
			retro, err := buildRetrospectiveJob(vars, "dev-tools", boop345Candidate(), "seed-1")
			if err != nil {
				t.Fatalf("build retrospective Job: %v", err)
			}
			for name, job := range map[string]*batchv1.Job{
				"review": byokJob(t, tc.withKey),
				"retro":  retro,
			} {
				t.Run(name, func(t *testing.T) {
					container := byokContainer(t, job)
					assertEnvValue(t, container.Env, contract.EnvName, tc.path)
					if findMount(container, tc.path) == nil {
						t.Errorf("selected key path %q is not mounted", tc.path)
					}
					if findMount(container, contract.PlatformPath) == nil {
						t.Error("platform key path is not mounted")
					}
					if (findMount(container, contract.TenantPath) != nil) != tc.withKey {
						t.Errorf("tenant key mount presence does not match withKey=%t", tc.withKey)
					}
				})
			}
		})
	}
}

// byokJob builds the Job the submit path would build for this
// tenant, with or without a stored BYOK key.
//
// The mount path and volume name are hardcoded in the assertions
// below rather than taken from the constants: both are operator-
// visible (`kubectl describe job`) and documented, so a rename
// should fail a test rather than silently follow the code.
func byokJob(t *testing.T, withKey bool) *batchv1.Job {
	t.Helper()
	v := templateVars{
		Owner:           "acme",
		Repo:            "boop",
		Number:          "42",
		SHA:             "abcdef1234567890",
		BaseRef:         "main",
		InstallationID:  "12345",
		JobTokenSecret:  "k",
		JobName:         "boop-acme-boop-42-abcdef1",
		DashboardURL:    "http://x",
		LLMProvider:     "openrouter",
		OpenRouterModel: "openai/gpt-5",
	}
	if withKey {
		v.TenantOpenRouterKey = boop417Key
	}
	job, err := buildJob(v, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	return job
}

func byokContainer(t *testing.T, job *batchv1.Job) *corev1.Container {
	t.Helper()
	cs := job.Spec.Template.Spec.Containers
	if len(cs) != 1 {
		t.Fatalf("containers = %d, want 1", len(cs))
	}
	return &cs[0]
}

// findMount returns the mount at path, or nil.
func findMount(cont *corev1.Container, path string) *corev1.VolumeMount {
	for i, m := range cont.VolumeMounts {
		if m.MountPath == path {
			return &cont.VolumeMounts[i]
		}
	}
	return nil
}

// findVolume returns the volume named name, or nil.
func findVolume(job *batchv1.Job, name string) *corev1.Volume {
	for i, v := range job.Spec.Template.Spec.Volumes {
		if v.Name == name {
			return &job.Spec.Template.Spec.Volumes[i]
		}
	}
	return nil
}

// TestJobSpecHasNoTenantKeyValue is the load-bearing assertion
// for this ticket: no field anywhere in the serialized Job
// carries the key. Checking the whole rendered object (not just
// env) means a future change cannot move the key into an
// annotation, a label, or a volume the tests do not know about.
func TestJobSpecHasNoTenantKeyValue(t *testing.T) {
	job := byokJob(t, true)
	rendered, err := json.Marshal(job)
	if err != nil {
		t.Fatalf("marshal job: %v", err)
	}
	if strings.Contains(string(rendered), boop417Key) {
		t.Errorf("the rendered Job spec contains the tenant key %q; it must ride a mounted Secret", boop417Key)
	}
}

// TestTenantKeyMountsFromPerJobSecret pins the mount: the
// tenant's key comes from <job>-byok at a distinct path, 0400,
// subPath-pinned to the one key.
func TestTenantKeyMountsFromPerJobSecret(t *testing.T) {
	job := byokJob(t, true)
	cont := byokContainer(t, job)

	m := findMount(cont, "/secrets/tenant-openrouter-api-key")
	if m == nil {
		t.Fatal("tenant key mount missing from the review container")
	}
	if m.Name != "tenant-openrouter-key" {
		t.Errorf("mount name = %q, want tenant-openrouter-key", m.Name)
	}
	if !m.ReadOnly {
		t.Error("tenant key mount must be read-only")
	}
	if m.SubPath != "OPENROUTER_API_KEY" {
		t.Errorf("mount subPath = %q, want OPENROUTER_API_KEY", m.SubPath)
	}

	vol := findVolume(job, m.Name)
	if vol == nil {
		t.Fatalf("volume %q declared by the mount is missing", m.Name)
	}
	if vol.Secret == nil {
		t.Fatal("tenant key volume must be a Secret volume")
	}
	if want := "boop-acme-boop-42-abcdef1-byok"; vol.Secret.SecretName != want {
		t.Errorf("secret name = %q, want %q", vol.Secret.SecretName, want)
	}
	if vol.Secret.DefaultMode == nil || *vol.Secret.DefaultMode != 0o400 {
		t.Errorf("defaultMode = %v, want 0400 (same posture as the platform key)", vol.Secret.DefaultMode)
	}
	// The platform key stays mounted — it is the documented
	// fallback when the tenant has no key of its own.
	if findMount(cont, "/secrets/openrouter-api-key") == nil {
		t.Error("platform key mount must stay; it is the no-tenant-key fallback")
	}
}

// TestNoTenantKeyMeansNoVolumeOrMount is the negative half:
// without a stored key the Job is byte-identical to the
// pre-BYOK shape — no dangling volume, no mount pointing at a
// Secret nobody created.
func TestNoTenantKeyMeansNoVolumeOrMount(t *testing.T) {
	job := byokJob(t, false)
	cont := byokContainer(t, job)

	if findMount(cont, "/secrets/tenant-openrouter-api-key") != nil {
		t.Error("tenant key mount present with no stored key")
	}
	if findVolume(job, "tenant-openrouter-key") != nil {
		t.Error("tenant key volume present with no stored key")
	}
	// assertEnvValue, not a scan: a scan only fires when the var
	// exists, so dropping BOOP_OPENROUTER_API_KEY_PATH from the
	// block entirely would leave this test green.
	assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/openrouter-api-key")
}

// TestCreateTenantKeySecretOwnsItToTheJob pins the cleanup
// contract. Without the ownerReference the Secret outlives its
// review as an orphan holding a live tenant credential, and the
// Job's TTLSecondsAfterFinished is what eventually collects it.
func TestCreateTenantKeySecretOwnsItToTheJob(t *testing.T) {
	kube := fake.NewSimpleClientset()
	h := &Handler{kube: kube, cfg: Config{TargetNamespace: "dev-tools"}}
	job := byokJob(t, true)
	job.UID = "uid-417"

	if err := h.createTenantKeySecret(context.Background(), job, boop417Key); err != nil {
		t.Fatalf("createTenantKeySecret: %v", err)
	}

	got, err := kube.CoreV1().Secrets("dev-tools").Get(context.Background(), "boop-acme-boop-42-abcdef1-byok", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get secret: %v", err)
	}
	if got.StringData[tenantKeySecretKey] != boop417Key {
		t.Errorf("secret data = %q, want the tenant key", got.StringData[tenantKeySecretKey])
	}
	if got.Type != corev1.SecretTypeOpaque {
		t.Errorf("secret type = %q, want Opaque", got.Type)
	}
	if len(got.OwnerReferences) != 1 {
		t.Fatalf("ownerReferences = %d, want 1", len(got.OwnerReferences))
	}
	owner := got.OwnerReferences[0]
	if owner.Kind != "Job" || owner.Name != job.Name || owner.UID != job.UID {
		t.Errorf("owner = %+v, want the Job %s/%s", owner, job.Name, job.UID)
	}
	if owner.Controller == nil || !*owner.Controller {
		t.Error("owner reference must be a controller reference so the GC cascades")
	}
	// The label is the operator's lookup path; a Job name over
	// 63 chars would be rejected by the API server here, which
	// is the signal to fix the name, not to drop the label.
	if got.Labels["boop/job-name"] != job.Name {
		t.Errorf("label boop/job-name = %q, want %q", got.Labels["boop/job-name"], job.Name)
	}
}

// TestCreateTenantKeySecretReplacesAStaleOne covers the
// failed-Job replacement path: the new Job reuses the old
// Job's name, so the old Secret may still be there when the new
// one is written. It must be replaced, not adopted — an
// in-place update keeps the UID, and the GC's pending delete
// for the dead owner is keyed on that UID, so it would reap the
// Secret the new Job is about to mount.
func TestCreateTenantKeySecretReplacesAStaleOne(t *testing.T) {
	kube := fake.NewSimpleClientset()
	h := &Handler{kube: kube, cfg: Config{TargetNamespace: "dev-tools"}}
	ctx := context.Background()
	name := "boop-acme-boop-42-abcdef1-byok"

	old := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: "dev-tools",
			UID:       "uid-stale",
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion: "batch/v1", Kind: "Job",
				Name: "boop-acme-boop-42-abcdef1", UID: "uid-dead",
			}},
		},
		StringData: map[string]string{tenantKeySecretKey: "sk-or-rotated-away"},
	}
	if _, err := kube.CoreV1().Secrets("dev-tools").Create(ctx, old, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed stale secret: %v", err)
	}

	job := byokJob(t, true)
	job.UID = "uid-new"
	if err := h.createTenantKeySecret(ctx, job, boop417Key); err != nil {
		t.Fatalf("createTenantKeySecret over a stale secret: %v", err)
	}

	got, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get secret: %v", err)
	}
	if got.StringData[tenantKeySecretKey] != boop417Key {
		t.Errorf("secret data = %q, want the current key (a rotation must not keep the stale one)", got.StringData[tenantKeySecretKey])
	}
	if got.UID == "uid-stale" {
		t.Error("the Secret kept its old UID; the GC's pending delete would reap it out from under the new Job")
	}
	if got.OwnerReferences[0].UID != "uid-new" {
		t.Errorf("owner UID = %q, want uid-new", got.OwnerReferences[0].UID)
	}
}

// TestCreateTenantKeySecretEmptyKeyWritesNothing: no key means
// no Secret. Writing an empty one would mount an empty file the
// runner's readSecretFile rejects, turning "use the platform
// key" into a failed review.
func TestCreateTenantKeySecretEmptyKeyWritesNothing(t *testing.T) {
	kube := fake.NewSimpleClientset()
	h := &Handler{kube: kube, cfg: Config{TargetNamespace: "dev-tools"}}

	if err := h.createTenantKeySecret(context.Background(), byokJob(t, true), ""); err != nil {
		t.Fatalf("createTenantKeySecret(\"\") = %v, want nil", err)
	}
	list, err := kube.CoreV1().Secrets("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list secrets: %v", err)
	}
	if len(list.Items) != 0 {
		t.Errorf("secrets = %d, want 0", len(list.Items))
	}
}

// TestSubmitJobCoreRollsBackOnSecretFailure is the partial-
// failure contract, driven through the real submit path. A Job
// whose Secret never arrives sits in ContainerCreating until
// activeDeadlineSeconds (30 min), so a failed Secret create must
// take the Job with it and fail the submission loudly rather
// than leave a review that can never start.
func TestSubmitJobCoreRollsBackOnSecretFailure(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenantWithByokKey(t, st, "acme", boop417Key)

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.kmsProvider = kms.NewNoop()
	// Break only the tenant-key Secret create; the github-token
	// Secret (BOOP-564, written first) and the Job create still
	// work, so the rollback is what stands between the operator
	// and a 30-minute ContainerCreating pod.
	kube.PrependReactor("create", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		create, ok := a.(k8stesting.CreateAction)
		if !ok {
			return false, nil, nil
		}
		secret, ok := create.GetObject().(*corev1.Secret)
		if !ok {
			return false, nil, nil
		}
		if !strings.HasSuffix(secret.Name, "-byok") {
			return false, nil, nil
		}
		return true, nil, apierrors.NewInternalError(errors.New("etcd unavailable"))
	})
	// BOOP-294 review F2: record whether the run row existed when the
	// Job was created — the direct pin on the QUB-101 ordering.
	rowExistedAtJobCreate := false
	kube.PrependReactor("create", "jobs", rowSeenBeforeJobReactor(h, ctx, &rowExistedAtJobCreate))

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:       "delivery-417-rollback",
		owner:          "acme",
		repo:           "boop",
		number:         42,
		headSHA:        "abcdef1234567890",
		baseRef:        "main",
		reason:         "pull_request.opened",
		installationID: 999,
		// The tenant resolution needs a verified id; without
		// one the delivery is refused before buildJob and this
		// test would pass for the wrong reason.
		verifiedTenantID: "acme",
	})
	if err == nil {
		t.Fatalf("submitJobCore = (%v, nil), want the Secret failure surfaced", res.Outcome)
	}
	if !strings.Contains(err.Error(), "tenant key secret") {
		t.Errorf("err = %v, want it to name the Secret create", err)
	}

	jobName := reviewJobName("acme", "acme", "boop", 42, "abcdef1234567890", 0)
	if _, gerr := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{}); !apierrors.IsNotFound(gerr) {
		t.Errorf("Job %s survived the rollback; get err = %v", jobName, gerr)
	}
	// BOOP-564 adversarial review (TRAP-1): the rollback orphaned this
	// row — the Job was deleted before any runner could produce a
	// terminal update — so the row is canceled, not left running
	// forever. rowExistedAtJobCreate above is what pins the QUB-101
	// ordering — the post-rollback state alone cannot distinguish it
	// from a refactor that moved the row write between createJob and
	// the Secret write.
	if !rowExistedAtJobCreate {
		t.Error("the run row was not yet persisted when the Job was created (QUB-101: row before Job)")
	}
	row, rerr := st.GetRun(ctx, jobName)
	if rerr != nil {
		t.Fatalf("get run row after rollback: %v", rerr)
	}
	if row.Status != store.StatusCanceled {
		t.Errorf("run row status = %q, want canceled (the Job it tracked was rolled back)", row.Status)
	}
}

// TestSubmitJobCoreWritesTheKeySecret is the assembled contract:
// a tenant with a stored key gets a Job whose spec carries no
// key value plus the per-Job Secret the Job mounts.
func TestSubmitJobCoreWritesTheKeySecret(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenantWithByokKey(t, st, "acme", boop417Key)

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.kmsProvider = kms.NewNoop()
	// Model the API server (BOOP-294 review F1): the Job create response
	// carries a server-assigned UID, and Secret create rejects an
	// ownerReference with an empty uid. The fake does neither, so
	// without these reactors the input-object code this replaced — which
	// built the ownerReference from a UID-less Job — stayed green here
	// while failing in the cluster.
	kube.PrependReactor("create", "jobs", uidAssigningJobReactor(kube))
	kube.PrependReactor("create", "secrets", ownerRefUIDRequiredReactor)

	if _, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-417",
		owner:            "acme",
		repo:             "boop",
		number:           42,
		headSHA:          "abcdef1234567890",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	}); err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}

	jobName := reviewJobName("acme", "acme", "boop", 42, "abcdef1234567890", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	rendered, err := json.Marshal(job)
	if err != nil {
		t.Fatalf("marshal job: %v", err)
	}
	if strings.Contains(string(rendered), boop417Key) {
		t.Error("the created Job spec carries the tenant key in plaintext")
	}

	// The wiring half, on the same rendered Job. Without these the
	// test proves a Secret exists and no key leaks, but a submit
	// path that forgot to plumb the key would still build a correct
	// Secret and still produce a key-free spec — and every test would
	// stay green while BYOK tenants silently ran on the platform key.
	cont := byokContainer(t, job)
	if findMount(cont, "/secrets/tenant-openrouter-api-key") == nil {
		t.Error("the created Job does not mount the tenant BYOK key")
	}
	assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/tenant-openrouter-api-key")
	vol := findVolume(job, "tenant-openrouter-key")
	if vol == nil {
		t.Fatal("the created Job has no tenant-openrouter-key volume")
	}
	if vol.Secret == nil {
		t.Fatal("tenant-openrouter-key volume is not a Secret volume")
	}
	// The name is the contract between the submit path and the
	// jobbuilder: one derives it from the Job, the other reads it
	// off the volume. Derive it here rather than hardcode, so a
	// rename of the rule fails rather than drifts.
	if want := tenantKeySecretName(jobName); vol.Secret.SecretName != want {
		t.Errorf("volume sources Secret %q, want %q", vol.Secret.SecretName, want)
	}

	secret, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, jobName+"-byok", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get tenant key secret: %v", err)
	}
	if secret.StringData[tenantKeySecretKey] != boop417Key {
		t.Errorf("secret data = %q, want the tenant key", secret.StringData[tenantKeySecretKey])
	}
	if len(secret.OwnerReferences) != 1 || secret.OwnerReferences[0].Name != jobName {
		t.Errorf("secret owner = %+v, want the Job %s", secret.OwnerReferences, jobName)
	}
	// BOOP-294 review F1: the ownerReference must carry the Job's
	// server-assigned UID. job comes from the tracker, which the
	// UID-assigning reactor populated with the same object the response
	// carried — an ownerReference built from the input object (UID
	// empty) is exactly what the validator reactor rejects above.
	if job.UID == "" {
		t.Fatal("the created Job carries no UID; the UID-assigning reactor must model the API server")
	}
	if secret.OwnerReferences[0].UID != job.UID {
		t.Errorf("secret owner UID = %q, want the Job's server-assigned UID %q",
			secret.OwnerReferences[0].UID, job.UID)
	}
}

// TestSubmitJobCoreWithNoTenantKeyStaysOnPlatformMount is the
// keyless half of the same contract, driven through the real
// submitJobCore. A tenant that stored no key must get no Secret, no
// extra volume, and a pointer still naming the platform mount —
// the pre-BYOP-417 shape, which is what makes "no key" the honest
// fallback rather than an error.
func TestSubmitJobCoreWithNoTenantKeyStaysOnPlatformMount(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	// #464: a keyless tenant that may run on the platform key
	// is a paid tenant in platform mode (Free is BYOK-only
	// and refuses at submit), so seed Team with no key.
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanTeam, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)
	h.kmsProvider = kms.NewNoop()

	if _, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:         "delivery-417-keyless",
		owner:            "acme",
		repo:             "boop",
		number:           42,
		headSHA:          "abcdef1234567890",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   999,
		verifiedTenantID: "acme",
	}); err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}

	jobName := reviewJobName("acme", "acme", "boop", 42, "abcdef1234567890", 0)
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get job: %v", err)
	}
	cont := byokContainer(t, job)
	if findMount(cont, "/secrets/tenant-openrouter-api-key") != nil {
		t.Error("keyless tenant got the BYOK mount")
	}
	if findVolume(job, "tenant-openrouter-key") != nil {
		t.Error("keyless tenant got the BYOK volume")
	}
	assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/openrouter-api-key")

	if _, err := kube.CoreV1().Secrets("dev-tools").Get(ctx, jobName+"-byok", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("keyless tenant produced a Secret anyway; get err = %v", err)
	}
}

// seedTenantWithByokKey creates a tenant plus the encrypted
// tenant_secrets row TenantOpenRouterKey reads.
func seedTenantWithByokKey(t *testing.T, st *store.Store, tenantID, key string) {
	t.Helper()
	seedTenantWithNoKey(t, st, tenantID)
	ctx := context.Background()
	enc, err := kms.NewNoop().Encrypt(ctx, []byte(key))
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if _, err := st.UpsertTenantSecret(ctx, store.TenantSecret{
		TenantID: tenantID, Kind: store.SecretOpenRouter, Enc: enc,
		Fingerprint: secretFingerprint([]byte(key)), UpdatedBy: "test",
	}); err != nil {
		t.Fatalf("seed tenant secret: %v", err)
	}
}

// seedTenantWithNoKey creates a tenant with no tenant_secrets row —
// the shape a tenant has before storing a BYOK key, and the one the
// keyless submit test needs.
func seedTenantWithNoKey(t *testing.T, st *store.Store, tenantID string) {
	t.Helper()
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: tenantID, DisplayName: tenantID, Plan: store.PlanFree, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}
