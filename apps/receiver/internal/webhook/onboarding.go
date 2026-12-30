package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// provisionStepError carries the onboarding step that failed alongside
// the underlying error. The admin resume pass uses the step to name its
// audit action, so a rewording of an error message can never silently
// degrade the action to the generic one. Error() stays the wrapped
// error's text verbatim so existing message assertions keep working.
type provisionStepError struct {
	step string
	err  error
}

func (e *provisionStepError) Error() string { return e.err.Error() }
func (e *provisionStepError) Unwrap() error { return e.err }

// tenantRepoResourceNames centralises the K8s object
// naming convention for per-tenant-repo resources. The
// pattern is
//
//	pvcName    = boop-<tenant>-<owner>-<name>
//	leaseName  = boop-<tenant>-<owner>-<name>-lock
//	initJob    = boop-init-<tenant>-<owner>-<name>
//
// Centralised so the receiver-side handler tests, the
// runner-side Lease acquire (BOOP-16), and the dashboard
// (BOOP-39) all reference the same string. A future
// change to the convention touches one place.
//
// The receiver rejects empty / missing fields because
// each segment lands in a K8s object name (RFC 1123
// subdomain), and an empty segment would either produce
// "boop--" (allowed but ugly) or, worse, collide across
// tenants if a future caller forgets to populate one.
//
// tenantID is the receiver's tenant slug; owner / name
// are the GitHub owner / repo slugs.
type tenantRepoResourceNames struct {
	PVCName   string
	LeaseName string
	InitJob   string
}

func newTenantRepoResourceNames(tenantID, owner, name string) (tenantRepoResourceNames, error) {
	if tenantID == "" || owner == "" || name == "" {
		return tenantRepoResourceNames{}, fmt.Errorf("onboarding: empty segment (tenant=%q owner=%q name=%q)", tenantID, owner, name)
	}
	return tenantRepoResourceNames{
		PVCName:   "boop-" + tenantID + "-" + owner + "-" + name,
		LeaseName: "boop-" + tenantID + "-" + owner + "-" + name + "-lock",
		InitJob:   initJobNameFor(tenantID, owner, name),
	}, nil
}

// initJobNameFor is the tenant_repo → init Job name mapping. The
// name is load-bearing twice: the completion callback's per-Job token
// is anchored to it (InternalOnboardingComplete re-derives it from the
// URL segments), and the reconciler needs it to find the Job a
// provisioning row belongs to. It is therefore defined once.
//
// Unlike newTenantRepoResourceNames it does not validate its
// segments: the reconciler hands it names already read from a stored
// row, and the HTTP path that needs validation has it upstream.
func initJobNameFor(tenantID, owner, name string) string {
	return "boop-init-" + tenantID + "-" + owner + "-" + name
}

// storageQuotaGi converts a tenant storage_quota_gb
// value to a Kubernetes resource.Quantity. The receiver
// uses GiB for consistency with the dashboard's quota
// knob (BOOP-26) and the per-tenant display; a future
// change to base-10 units would be a one-place edit
// here.
//
// storageQuotaGB is a positive integer; a non-positive
// value falls back to 1 GiB so a misconfigured tenant
// still gets a usable PVC. The fallback is load-bearing
// because a tenant with quota=0 would otherwise fail to
// create any PVC and silently break onboarding.
func storageQuotaGi(storageQuotaGB int) resource.Quantity {
	if storageQuotaGB <= 0 {
		storageQuotaGB = 1
	}
	return resource.MustParse(fmt.Sprintf("%dGi", storageQuotaGB))
}

// createPVCForTenantRepo creates the per-tenant-repo
// persistent volume claim. The access mode is RWX so
// multiple runner pods can attach — required even with
// Lease serialization (BOOP-16) because the LFS cache
// lives alongside the working tree and the controller
// may schedule review Jobs on different nodes.
//
// RWX is a hard requirement of the design, not a preference, so the
// class has to be one that can satisfy it. storageClass names that
// class (Config.TenantPVCStorageClass, from TENANT_PVC_STORAGE_CLASS);
// empty means "the cluster's default", which is correct only when the
// default is RWX-capable. A cluster whose default is a
// ReadWriteOnce-only provisioner (bare-metal local-path, the common
// homelab shape) leaves this claim Pending forever: the init Job's pod
// never schedules, the Job dies at its 30-minute deadline, its TTL
// deletes the evidence an hour later, and the repo reads "never
// synced" with nothing on screen explaining why. That failure is the
// reason this is configurable instead of implicit.
// tenantLabel is the sanitized `boop.qubit/tenant` value
// the init Job carries (2026-10-23 review, F3: deriving the
// label by splitting the PVC name truncated hyphenated
// tenants, so the PVC and the Job disagreed).
//
// namespace is where the PVC is created; OnboardTenantRepo
// passes Config.TargetNamespace so onboarding follows the
// same namespace the review path reads (BOOP-395).
//
// Already-exists is treated as success so a re-onboard
// (operator deletes the tenant_repo row, recreates it,
// runs OnboardTenantRepo again) does not fail on the
// PVC's lifetime. The Lease and init Job follow the same
// pattern.
func createPVCForTenantRepo(ctx context.Context, kube kubernetes.Interface, namespace string, names tenantRepoResourceNames, tenantLabel string, storageQuotaGB int, storageClass string) error {
	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      names.PVCName,
			Namespace: namespace,
			Labels: map[string]string{
				"app":               "boop",
				"boop.qubit/role":   "tenant-repo-pvc",
				"boop.qubit/tenant": tenantLabel,
			},
		},
		Spec: corev1.PersistentVolumeClaimSpec{
			AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteMany},
			StorageClassName: storageClassNamePtr(storageClass),
			Resources: corev1.VolumeResourceRequirements{
				Requests: corev1.ResourceList{
					corev1.ResourceStorage: storageQuotaGi(storageQuotaGB),
				},
			},
		},
	}
	_, err := kube.CoreV1().PersistentVolumeClaims(namespace).Create(ctx, pvc, metav1.CreateOptions{})
	if isAlreadyExists(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("create pvc %s: %w", names.PVCName, err)
	}
	return nil
}

