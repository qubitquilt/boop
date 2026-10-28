package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestBOOP440RetroTenantKey(t *testing.T) {
	for _, tc := range []struct {
		name   string
		stored bool
	}{
		{"tenant key", true},
		{"platform fallback", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			if tc.stored {
				seedTenantWithByokKey(t, h.store, "acme", boop417Key)
			} else {
				seedTenantWithNoKey(t, h.store, "acme")
			}
			h.kmsProvider = kms.NewNoop()
			client := h.kube.(*fake.Clientset)
			client.PrependReactor("create", "jobs", uidAssigningJobReactor(client))
			client.PrependReactor("create", "secrets", ownerRefUIDRequiredReactor)
			candidate := boop345Candidate()
			candidate.TenantID = "acme"
			if err := h.submitRetrospectiveJob(ctx, h.retroTemplateVars(), candidate, "seed"); err != nil {
				t.Fatalf("submit retro: %v", err)
			}
			job, err := client.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, retroJobName(candidate.RunID), metav1.GetOptions{})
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
			container := byokContainer(t, job)
			secret, err := client.CoreV1().Secrets(h.cfg.TargetNamespace).Get(ctx, tenantKeySecretName(job.Name), metav1.GetOptions{})
			if !tc.stored {
				assertEnvValue(t, container.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/openrouter-api-key")
				if findMount(container, "/secrets/openrouter-api-key") == nil || findMount(container, "/secrets/tenant-openrouter-api-key") != nil || findVolume(job, "tenant-openrouter-key") != nil || !apierrors.IsNotFound(err) {
					t.Fatal("keyless retro did not use only the platform key")
				}
				return
			}
			assertEnvValue(t, container.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/tenant-openrouter-api-key")
			tenantMount := findMount(container, "/secrets/tenant-openrouter-api-key")
			tenantVolume := findVolume(job, "tenant-openrouter-key")
			if findMount(container, "/secrets/openrouter-api-key") == nil {
				t.Error("tenant-key retro must keep the platform mount alongside")
			}
			if tenantMount == nil || !tenantMount.ReadOnly || tenantMount.SubPath != tenantKeySecretKey || tenantVolume == nil || tenantVolume.Secret == nil || tenantVolume.Secret.SecretName != tenantKeySecretName(job.Name) {
				t.Fatal("tenant key mount or Secret volume is incorrect")
			}
			if err != nil {
				t.Fatalf("get tenant key Secret: %v", err)
			}
			if secret.StringData[tenantKeySecretKey] != boop417Key {
				t.Error("Secret does not contain the tenant key")
			}
			if job.UID == "" || len(secret.OwnerReferences) != 1 || secret.OwnerReferences[0].Name != job.Name || secret.OwnerReferences[0].UID != job.UID {
				t.Error("Secret does not reference the created Job's UID")
			}
		})
	}
}

func TestBOOP440RetroKeyFailures(t *testing.T) {
	for _, tc := range []string{"decrypt", "secret create"} {
		t.Run(tc, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			seedTenantWithByokKey(t, h.store, "acme", boop417Key)
			h.kmsProvider = kms.NewNoop()
			client := h.kube.(*fake.Clientset)
			if tc == "decrypt" {
				h.kmsProvider = failingKMS{}
			} else {
				client.PrependReactor("create", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, apierrors.NewInternalError(errors.New("secret create failed"))
				})
			}
			candidate := boop345Candidate()
			candidate.TenantID = "acme"
			err := h.submitRetrospectiveJob(ctx, h.retroTemplateVars(), candidate, "seed")
			if err == nil || (tc == "decrypt" && !errors.Is(err, errTenantSecretDecrypt)) || (tc == "secret create" && !strings.Contains(err.Error(), "tenant key secret")) {
				t.Fatalf("submit retro error = %v, want %s failure", err, tc)
			}
			if _, err := client.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, retroJobName(candidate.RunID), metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Errorf("Job exists after %s failure: %v", tc, err)
			}
		})
	}
}
