package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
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

// rowSeenBeforeJobReactor records whether the run row the created Job
// maps to is already persisted at Job-create time. It never handles the
// action — the chain continues to the next reactor (or the default
// store). This is the assertion that pins the QUB-101 ordering (the run
// row commits before the Job exists): the post-rollback row assertions
// alone cannot prove it, because a refactor that moved the row write
// between createJob and the Secret write leaves the same post-rollback
// shape behind. BOOP-294 review F2.
func rowSeenBeforeJobReactor(h *Handler, ctx context.Context, seen *bool) func(k8stesting.Action) (bool, runtime.Object, error) {
	return func(action k8stesting.Action) (bool, runtime.Object, error) {
		job := action.(k8stesting.CreateAction).GetObject().(*batchv1.Job)
		_, err := h.store.GetRun(ctx, job.Name)
		*seen = err == nil
		return false, nil, nil
	}
}

// boop294Seed names the fixture axes so call sites read locally
// (review O2, round 2): whether the tenant has a stored BYOK key, and
// the prior run's status.
type boop294Seed struct {
	hasStoredKey bool
	status       store.RunStatus
}

func seedBOOP294Run(t *testing.T, h *Handler, seed boop294Seed) store.Run {
	t.Helper()
	if seed.hasStoredKey {
		seedTenantWithByokKey(t, h.store, "acme", boop417Key)
	} else {
		seedTenantWithNoKey(t, h.store, "acme")
	}
	h.kmsProvider = kms.NewNoop()
	prior := store.Run{
		ID: "boop-acme-repo-42-abcdef1", TenantID: "acme",
		Owner: "acme", Repo: "repo", PRNumber: 42,
		CommitSHA: "abcdef1234567890", BaseRef: "main", ReviewNumber: 1,
		InstallationID: 12345, Status: seed.status, StartedAt: time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(context.Background(), prior); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return prior
}

func TestBOOP294RerunTenantKey(t *testing.T) {
	// Both terminal prior statuses a rerun accepts (review O1, round 1):
	// a rerun must carry the tenant key whether the prior review failed
	// or succeeded, and fall back to the platform key when the tenant
	// stored none.
	for _, tc := range []struct {
		seed boop294Seed
		name string
	}{
		{boop294Seed{hasStoredKey: true, status: store.StatusFailed}, "tenant key/failed prior"},
		{boop294Seed{hasStoredKey: true, status: store.StatusSucceeded}, "tenant key/succeeded prior"},
		{boop294Seed{status: store.StatusFailed}, "platform fallback/failed prior"},
		{boop294Seed{status: store.StatusSucceeded}, "platform fallback/succeeded prior"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			prior := seedBOOP294Run(t, h, tc.seed)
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
				if tc.seed.hasStoredKey {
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
	prior := seedBOOP294Run(t, h, boop294Seed{hasStoredKey: true, status: store.StatusFailed})
	client := h.kube.(*fake.Clientset)
	// Fail only the tenant-key (-byok) Secret create; the
	// github-token Secret (BOOP-564, written first) still works,
	// so the rollback this test pins is the tenant-key path.
	client.PrependReactor("create", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		create, ok := a.(k8stesting.CreateAction)
		if !ok {
			return false, nil, nil
		}
		secret, ok := create.GetObject().(*corev1.Secret)
		if !ok || !strings.HasSuffix(secret.Name, "-byok") {
			return false, nil, nil
		}
		return true, nil, apierrors.NewInternalError(errors.New("secret create failed"))
	})
	rowExistedAtJobCreate := false
	client.PrependReactor("create", "jobs", rowSeenBeforeJobReactor(h, ctx, &rowExistedAtJobCreate))
	id, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
	if err == nil || !strings.Contains(err.Error(), "tenant key secret") {
		t.Fatalf("CreateRerunJob error = %v, want Secret failure", err)
	}
	if _, err := client.BatchV1().Jobs("dev-tools").Get(ctx, id, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("rerun Job survived Secret failure: %v", err)
	}
	if !rowExistedAtJobCreate {
		t.Error("the run row was not yet persisted when the Job was created (QUB-101: row before Job)")
	}
	// BOOP-294 review F2 (updated with the BOOP-564 adversarial
	// review's TRAP-1): after the rollback, the rerun row is canceled —
	// the Job it tracked was deleted, nothing will ever produce a
	// terminal update for it, and leaving it pending/running forever
	// poisoned every subsequent submission for the tenant. The prior
	// still carries the superseded_by_id lineage. rowExistedAtJobCreate
	// above pins the QUB-101 ordering — these post-rollback assertions
	// cannot distinguish it from a refactor that moved the row write
	// between createJob and the Secret write, which leaves the same
	// shape.
	row, err := h.store.GetRun(ctx, id)
	if err != nil {
		t.Fatalf("get rerun row after rollback: %v", err)
	}
	if row.Status != store.StatusCanceled {
		t.Errorf("rerun row status = %q, want canceled (the Job it tracked was rolled back)", row.Status)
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
	prior := seedBOOP294Run(t, h, boop294Seed{hasStoredKey: true, status: store.StatusFailed})
	h.kmsProvider = failingKMS{}
	if _, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{}); !errors.Is(err, errTenantSecretDecrypt) {
		t.Fatalf("CreateRerunJob error = %v, want decrypt failure", err)
	}
	// BOOP-522: the count is the coordinate's run count, the prior
	// run included, so the assertion is that the failed re-run left
	// the count where it was.
	count, err := h.store.CountRunsForCoordinate(ctx, prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber, store.FacetOrDefault(prior.Facet))
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Errorf("rerun count = %d, want 1 (the prior run, and no re-run persisted)", count)
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil || len(jobs.Items) != 0 {
		t.Errorf("Jobs created after decrypt failure: err = %v", err)
	}
}

// boop294UnattributedSeed names the fixture axes for the advisory's
// row shape (review O2, round 4): whether the tenant has a stored BYOK
// key, and whether the tenant's github_app_id is stamped — an unstamped
// tenant is the legacy-row shape the advisory's sentinel arm must stay
// silent for.
type boop294UnattributedSeed struct {
	hasStoredKey bool
	stampAppID   bool
}

// seedBOOP294Unattributed seeds the acme tenant and lands an
// unattributed terminal prior owned by that installation — the row
// shape the advisory branch handles. The row cannot tell a legacy row
// from the verified-tenant lookup's fail-open; neither can the test,
// which is why the advisory fires on the row shape it observes.
//
// The handler's KMS provider is the noop provider here — the advisory's
// key check and the stored-key decrypt resolve through it (round 4 O1:
// the wiring is named so the fixture is not mistaken for data-only);
// sibling seedBOOP294Run wires the same line.
func seedBOOP294Unattributed(t *testing.T, h *Handler, seed boop294UnattributedSeed) store.Run {
	t.Helper()
	ctx := context.Background()
	if seed.hasStoredKey {
		seedTenantWithByokKey(t, h.store, "acme", boop417Key)
	} else {
		seedTenantWithNoKey(t, h.store, "acme")
	}
	h.kmsProvider = kms.NewNoop()
	if seed.stampAppID {
		instID := int64(12345)
		if _, err := h.store.UpsertTenant(ctx, store.Tenant{
			ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5, GitHubAppID: &instID,
		}); err != nil {
			t.Fatalf("stamp github app id: %v", err)
		}
	}
	prior := store.Run{
		ID: "boop-acme-repo-42-abcdef1", Owner: "acme", Repo: "repo", PRNumber: 42,
		CommitSHA: "abcdef1234567890", BaseRef: "main", ReviewNumber: 1,
		InstallationID: 12345, Status: store.StatusFailed, StartedAt: time.Now().UTC(),
	}
	if _, err := h.store.UpsertRun(ctx, prior); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return prior
}

// TestBOOP294RerunUnattributedPrior (review O1, round 2; control cell
// added in re-review 3 F3; sentinel-arm cell added in re-review 4): an
// unattributed prior — a legacy row or the verified-tenant lookup's
// fail-open, which the row shape cannot tell apart — reruns on the
// platform key. Three outcomes are pinned:
//
//   - stored key → the downgrade Warn fires;
//   - no stored key → it does not (the key guard's control);
//   - the installation maps to no tenant → NEITHER Warn fires (the
//     sentinel arm; removing the errors.Is exemption flips this cell).
func TestBOOP294RerunUnattributedPrior(t *testing.T) {
	for _, tc := range []struct {
		name              string
		seed              boop294UnattributedSeed
		wantDowngradeWarn bool
	}{
		{"stored key warns the downgrade", boop294UnattributedSeed{hasStoredKey: true, stampAppID: true}, true},
		{"no stored key is the control", boop294UnattributedSeed{stampAppID: true}, false},
		{"legacy row maps to no tenant stays silent", boop294UnattributedSeed{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			h := newTestHandlerWithStoreAndKube(t)
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			prior := seedBOOP294Unattributed(t, h, tc.seed)

			id, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
			if err != nil {
				t.Fatalf("CreateRerunJob: %v", err)
			}
			job, err := h.kube.BatchV1().Jobs("dev-tools").Get(ctx, id, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("get job: %v", err)
			}
			cont := byokContainer(t, job)
			assertEnvValue(t, cont.Env, "BOOP_OPENROUTER_API_KEY_PATH", "/secrets/openrouter-api-key")
			if findMount(cont, "/secrets/tenant-openrouter-api-key") != nil || findVolume(job, "tenant-openrouter-key") != nil {
				t.Error("unattributed rerun got the tenant key mount or volume")
			}
			if tc.wantDowngradeWarn && !strings.Contains(logs.String(), "rerun of an unattributed run keeps the platform key") {
				t.Errorf("the downgrade Warn is missing from the logs: %s", logs.String())
			}
			if !tc.wantDowngradeWarn && strings.Contains(logs.String(), "rerun of an unattributed run keeps the platform key") {
				t.Errorf("the downgrade Warn fired unexpectedly: %s", logs.String())
			}
			// The advisory-lookup-failure Warn belongs to the store-failure
			// test alone; no cell here may emit it — including the sentinel
			// cell, whose ErrUnknownTenant must stay exempt.
			if strings.Contains(logs.String(), "rerun advisory tenant lookup failed") {
				t.Errorf("the advisory lookup failure fired on a healthy store: %s", logs.String())
			}
		})
	}
}

// TestBOOP294RerunUnattributedPriorStoreFailure (re-review 3 F2): a
// store failure during the advisory's tenant lookup is not "no
// tenant" — the advisory says it could not run instead of collapsing
// the error into silence. The closed pool also fails the count that
// follows, so the rerun errors out; the assertion is that the signal
// was logged, not swallowed.
func TestBOOP294RerunUnattributedPriorStoreFailure(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStoreAndKube(t)
	var logs bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	// hasStoredKey does no work here: the closed pool fails the
	// advisory's lookup before any key check runs (round 4 O2).
	prior := seedBOOP294Unattributed(t, h, boop294UnattributedSeed{stampAppID: true})
	h.store.Close()

	_, err := h.CreateRerunJob(ctx, prior, "test", RerunTarget{})
	if err == nil {
		t.Fatal("CreateRerunJob with a closed store returned no error")
	}
	if !strings.Contains(logs.String(), "rerun advisory tenant lookup failed") {
		t.Errorf("the advisory's store-failure Warn is missing from the logs: %s", logs.String())
	}
}