// storageClassNamePtr leaves an unset class unset so the cluster's
// default StorageClass applies. A pointer to "" is not the same thing:
// it means "this claim joins no class", which binds nothing and hides
// the real problem behind an unbound claim.
func storageClassNamePtr(class string) *string {
	if class == "" {
		return nil
	}
	return &class
}

// createLeaseForTenantRepo creates the per-tenant-repo
// Lease object. The Lease is empty at creation time;
// the runner acquires it (BOOP-16) before reading the
// working tree and releases it after.
//
// tenantLabel is the sanitized `boop.qubit/tenant` value,
// derived once by newTenantRepoIdentity and passed in by
// OnboardTenantRepo — matching the PVC builder's contract,
// so the two resources can never disagree (2026-10-23 review, F3).
//
// namespace is where the Lease is created; OnboardTenantRepo
// passes Config.TargetNamespace so the review path's
// acquire/release (handler.go, k8s_reconcile.go) resolves the
// same object (BOOP-395).
//
// We initialise holderIdentity to an empty string and
// acquireTime / renewTime to nil — the Lease object
// exists for the runner's mutual-exclusion, not as a
// holder-of-record. The empty initial state is the
// right "no one holds it" representation; a future
// observability pass that wants to know "when did the
// last holder release?" can read the Lease's
// Transitions field (Kubernetes populates it on every
// acquire / release).
func createLeaseForTenantRepo(ctx context.Context, kube kubernetes.Interface, namespace string, names tenantRepoResourceNames, tenantLabel string) error {
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      names.LeaseName,
			Namespace: namespace,
			Labels: map[string]string{
				tenantRepoLeaseAppLabelKey:  tenantRepoLeaseAppLabelValue,
				tenantRepoLeaseRoleLabelKey: tenantRepoLeaseRoleLabelVal,
				"boop.qubit/tenant":         tenantLabel,
			},
		},
	}
	_, err := kube.CoordinationV1().Leases(namespace).Create(ctx, lease, metav1.CreateOptions{})
	if isAlreadyExists(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("create lease %s: %w", names.LeaseName, err)
	}
	return nil
}

// tenantRepoIdentity keeps the raw tenant/repo coordinates and the
// sanitized tenant label together through init Job construction.
type tenantRepoIdentity struct {
	TenantID    string
	TenantLabel string
	Owner       string
	Name        string
}

// newTenantRepoIdentity derives the tenant label once so every
// onboarding resource can share it.
func newTenantRepoIdentity(tenantID, owner, name string) tenantRepoIdentity {
	return tenantRepoIdentity{
		TenantID:    tenantID,
		TenantLabel: sanitizeLabelValue(tenantID),
		Owner:       owner,
		Name:        name,
	}
}

// initJobDashboard keeps the receiver URL and per-Job token together so
// call sites cannot transpose them.
type initJobDashboard struct {
	URL   string
	Token string
}

