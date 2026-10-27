package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// The fake clientset stores and returns objects verbatim: it neither
// assigns UIDs nor validates ownerReferences. The real API server does
// both — the create response carries a server-assigned UID, and an
// ownerReference without a uid is rejected (uid is a required field on
// OwnerReference). These two reactors model that pair, so a submission
// path that builds the tenant-key Secret's ownerReference from its
// input object — whose UID is always empty, because client-go never
// writes the create response back into the input — fails here exactly
// as it would in the cluster. BOOP-294 review F1: createJob returns the
// create response, and these reactors are what distinguish the
// response-using code from the input-reusing code it replaced.

// uidAssigningJobReactor models Job create: the caller's object stays
// untouched (as client-go leaves it), a copy with an assigned UID is
// stored and returned. The manual Add mirrors the default reaction,
// which is skipped because the reactor claims the action.
func uidAssigningJobReactor(cs *fake.Clientset) func(k8stesting.Action) (bool, runtime.Object, error) {
	return func(action k8stesting.Action) (bool, runtime.Object, error) {
		created := action.(k8stesting.CreateAction).GetObject().(*batchv1.Job).DeepCopy()
		created.UID = "uid-boop294"
		if err := cs.Tracker().Add(created); err != nil {
			return true, nil, err
		}
		return true, created, nil
	}
}

// ownerRefUIDRequiredReactor models Secret create's ownerReference
// validation: an ownerReference with an empty uid is a required-field
// violation.
func ownerRefUIDRequiredReactor(action k8stesting.Action) (bool, runtime.Object, error) {
	secret := action.(k8stesting.CreateAction).GetObject().(*corev1.Secret)
	for i, ref := range secret.OwnerReferences {
		if ref.UID == "" {
			return true, nil, apierrors.NewInvalid(
				corev1.SchemeGroupVersion.WithKind("Secret").GroupKind(),
				secret.Name,
				field.ErrorList{field.Required(
					field.NewPath("metadata", "ownerReferences").Index(i).Child("uid"),
					"uid is required",
				)},
			)
		}
	}
	return false, nil, nil
}

func seedBOOP294Run(t *testing.T, h *Handler, withKey bool, status store.RunStatus) store.Run {
	t.Helper()
	if withKey {
		seedTenantWithByokKey(t, h.store, "acme", boop417Key)
	} else {
		seedTenantWithNoKey(t, h.store, "acme")
	}
	h.kmsProvider = kms.NewNoop()
	prior := store.Run{
		ID: "boop-acme-repo-42-abcdef1", TenantID: "acme",
		Owner: "acme", Repo: "repo", PRNumber: 42,
		CommitSHA: "abcdef1234567890", BaseRef: "main", ReviewNumber: 1,
		InstallationID: 12345, Status: status, StartedAt: time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(context.Background(), prior); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return prior
}

func TestBOOP294RerunTenantKey(t *testing.T) {
	// Both terminal prior statuses a rerun accepts (BOOP-294 review O1):
	// a rerun must carry the tenant key whether the prior review failed
	// or succeeded, and fall back to the platform key when the tenant
	// stored none.
	for _, tc := range []struct {
		withKey bool
		name    string
		status  store.RunStatus
	}{
		{true, "tenant key/failed prior", store.StatusFailed},
		{true, "tenant key/succeeded prior", store.StatusSucceeded},
		{false, "platform fallback/failed prior", store.StatusFailed},
		{false, "platform fallback/succeeded prior", store.StatusSucceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			prior := seedBOOP294Run(t, h, tc.withKey, tc.status)
			client := h.kube.(*fake.Clientset)
			client.PrependReactor("create", "jobs", uidAssigningJobReactor(client))
			client.PrependReactor("create", "secrets", ownerRefUIDRequiredReactor)

			// Re-run the re-run as well: tenant identity must survive persistence.
			for i := 0; i < 2; i++ {
				id, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
				if err != nil {
					t.Fatalf("CreateRerunJob: %v", err)
				}
				job, err := client.BatchV1().Jobs("dev-tools").Get(ctx, id, metav1.GetOptions{})
				if err != nil {
					t.Fatalf("get job: %v", err)
				}
				if job.UID == "" {
					t.Fatal("the created Job carries no UID; the UID-assigning reactor must model the API server")
				}
				rendered, err := json.Marshal(job)
				if err != nil {
					t.Fatalf("marshal job: %v", err)
				}
				if strings.Contains(string(rendered), boop417Key) {
					t.Error("Job spec contains the tenant key")
				}
				cont := byokContainer(t, job)
				secret, err := client.CoreV1().Secrets("dev-tools").Get(ctx, tenantKeySecretName(id), metav1.GetOptions{})
				if tc.withKey {
					assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/tenant-openrouter-api-key")
					mount := findMount(cont, "/secrets/tenant-openrouter-api-key")
					vol := findVolume(job, "tenant-openrouter-key")
					if mount == nil || mount.Name != "tenant-openrouter-key" || !mount.ReadOnly || mount.SubPath != "OPENROUTER_API_KEY" || vol == nil || vol.Secret == nil || vol.Secret.SecretName != tenantKeySecretName(id) {
						t.Fatal("tenant key mount or Secret volume is incorrect")
					}
					if err != nil {
						t.Fatalf("get tenant key secret: %v", err)
					}
					if secret.StringData[tenantKeySecretKey] != boop417Key {
						t.Error("Secret does not contain the tenant key")
					}
					if len(secret.OwnerReferences) != 1 || secret.OwnerReferences[0].Name != id || secret.OwnerReferences[0].UID != job.UID {
						t.Errorf("Secret does not reference the created Job's server-assigned UID: owner = %+v, Job UID = %q",
							secret.OwnerReferences, job.UID)
					}
				} else {
					assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/openrouter-api-key")
					if findMount(cont, "/secrets/openrouter-api-key") == nil || findMount(cont, "/secrets/tenant-openrouter-api-key") != nil || findVolume(job, "tenant-openrouter-key") != nil || !apierrors.IsNotFound(err) {
						t.Fatal("keyless rerun did not use only the platform key")
					}
				}
				prior, err = h.store.GetRun(ctx, id)
				if err != nil {
					t.Fatalf("get rerun: %v", err)
				}
				if prior.TenantID != "acme" {
					t.Fatalf("rerun tenant = %q, want acme", prior.TenantID)
				}
				// The next rerun is only allowed once the prior is terminal.
				prior.Status = store.StatusFailed
				if _, err := h.store.UpsertRun(ctx, prior); err != nil {
					t.Fatalf("finish rerun: %v", err)
				}
			}
		})
	}
}

