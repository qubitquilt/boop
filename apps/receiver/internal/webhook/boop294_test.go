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
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func seedBOOP294Run(t *testing.T, h *Handler, withKey bool) store.Run {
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
		InstallationID: 12345, Status: store.StatusFailed, StartedAt: time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(context.Background(), prior); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return prior
}

func TestBOOP294RerunTenantKey(t *testing.T) {
	for _, withKey := range []bool{true, false} {
		name := "platform fallback"
		if withKey {
			name = "tenant key"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			prior := seedBOOP294Run(t, h, withKey)
			client := h.kube.(*fake.Clientset)
			// The fake API does not assign UIDs; model the real create response.
			client.PrependReactor("create", "jobs", func(action k8stesting.Action) (bool, runtime.Object, error) {
				action.(k8stesting.CreateAction).GetObject().(*batchv1.Job).UID = "job-uid"
				return false, nil, nil
			})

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
				rendered, err := json.Marshal(job)
				if err != nil {
					t.Fatalf("marshal job: %v", err)
				}
				if strings.Contains(string(rendered), boop417Key) {
					t.Error("Job spec contains the tenant key")
				}
				cont := byokContainer(t, job)
				secret, err := client.CoreV1().Secrets("dev-tools").Get(ctx, tenantKeySecretName(id), metav1.GetOptions{})
				if withKey {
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
					if len(secret.OwnerReferences) != 1 || secret.OwnerReferences[0].Name != id || secret.OwnerReferences[0].UID != job.UID || job.UID != "job-uid" {
						t.Error("Secret does not reference the created Job's UID")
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
	prior := seedBOOP294Run(t, h, true)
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
}

func TestBOOP294RerunDecryptFailureDoesNotPersist(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStoreAndKube(t)
	prior := seedBOOP294Run(t, h, true)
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