// buildInitJobForTenantRepo builds the typed batchv1.Job
// that runs the heavy clone. The Job is intentionally
// narrow — it does not run any of the LLM stages; the
// runner's BOOP_INIT_MODE early-exit path handles the
// git dance and POSTs /api/internal/onboarding/.../complete
// when the working tree is ready.
//
// Same pod security context as a review Job (read-only
// root filesystem, runAsNonRoot, drop ALL capabilities,
// seccomp RuntimeDefault). The init mode shares the
// runner's image so a future change to the toolchain image
// rolls the init path along with the review path.
//
// The volumeMount mounts the PVC at /work — the same path
// the review Job uses, so the runner's working-tree code
// paths do not branch between init and review modes.
//
// BOOP-107: "same path" now also means the same thing on the
// PVC. The mount carries SubPath tenantRepoSubPath(...), so
// /work in this pod and /work in a review pod resolve to the
// same directory (<pvc>/<tenant>/<owner>-<name>). Without the
// SubPath the init Job wrote its clone to <pvc>/repo — a path
// no review Job mounts — and every review silently re-cloned.
// See the comment on the mount below.
//
// identity.TenantLabel is the sanitized `boop.qubit/tenant` value,
// derived once by newTenantRepoIdentity. OnboardTenantRepo passes
// the same value to the PVC, Lease, and init Job builders, so all
// three resources carry the same derivation (re-review #3,
// F1: the builder used to sanitize the raw tenant ID independently,
// which kept the one-derivation rule true only by coincidence
// of identical inputs).
//
// namespace is where the init Job is created; OnboardTenantRepo
// passes Config.TargetNamespace so the init Job lands next to
// the PVC and Lease it provisions (BOOP-395).
func buildInitJobForTenantRepo(
	namespace string,
	names tenantRepoResourceNames,
	identity tenantRepoIdentity,
	defaultBranch string,
	installationID string,
	dashboard initJobDashboard,
	image string,
	storageQuotaGB int,
) (*batchv1.Job, error) {
	if identity.TenantLabel == "" {
		return nil, errors.New("build init job: empty tenant label")
	}
	if err := validateInstallationIDString(installationID); err != nil {
		return nil, fmt.Errorf("build init job: %w", err)
	}
	if dashboard.Token == "" {
		return nil, errors.New("build init job: empty dashboard token (BOOP-13 wiring gap)")
	}
	if image == "" {
		return nil, errors.New("build init job: empty image")
	}

	ttl := int32(jobTTLSeconds)
	backoff := int32(0)
	// Init jobs have a tighter deadline than review Jobs:
	// 30 min is the ceiling for a heavy clone (LFS pull
	// for a >5 GB repo is the worst case). A future
	// ceiling bump lives in one place.
	deadline := int64(1800)
	trueVal := true
	falseVal := false

	podSec := &corev1.PodSecurityContext{
		RunAsUser:    ptrInt64(jobRunAsUser),
		RunAsGroup:   ptrInt64(jobRunAsGroup),
		RunAsNonRoot: &trueVal,
		FSGroup:      ptrInt64(jobFSGroup),
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}
	contSec := &corev1.SecurityContext{
		ReadOnlyRootFilesystem:   &trueVal,
		AllowPrivilegeEscalation: &falseVal,
		Capabilities: &corev1.Capabilities{
			Drop: []corev1.Capability{"ALL"},
		},
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}

	annotations := map[string]string{
		"boop/owner":  identity.Owner,
		"boop/repo":   identity.Name,
		"boop/tenant": identity.TenantID,
	}

	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      names.InitJob,
			Namespace: namespace,
			Labels: map[string]string{
				"app":               "boop",
				"boop.qubit/init":   "true",
				"boop.qubit/role":   "tenant-repo-init",
				"boop.qubit/tenant": identity.TenantLabel,
				"boop.qubit/owner":  sanitizeLabelValue(identity.Owner),
				"boop.qubit/repo":   sanitizeLabelValue(identity.Name),
			},
			Annotations: annotations,
		},
		Spec: batchv1.JobSpec{
			TTLSecondsAfterFinished: &ttl,
			BackoffLimit:            &backoff,
			ActiveDeadlineSeconds:   &deadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: map[string]string{
						"app":               "boop",
						"boop.qubit/init":   "true",
						"boop.qubit/role":   "tenant-repo-init",
						"boop.qubit/tenant": identity.TenantLabel,
					},
				},
				Spec: corev1.PodSpec{
					RestartPolicy:      corev1.RestartPolicyNever,
					ServiceAccountName: boopJobServiceAccount,
					SecurityContext:    podSec,
					Containers: []corev1.Container{
						{
							Name:            "init",
							Image:           image,
							ImagePullPolicy: corev1.PullIfNotPresent,
							// The runner image has a CMD, not an
							// ENTRYPOINT. Setting Args without
							// Command replaces the image CMD, and the
							// runtime execs the first arg as the
							// binary: "exec: \"--init-mode\":
							// executable file not found in $PATH". The
							// init container never started, which is
							// why no tenant repo ever reached
							// onboarding_state=ready. The command is
							// explicit; the arg stays as the
							// operator-readable mode marker.
							Command: []string{"node", "dist/index.js"},
							Args: []string{
								"--init-mode",
							},
							Env: []corev1.EnvVar{
								// BOOP_INIT_MODE=1 is the load-bearing
								// gate the runner's index.ts checks at
								// startup. Nothing parses --init-mode
								// from argv, so the arg documents the
								// mode for anyone reading the Job
								// rather than gating anything.
								{Name: "BOOP_INIT_MODE", Value: "1"},
								{Name: "PR_OWNER", Value: identity.Owner},
								{Name: "PR_REPO", Value: identity.Name},
								{Name: "PR_BASE_REF", Value: defaultBranch},
								// BOOP-564: the init Job holds no App
								// credential either. The receiver minted
								// a narrowed installation token for this
								// run (contents: read, the one repository)
								// and mounted it as a 0400 file; the env
								// var is a pointer, never a value.
								{Name: "BOOP_GITHUB_TOKEN_PATH", Value: githubTokenMountPath},
								{Name: "BOOP_TENANT_ID", Value: identity.TenantID},
								// The init path needs to post back
								// the "complete" notification; the
								// receiver's internal route accepts
								// the same per-Job token shape (it
								// runs inside the cluster and can be
								// read off the receiver's
								// internal-only endpoint).
								{Name: "BOOP_DASHBOARD_URL", Value: dashboard.URL},
								{Name: "BOOP_DASHBOARD_TOKEN", Value: dashboard.Token},
								{Name: "BOOP_JOB_NAME", Value: names.InitJob},
							},
							SecurityContext: contSec,
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse(jobCPURequest),
									corev1.ResourceMemory: resource.MustParse(jobMemRequest),
								},
								Limits: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse(jobCPULimit),
									corev1.ResourceMemory: resource.MustParse(jobMemLimit),
								},
							},
							VolumeMounts: []corev1.VolumeMount{
								{
									Name:      tenantRepoVolume,
									MountPath: workMountPath,
									// BOOP-107: scope the mount to the
									// same on-PVC subdirectory the review
									// Job mounts (tenantRepoSubPath).
									//
									// This mount used to cover the whole PVC
									// with no SubPath, so the init Job's
									// clone landed at <pvc>/repo while every
									// review Job read
									// <pvc>/<tenant>/<owner>-<name>/repo.
									// The two never met: the review path's
									// `git rev-parse --git-dir` empty-PVC
									// probe therefore failed on EVERY
									// review and fell back to a full clone,
									// so the init Job's clone and its full
									// LFS pull were written to a tree no
									// review ever read.
									//
									// The comment above this function
									// claimed /work was "the same path the
									// review Job uses" — true of the mount
									// path, false of what it resolves to on
									// the PVC. The fix is one SubPath.
									// (This Job no longer builds the
									// structural index; each review builds
									// its own from its checkout.)
									SubPath: tenantRepoSubPath(identity.TenantID, identity.Owner, identity.Name),
								},
								{
									Name:      githubTokenVolume,
									ReadOnly:  true,
									SubPath:   githubTokenSecretKey,
									MountPath: githubTokenMountPath,
								},
								{Name: tmpVolume, MountPath: tmpMountPath},
							},
						},
					},
					Volumes: []corev1.Volume{
						{
							Name: tenantRepoVolume,
							VolumeSource: corev1.VolumeSource{
								PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{
									ClaimName: names.PVCName,
								},
							},
						},
						{
							Name: githubTokenVolume,
							VolumeSource: corev1.VolumeSource{
								Secret: &corev1.SecretVolumeSource{
									SecretName:  githubTokenSecretName(names.InitJob),
									DefaultMode: ptrInt32(secretFileMode),
									// Not optional, same contract as the
									// review Job's token mount: an init
									// Job without its repository
									// credential cannot clone, and a
									// silent unauthenticated clone is
									// worse than a ContainerCreating pod.
									Items: []corev1.KeyToPath{
										{Key: githubTokenSecretKey, Path: githubTokenSecretKey},
									},
								},
							},
						},
						{
							Name: tmpVolume,
							VolumeSource: corev1.VolumeSource{
								EmptyDir: &corev1.EmptyDirVolumeSource{},
							},
						},
					},
				},
			},
		},
	}, nil
}