func TestBOOP294RerunSecretFailureRollsBackJob(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedBOOP294Run(t, h, true, store.StatusFailed)
	client := h.kube.(*fake.Clientset)
	client.PrependReactor("create", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("secret create failed"))
	})
	id, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
	if err == nil || !strings.Contains(err.Error(), "tenant key secret") {
		t.Fatalf("CreateRerunJob error = %v, want Secret failure", err)
	}
	if _, err := client.BatchV1().Jobs("dev-tools").Get(ctx, id, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("rerun Job survived Secret failure: %v", err)
	}
	// BOOP-294 review F2: the run-row write precedes the Job create, so
	// the rollback leaves the pending row (the target of the runner's
	// first POST) and the prior's superseded_by_id lineage in place. A
	// refactor that moved the row write after the Job create would flip
	// both while every K8s assertion above stays green.
	row, err := h.store.GetRun(ctx, id)
	if err != nil {
		t.Fatalf("get rerun row after rollback: %v", err)
	}
	if row.Status != store.StatusPending {
		t.Errorf("rerun row status = %q, want pending", row.Status)
	}
	if row.TenantID != "acme" {
		t.Errorf("rerun row tenant = %q, want acme", row.TenantID)
	}
	priorAfter, err := h.store.GetRun(ctx, prior.ID)
	if err != nil {
		t.Fatalf("get prior after rollback: %v", err)
	}
	if priorAfter.SupersededByID != id {
		t.Errorf("prior.superseded_by_id = %q, want %q", priorAfter.SupersededByID, id)
	}
}

func TestBOOP294RerunDecryptFailureDoesNotPersist(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedBOOP294Run(t, h, true, store.StatusFailed)
	h.kmsProvider = failingKMS{}
	if _, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{}); !errors.Is(err, errTenantSecretDecrypt) {
		t.Fatalf("CreateRerunJob error = %v, want decrypt failure", err)
	}
	count, err := h.store.CountRerunJobsForSHA(ctx, prior.Owner, prior.Repo, prior.PRNumber, store.ShortSHA(prior.CommitSHA))
	if err != nil || count != 0 {
		t.Errorf("rerun count = %d, err = %v; want 0, nil", count, err)
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil || len(jobs.Items) != 0 {
		t.Errorf("Jobs created after decrypt failure: err = %v", err)
	}
}