// initTokenPermissions is the init run's permission set. The init
// path has no runner profile of its own (profiles are facets of the
// run identity, and the init Job is not a run), so the set is named
// here once, at the mint that consumes it: contents: read is all a
// clone + LFS pull needs, plus the metadata GitHub always grants.
func initTokenPermissions() store.Profile {
	return store.Profile{
		Name:             "init",
		TokenPermissions: map[string]string{"contents": "read", "metadata": "read"},
		RepositoryScope:  "repo",
	}
}

// createInitJobForTenantRepo submits the init Job to the
// cluster.
//
// A RUNNING Job means an onboarding is genuinely in flight, so
// already-exists is success there — the same tolerance the PVC and
// Lease helpers apply.
//
// A FINISHED Job is not. The name is deterministic
// (initJobNameFor) because the completion callback's per-Job token is
// anchored to it, so a resync cannot pick a fresh name, and
// TTLSecondsAfterFinished keeps the finished Job alive for an hour.
// Treating that as success made resync a silent no-op for up to an
// hour: the row went back to "provisioning", no clone ran, and the
// only thing that eventually changed was the TTL deleting the last
// trace. The finished Job is deleted here so the replacement can
// claim the name. That delete-then-create is the same shape
// checkJobSlot already uses for a failed review Job.
func createInitJobForTenantRepo(
	ctx context.Context,
	kube kubernetes.Interface,
	namespace string,
	names tenantRepoResourceNames,
	identity tenantRepoIdentity,
	defaultBranch string,
	installationID string,
	dashboard initJobDashboard,
	image string,
	storageQuotaGB int,
	// afterCreate writes the per-Job GitHub token Secret once the
	// Job exists (the ownerReference needs the server-assigned UID).
	// It is called only when this call created the Job; an
	// already-running Job keeps the Secret it already has. A failure
	// deletes the Job it was for and fails the submit, the same
	// contract as every other per-Job Secret.
	afterCreate func(ctx context.Context, job *batchv1.Job) error,
) error {
	job, err := buildInitJobForTenantRepo(namespace, names, identity, defaultBranch, installationID, dashboard, image, storageQuotaGB)
	if err != nil {
		return err
	}
	created, createErr := kube.BatchV1().Jobs(namespace).Create(ctx, job, metav1.CreateOptions{})
	if createErr == nil {
		// Secret templating race note inherited from the review
		// path: the pod may start before the Secret lands; the
		// kubelet retries the mount rather than failing the Job.
		return afterCreate(ctx, created)
	}
	if !isAlreadyExists(createErr) {
		return fmt.Errorf("create init job %s: %w", names.InitJob, createErr)
	}

	existing, getErr := kube.BatchV1().Jobs(namespace).Get(ctx, names.InitJob, metav1.GetOptions{})
	if getErr != nil {
		if isNotFound(getErr) {
			// The TTL collector won the race between Create and
			// Get. One retry is enough: the only way to hit
			// AlreadyExists and then NotFound is that collection,
			// which does not repeat.
			created, retryErr := kube.BatchV1().Jobs(namespace).Create(ctx, job, metav1.CreateOptions{})
			if retryErr != nil {
				return fmt.Errorf("create init job %s: %w", names.InitJob, retryErr)
			}
			return afterCreate(ctx, created)
		}
		return fmt.Errorf("inspect init job %s: %w", names.InitJob, getErr)
	}
	if !jobIsTerminal(existing) {
		return nil
	}
	if delErr := kube.BatchV1().Jobs(namespace).Delete(ctx, names.InitJob, metav1.DeleteOptions{}); delErr != nil && !isNotFound(delErr) {
		return fmt.Errorf("replace finished init job %s: %w", names.InitJob, delErr)
	}
	created, recreateErr := kube.BatchV1().Jobs(namespace).Create(ctx, job, metav1.CreateOptions{})
	if recreateErr != nil {
		return fmt.Errorf("create init job %s: %w", names.InitJob, recreateErr)
	}
	return afterCreate(ctx, created)
}

// OnboardTenantRepo provisions the cluster-side
// resources for a tenant-repo: PVC + Lease + init Job,
// then writes the tenant_repos row with the assigned
// names and onboarding_state=provisioning. The init Job
// flips the state to "ready" when the working tree is
// ready (via POST /api/internal/onboarding/.../complete).
//
// callerBranch is the caller's already-resolved default branch —
// the installation payload's value on the webhook path — or empty
// to let resolveOnboardingBranch resolve it (the admin onboard
// route and the tenant-console add/resync routes pass empty; the
// admin tenant-resume pass passes the row's recorded branch, the
// one caller whose value is row-provenance). The name is the
// contract:
// whatever the caller passes here is treated as resolved and will
// write the row, so a caller without a resolution passes empty
// rather than a guess. The chain returns two values: the init
// Job's PR_BASE_REF always carries a concrete branch, while the
// row write carries empty unless callerBranch or the GitHub fetch
// produced one, so the store's empty-means-no-change guard
// decides what a conflicting row keeps (BOOP-394).
//
// The function is idempotent on re-call: every K8s
// resource creation is already-exists-tolerant, and the
// tenant_repos row is upserted. A re-onboard is the
// operator's recovery path when the init Job failed
// and the PVC / Lease were never deleted.
//
// Returns the assigned PVC + Lease + Job names so the
// HTTP layer can echo them back to the caller. A
// partial failure (e.g. PVC succeeded but Lease failed)
// leaves the cluster in a recoverable state; the operator can
// re-run OnboardTenantRepo to resume.
//
// A failure AFTER the row write — the init Job create, or the
// delete-replace of a finished one — leaves the row in its new
// "provisioning" shape, not its old one. That is deliberate: the row
// records the attempt, and the reconciler marks it "failed" once the
// attempt is provably over, which is truer than leaving a row that
// describes a state the cluster is no longer in.
func (h *Handler) OnboardTenantRepo(ctx context.Context, tenantID, owner, name, callerBranch string) (store.TenantRepo, error) {
	if h.store == nil {
		return store.TenantRepo{}, &provisionStepError{step: "data", err: errors.New("onboarding: data layer disabled")}
	}
	if h.kube == nil {
		return store.TenantRepo{}, &provisionStepError{step: "kube", err: errors.New("onboarding: kube client not configured")}
	}
	if h.cfg.TargetNamespace == "" {
		// Fail closed with the cause named, the same contract
		// FetchPodLogs and the router controller apply: an empty
		// target namespace would otherwise surface as a confusing
		// API error from the first create instead (BOOP-395
		// review, F2).
		return store.TenantRepo{}, &provisionStepError{step: "namespace", err: errors.New("onboarding: target namespace unset")}
	}
	tenant, err := h.store.GetTenant(ctx, tenantID)
	if err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "tenant", err: fmt.Errorf("onboarding: load tenant: %w", err)}
	}
	if tenant.GitHubAppID == nil || *tenant.GitHubAppID <= 0 {
		return store.TenantRepo{}, &provisionStepError{step: "tenant", err: errors.New("onboarding: tenant has no GitHub installation")}
	}

	// BOOP-564: the init run's narrowed installation token. Minted
	// before any cluster side effect — a failed mint refuses the
	// submit with nothing written: no PVC, no Lease, no Job, no row.
	// contents: read is all a clone + LFS pull needs, scoped to the
	// one repository. The Secret itself is written after the Job
	// create (the ownerReference needs the UID).
	initInstallationToken, initMintErr := h.mintJobInstallationToken(ctx, *tenant.GitHubAppID, initTokenPermissions(), name)
	if initMintErr != nil {
		return store.TenantRepo{}, &provisionStepError{step: "token", err: fmt.Errorf("onboarding: mint installation token: %w", initMintErr)}
	}

	names, err := newTenantRepoResourceNames(tenantID, owner, name)
	if err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "names", err: err}
	}

	// The identity constructor derives the tenant label once. The PVC,
	// Lease, and init Job builders all receive it; none re-derive it.
	identity := newTenantRepoIdentity(tenantID, owner, name)

	// BOOP-395: every onboarding resource is created in
	// Config.TargetNamespace — the namespace the rest of the
	// receiver already uses — so the Lease the review path's
	// AcquireLease/ReleaseLease (handler.go, k8s_reconcile.go)
	// target is the same object createLeaseForTenantRepo made.
	if err := createPVCForTenantRepo(ctx, h.kube, h.cfg.TargetNamespace, names, identity.TenantLabel, tenant.StorageQuotaGB, h.cfg.TenantPVCStorageClass); err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "pvc", err: err}
	}
	if err := createLeaseForTenantRepo(ctx, h.kube, h.cfg.TargetNamespace, names, identity.TenantLabel); err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "lease", err: err}
	}

	// Build the dashboard token using the same
	// per-Job mint path as a review Job so the init
	// Job's posts back to the receiver go through the
	// same gate. The deadline is the init Job's
	// ActiveDeadlineSeconds + 5-minute grace (the
	// jobTokenGrace constant in dashboard.go).
	initToken, err := mintJobToken(h.cfg.JobTokenSecret, names.InitJob, jobTokenDeadline(time.Now(), 30*time.Minute))
	if err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "token", err: fmt.Errorf("onboarding: mint init job token: %w", err)}
	}
	dashboard := initJobDashboard{
		URL:   h.receiverServiceURL(),
		Token: initToken,
	}

	// BOOP-394: the default branch is resolved through one chain —
	// resolveOnboardingBranch — so the fallback policy has a single
	// home. The Job's PR_BASE_REF always carries a concrete branch;
	// the row write carries empty whenever the chain ended in a
	// guess, and the store's empty-means-no-change guard decides.
	jobBranch, rowBranch := h.resolveOnboardingBranch(ctx, tenantID, owner, name, callerBranch)

	// Write the tenant_repos row BEFORE submitting the init Job.
	// The completion callback updates a row by key and treats a
	// missing row as a no-op, so a Job that finished before the
	// row existed would report success into nothing and leave the
	// row "provisioning" forever. The window is short — the Job
	// has to schedule, pull a 2 GB image, and clone — but it is
	// real, and ordering it away costs nothing: the row now fails
	// closed in the other direction, since a row written without a
	// Job is exactly what the reconciler's grace exists for.
	//
	// onboarding_state stays at "provisioning" until the init Job
	// POSTs the complete endpoint. The store stamps
	// provisioning_since on this write: that is the clock the
	// reconciler compares the grace against.
	row := store.TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            name,
		PVCName:         names.PVCName,
		LeaseName:       names.LeaseName,
		DefaultBranch:   rowBranch,
		OnboardingState: store.OnboardingProvisioning,
	}
	out, err := h.store.UpsertTenantRepo(ctx, row)
	if err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "repo", err: fmt.Errorf("onboarding: upsert tenant_repo: %w", err)}
	}

	installationID := fmt.Sprintf("%d", *tenant.GitHubAppID)
	if err := createInitJobForTenantRepo(
		ctx, h.kube, h.cfg.TargetNamespace, names, identity, jobBranch, installationID, dashboard,
		h.cfg.JobImage, tenant.StorageQuotaGB,
		func(ctx context.Context, job *batchv1.Job) error {
			return h.writeGitHubTokenSecretOrRollback(ctx, job, initInstallationToken)
		},
	); err != nil {
		return store.TenantRepo{}, &provisionStepError{step: "init_job", err: err}
	}
	return out, nil
}

// CompleteTenantRepoOnboarding flips the tenant_repo
// row's onboarding_state from "provisioning" to "ready"
// and stamps last_synced_at + last_synced_sha. Called by
// the init Job's BOOP_INIT_MODE=1 path via POST
// /api/internal/onboarding/{tenant}/{owner}/{name}/complete.
//
// The token check is the same per-Job gate as the runner
// endpoints: the init Job's BOOP_DASHBOARD_TOKEN is the
// token minted for the init Job's name, and the URL's
// :tenant/:owner/:name segments must match the
// token-bearing Job's tenant / owner / name (re-derived
// from the init Job's K8s name).
//
// Returns the post-merge row. A missing tenant_repo row
// is a no-op (the init Job may have raced an operator
// delete); the init Job retries once and then exits
// non-zero, which K8s surfaces as a failed init Job.
//
// The state write is deliberately unconditional, with no prior-state
// guard, and that is load-bearing for the reconciler: a mark of
// "failed" there is a verdict justified by the snapshot it read, and the
// resync's fresh Job must still be able to make the row "ready" through
// this callback. A prior-state guard added here turns that recovery
// into a permanent failure; the coupling is named at
// reconcileOneOnboarding too.
//
// The store call is split into two: MarkOnboardingState
// for the load-bearing state flip, then a targeted
// UPDATE for the timestamp / SHA. We avoid the
// upsertTenantRepo path here because that helper
// upserts every mutable field — including PVCName /
// LeaseName — and a no-op upsert from this caller would
// accidentally blank the PVC / Lease columns. The
// dedicated UPDATE statement is one line of SQL and
// keeps the data-layer contract: nothing else here
// touches PVCName / LeaseName.
func (h *Handler) CompleteTenantRepoOnboarding(ctx context.Context, tenantID, owner, name, headSHA string) error {
	if h.store == nil {
		return errors.New("complete onboarding: data layer disabled")
	}
	if err := h.store.MarkOnboardingState(ctx, tenantID, owner, name, store.OnboardingReady); err != nil {
		return fmt.Errorf("complete onboarding: %w", err)
	}
	if headSHA != "" {
		now := time.Now().UTC()
		if _, err := h.store.DB().ExecContext(ctx, `
			UPDATE tenant_repos
			SET last_synced_at = $1, last_synced_sha = $2
			WHERE tenant_id = $3 AND owner = $4 AND name = $5
		`, now.Format(time.RFC3339Nano), headSHA, tenantID, owner, name); err != nil {
			return fmt.Errorf("complete onboarding: stamp last_synced: %w", err)
		}
	}
	return nil
}

// ptrInt64 is the int64 variant used by the buildJob
// path; exported from jobbuilder.go. Re-declared here
// would be a cycle, so the helpers above import what
// they need from jobbuilder.go (buildInitJobForTenantRepo
// uses ptrInt64 via the security-context block).
//
// (No actual conflict; ptrInt64 is already exported.)

// OnboardTenantRepoRequest is the body of POST
// /api/admin/tenants/{id}/repos. The receiver-side
// helper accepts just owner + name today; future
// fields (default_branch override, explicit storage
// quota, etc.) land here as additive fields so the
// wire shape stays backward-compatible.
type OnboardTenantRepoRequest struct {
	Owner string `json:"owner"`
	Name  string `json:"name"`
}

// OnboardTenantRepoResponse is the load-bearing reply:
// the caller (the platform admin UI, or a future
// GitHub-app onboarding flow) gets back the assigned
// K8s object names so a follow-up "show me the
// resources" call is one SELECT away.
type OnboardTenantRepoResponse struct {
	TenantID        string `json:"tenant_id"`
	Owner           string `json:"owner"`
	Name            string `json:"name"`
	PVCName         string `json:"pvc_name"`
	LeaseName       string `json:"lease_name"`
	OnboardingState string `json:"onboarding_state"`
}

// AdminOnboardTenantRepo handles POST
// /api/admin/tenants/{id}/repos. The route is the
// platform-admin path: until BOOP-23 lands the
// per-tenant GitHub App onboarding, an admin onboard
// repos by hand.
//
// BOOP-75: the auth gate is the dashboard session + the
// platform_admin claim (RequireSession(RequirePlatformAdmin
// in main.go), the same model every other /api/admin/*
// route uses. The per-Job token gate BOOP-14 originally
// shipped here is gone — its callers were operator-driven
// (the admin UI / CLI), so the in-handler checkJobToken
// was the second auth model on the /api/admin/ prefix;
// unifying on the session gate left the completion
// callback (which re-uses checkJobToken via its own
// InternalOnboardingComplete handler at /api/internal/)
// as the only per-Job-token route.
//
// Body shape: { "owner": "...", "name": "..." }.
// Missing owner / name is a 400. The handler writes
// the response as JSON for the admin UI; the test
// fixture decodes the same shape.
func (h *Handler) AdminOnboardTenantRepo(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	var body OnboardTenantRepoRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Owner == "" || body.Name == "" {
		http.Error(w, "owner and name are required", http.StatusBadRequest)
		return
	}

	// BOOP-394: the default branch resolves inside
	// OnboardTenantRepo — resolveOnboardingBranch fetches it from
	// GitHub through the App installation client when the caller
	// passes empty, so the init Job's PR_BASE_REF and the
	// tenant_repos.default_branch column carry the same resolution.
	out, err := h.OnboardTenantRepo(r.Context(), tenantID, body.Owner, body.Name, "")
	if err != nil {
		h.logger.Warn("onboard tenant repo", "tenant", tenantID, "owner", body.Owner, "name", body.Name, "err", err)
		http.Error(w, "onboard failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusAccepted, OnboardTenantRepoResponse{
		TenantID:        out.TenantID,
		Owner:           out.Owner,
		Name:            out.Name,
		PVCName:         out.PVCName,
		LeaseName:       out.LeaseName,
		OnboardingState: string(out.OnboardingState),
	})
}

// resolveDefaultBranch resolves a repository's default branch
// from GitHub through the App installation client. It is the
// GitHub leg of resolveOnboardingBranch — the fallback policy's
// single home — and no longer has direct route callers: the
// admin / tenant-console paths pass an empty branch to
// OnboardTenantRepo and the chain fetches for them.
//
// The resolution is best-effort: a nil ghClient, a failed call,
// or an unknown tenant returns "" (not "main") so the chain
// moves to its next half. Returning "main" here would clobber a
// correct default_branch the installation path wrote — the exact
// defect BOOP-394 resolves.
//
// Every failure return warns with the repo coordinates: a first
// onboarding under a GitHub outage bakes the fallback into the
// tenant_repos row, and without the log a stuck provisioning is
// indistinguishable from a real resolution.
func (h *Handler) resolveDefaultBranch(ctx context.Context, tenantID, owner, name string) string {
	if h.ghClient == nil || h.store == nil {
		// A wiring gap, not a transient outage: only the chain
		// calls this, so reaching it with both nil means a
		// hand-built Handler (or a boot) carries neither.
		h.logger.Warn("resolve default branch: no github client or store",
			"tenant", tenantID, "owner", owner, "name", name)
		return ""
	}
	tenant, err := h.store.GetTenant(ctx, tenantID)
	if err != nil {
		h.logger.Warn("resolve default branch: read tenant",
			"tenant", tenantID, "owner", owner, "name", name, "err", err)
		return ""
	}
	if tenant.GitHubAppID == nil || *tenant.GitHubAppID <= 0 {
		h.logger.Warn("resolve default branch: tenant has no github installation",
			"tenant", tenantID, "owner", owner, "name", name)
		return ""
	}
	client := h.ghClient.ClientFor(*tenant.GitHubAppID)
	branch, err := client.FetchRepoDefaultBranch(ctx, owner, name)
	if err != nil {
		h.logger.Warn("resolve default branch: github call failed",
			"tenant", tenantID, "owner", owner, "name", name,
			"installation", *tenant.GitHubAppID, "err", err)
		return ""
	}
	return branch
}

// tenantRepoRead returns the tenant_repo read seam: the injected
// faulting reader when one is wired, otherwise the concrete
// store. Named for the pendingReviewRead sibling. Unlike that
// accessor it has no not-wired arm: the only caller,
// resolveOnboardingBranch, runs behind OnboardTenantRepo's
// nil-store entry guard, so the returned reader is always
// callable — and when neither seam nor store is wired the
// interface would wrap a nil store, which is why that guard
// exists.
func (h *Handler) tenantRepoRead() tenantRepoReader {
	if h.tenantRepoReads != nil {
		return h.tenantRepoReads
	}
	return h.store
}

// resolveOnboardingBranch is the single home for the onboarding
// default-branch fallback policy (BOOP-394): one chain, two
// consumers. callerBranch is the value the caller already
// resolved — the installation payload's default_branch — or empty
// to let the chain resolve.
//
// The chain, in order:
//
//  1. callerBranch, when non-empty (the webhook payload).
//  2. a GitHub fetch through the installation client
//     (resolveDefaultBranch — the admin / tenant-console paths'
//     resolution; warns on failure).
//  3. the tenant_repo row's recorded value — the re-onboard
//     recovery half: the Job keeps cloning the branch the row
//     records. Warns, distinguishing a failed read from a
//     genuinely absent row so a store outage is not mistaken for
//     onboarding state.
//  4. "main" as the last resort.
//
// It returns two values:
//
//   - jobBranch: what the init Job's PR_BASE_REF carries. Always
//     non-empty — the chain ends at "main", and the runner's
//     assertSafeRef rejects an empty ref.
//   - rowBranch: what the tenant_repos upsert receives. It
//     mirrors callerBranch when the caller supplied one and the
//     GitHub fetch otherwise; the chain never invents a row value
//     of its own. When the chain fell back — to the row's
//     recorded value or to "main" — rowBranch is empty: the
//     INSERT coerces it to 'main' (a fresh onboarding is
//     byte-identical to the old hardcoded value) and the
//     empty-means-no-change COALESCE guard — not the fallback —
//     decides what a conflicting row keeps. That matters when
//     the row read itself failed: the row may exist and record
//     a different branch, and a guessed "main" would permanently
//     rewrite it. The flip side is on the caller: a callerBranch
//     the caller did not resolve (a hardcoded branch) WILL write
//     the row, which is why the parameter carries its contract in
//     its name.
func (h *Handler) resolveOnboardingBranch(ctx context.Context, tenantID, owner, name, callerBranch string) (jobBranch, rowBranch string) {
	branch := callerBranch
	if branch == "" {
		branch = h.resolveDefaultBranch(ctx, tenantID, owner, name)
	}
	if branch != "" {
		return branch, branch
	}
	// Both halves unresolved. The row is the recovery half; its
	// value feeds the Job but never rewrites the row itself.
	existing, err := h.tenantRepoRead().GetTenantRepo(ctx, tenantID, owner, name)
	if err == nil && existing.DefaultBranch != "" {
		h.logger.Warn("onboarding: default branch unresolved; using the row's recorded value",
			"tenant", tenantID, "owner", owner, "name", name,
			"default_branch", existing.DefaultBranch)
		return existing.DefaultBranch, ""
	}
	if err != nil && !errors.Is(err, store.ErrUnknownTenantRepo) {
		// The read itself failed (DB, network). Surface the
		// error and fall back to main — distinguish it from a
		// genuinely absent row so a store outage is not
		// mistaken for onboarding state.
		h.logger.Warn("onboarding: tenant_repo read failed; default branch falls back to main",
			"tenant", tenantID, "owner", owner, "name", name, "err", err)
		return "main", ""
	}
	h.logger.Warn("onboarding: no tenant_repo row; default branch falls back to main",
		"tenant", tenantID, "owner", owner, "name", name)
	return "main", ""
}

// CompleteOnboardingRequest is the body of POST
// /api/internal/onboarding/{tenant}/{owner}/{name}/complete.
// The init Job posts this after the heavy clone
// completes; the receiver flips onboarding_state to
// "ready" and stamps last_synced_at + last_synced_sha.
//
// The init Job is the only caller; the receiver
// accepts the per-Job token minted for the init Job's
// name (boop-init-<tenant>-<owner>-<name>), so a
// leak in the runner-side env dump is scoped to one
// tenant-repo.
type CompleteOnboardingRequest struct {
	HeadSHA string `json:"head_sha"`
}

// InternalOnboardingComplete handles POST
// /api/internal/onboarding/{tenant}/{owner}/{name}/complete.
// The init Job calls this after a successful clone +
// LFS pull.
//
// The jobName for the per-Job token gate is derived
// from the URL segments: "boop-init-<tenant>-<owner>-<name>"
// matches the K8s Job name the onboarding helper created.
// The init Job's BOOP_DASHBOARD_TOKEN is the token
// minted for that Job, so the verify path is identical
// to the runner endpoints.
func (h *Handler) InternalOnboardingComplete(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenant")
	owner := r.PathValue("owner")
	name := r.PathValue("name")
	if tenantID == "" || owner == "" || name == "" {
		http.Error(w, "tenant/owner/name required", http.StatusBadRequest)
		return
	}
	// The token gate anchors on the init Job's K8s
	// name. The init Job mints the token at submitJob
	// time and stamps it on BOOP_DASHBOARD_TOKEN;
	// checkJobToken's URL-segment :id anchor is the
	// K8s Job name, which we re-derive here.
	jobName := initJobNameFor(tenantID, owner, name)
	if !h.checkJobToken(r, jobName) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body CompleteOnboardingRequest
	// Body is optional — older init Jobs may not
	// forward head_sha. The decoder tolerates an
	// empty body (json.Decode returns io.EOF); a
	// malformed body still produces a 400. A failed
	// decode still allows the state transition (with
	// empty head_sha); the runner can re-post with
	// head_sha in a follow-up if it has it.
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil && err.Error() != "EOF" {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
	}
	if err := h.CompleteTenantRepoOnboarding(r.Context(), tenantID, owner, name, body.HeadSHA); err != nil {
		h.logger.Warn("complete onboarding", "tenant", tenantID, "owner", owner, "name", name, "err", err)
		http.Error(w, "complete failed", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
