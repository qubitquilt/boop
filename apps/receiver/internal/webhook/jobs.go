package webhook

// K8s controller layer (RF-002 split).
//
// The methods on `*Handler` that talk to the K8s API
// (createJob, deleteJob, jobStatus), read the boop-config
// ConfigMap (currentJobImage, resolveJobImageForSubmit,
// bumpConfigMapFallbacks, resetConfigMapFallbacks), and
// resolve the per-PR SDK flag (resolveSDKEnabled) used
// to live in handler.go alongside the HTTP / dispatch
// code. After this split, the K8s controller surface is
// here so handler.go is a slimmer HTTP + dedup file.
//
// The methods stay on `*Handler` because they need
// `h.kube`, `h.cfg`, `h.logger`, and `h.store`. They
// could move to a new `jobs/` package, but the methods
// are few and the cost of cross-package wiring
// (constructor exposure, interface boundary) is higher
// than the LOC savings. A future second-cluster rollout
// can revisit the package split; today the file split
// alone cuts handler.go to its HTTP surface.

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const boopConfigMapName = "boop-config"

// jobImageKey is the data key under which JOB_IMAGE is stored in
// the boop-config ConfigMap. Must match apps/k8s/base/config.yaml.
const jobImageKey = "JOB_IMAGE"

// jobStatus returns one of: "missing", "active", "failed", "succeeded".
// Used to decide whether to create, skip (duplicate), or replace
// (failed) a Job for a given head SHA.
func (h *Handler) jobStatus(ctx context.Context, name string) (string, error) {
	job, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if isNotFound(err) {
			return "missing", nil
		}
		return "", err
	}
	if job.Status.Failed > 0 {
		return "failed", nil
	}
	if job.Status.Succeeded > 0 {
		return "succeeded", nil
	}
	return "active", nil
}

func (h *Handler) deleteJob(ctx context.Context, name string) error {
	propagation := metav1.DeletePropagationBackground
	return h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Delete(ctx, name, metav1.DeleteOptions{
		PropagationPolicy: &propagation,
	})
}

// createJob submits the Job and returns the API server's response.
// Callers that attach an ownerReference to the Job — the per-Job tenant
// key Secret (BOOP-293) — must take the response: the ownerReference
// needs the server-assigned UID, which the input object never carries
// (client-go does not write the response back into the input, and the
// API server rejects an ownerReference with an empty uid — it is a
// required field).
func (h *Handler) createJob(ctx context.Context, job *batchv1.Job) (*batchv1.Job, error) {
	created, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Create(ctx, job, metav1.CreateOptions{})
	return created, err
}

// createTenantKeySecret writes the tenant's decrypted BYOK
// OpenRouter key into a per-Job Secret so the Job can mount it
// as a file (BOOP-293).
//
// Called after createJob, not before, because the ownerReference
// needs the Job's UID — which the API server only assigns once
// the Job exists. The pod may therefore reach the kubelet a
// moment before the Secret lands; that is a transient FailedMount
// the kubelet retries, not a failed Job.
//
// Cleanup is the ownerReference: the Job carries
// TTLSecondsAfterFinished, so when the TTL controller removes the
// Job the garbage collector removes this Secret with it. That is
// why the ordering is Job-then-Secret — a Secret created first
// would have no owner and would outlive its review as an orphan
// holding a live tenant credential.
//
// On failure writeTenantKeySecretOrRollback deletes the Job and
// fails the submission: a Job whose Secret never arrives would sit
// in ContainerCreating until activeDeadlineSeconds, burning the
// full window on a review that can never start.
func (h *Handler) createTenantKeySecret(ctx context.Context, job *batchv1.Job, key string) error {
	if key == "" || job == nil {
		return nil
	}
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      tenantKeySecretName(job.Name),
			Namespace: h.cfg.TargetNamespace,
			Labels: map[string]string{
				"app": "boop",
				// boop/job-name is how an operator finds the
				// Secret for a Job whose UID they have not
				// looked up. Label values cap at 63 chars,
				// which is the Job-name ceiling.
				"boop/job-name": sanitizeLabelValue(job.Name),
			},
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion:         "batch/v1",
				Kind:               "Job",
				Name:               job.Name,
				UID:                job.UID,
				Controller:         ptrBool(true),
				BlockOwnerDeletion: ptrBool(true),
			}},
		},
		Type: corev1.SecretTypeOpaque,
		// StringData, not Data: the API server base64-encodes it
		// on write, so no []byte(key) round-trip here.
		StringData: map[string]string{tenantKeySecretKey: key},
	}
	_, err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Create(ctx, secret, metav1.CreateOptions{})
	if err == nil {
		return nil
	}
	if !isAlreadyExists(err) {
		return err
	}
	// A Secret under this name is left over from the previous
	// Job that carried the same (owner, repo, pr, sha) — the
	// failed-Job replacement path reuses the Job name. Its
	// ownerReference points at a deleted Job, so the GC has not
	// reaped it yet.
	//
	// Delete then recreate rather than update-in-place: an
	// update keeps the object's UID, and the GC's pending delete
	// for the old owner is keyed on that UID, so it would reap
	// the Secret the new Job is about to mount. A fresh create
	// gets a new UID the GC's old delete cannot match.
	delCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Delete(delCtx, secret.Name, metav1.DeleteOptions{}); err != nil && !isNotFound(err) {
		return fmt.Errorf("delete stale tenant key secret: %w", err)
	}
	if _, err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Create(ctx, secret, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("recreate tenant key secret: %w", err)
	}
	return nil
}

// writeTenantKeySecretOrRollback writes the tenant's BYOK key into the
// per-Job Secret the Job mounts (BOOP-293) and owns the failure
// contract shared by both submission surfaces (submitJobCore,
// CreateRerunJob): a failed Secret create deletes the Job (the
// rollback) and fails the submission, because a Job whose Secret never
// arrives would sit in ContainerCreating until activeDeadlineSeconds
// burns the full window on a review that can never start. The rollback
// runs on a fresh context — the caller's context may already be past
// its budget, and a cleanup that inherits a dead ctx silently does
// nothing.
//
// createdJob must be the create response (see createJob): the Secret's
// ownerReference takes the server-assigned UID.
func (h *Handler) writeTenantKeySecretOrRollback(ctx context.Context, createdJob *batchv1.Job, byokKey string) error {
	if err := h.createTenantKeySecret(ctx, createdJob, byokKey); err != nil {
		rollbackCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if delErr := h.deleteJob(rollbackCtx, createdJob.Name); delErr != nil && !isNotFound(delErr) {
			h.logger.Warn("rollback job delete after tenant key secret failure",
				"job", createdJob.Name, "err", delErr)
		}
		return fmt.Errorf("create tenant key secret: %w", err)
	}
	return nil
}

// currentJobImage reads JOB_IMAGE from the boop-config ConfigMap
// in the receiver's namespace and returns the freshest value ArgoCD
// has synced. Falls back to the env-var snapshot (h.cfg.JobImage)
// when the read fails so a transient K8s API hiccup doesn't block
// a review. Not cached: the K8s API round-trip is cheap relative to
// the rest of the webhook handler (token mint + GitHub API calls),
// and skipping the cache keeps the recovery time at "next webhook"
// after ArgoCD syncs a new digest.
//
// The receiver's Role grants configmaps:get/list/watch in
// TARGET_NAMESPACE — see apps/k8s/base/role.yaml. The ConfigMap is
// namespace-scoped, so the receiver can only read it from its own
// namespace, which is the right blast-radius.
func (h *Handler) currentJobImage(ctx context.Context) (string, error) {
	cm, err := h.kube.CoreV1().ConfigMaps(h.cfg.TargetNamespace).Get(ctx, boopConfigMapName, metav1.GetOptions{})
	if err != nil {
		return "", fmt.Errorf("get %s/%s: %w", h.cfg.TargetNamespace, boopConfigMapName, err)
	}
	v, ok := cm.Data[jobImageKey]
	if !ok || v == "" {
		return "", fmt.Errorf("%s/%s missing %q key", h.cfg.TargetNamespace, boopConfigMapName, jobImageKey)
	}
	return v, nil
}

// resolveJobImageForSubmit wraps currentJobImage with the
// fallback-to-env-snapshot policy and the consecutive-failure
// counter. Always returns a non-empty image suitable for the Job
// template: a successful ConfigMap read returns the live digest;
// a failed read returns the env-var snapshot and increments the
// counter (escalating to Error-level logging after
// consecutiveFallbackAlertAt). On success, the counter resets to
// 0 — a single successful read is enough to declare "the API is
// fine, the previous failures were transient."
//
// Returned source is "configmap" or "fallback" so tests can
// assert the path taken without inspecting logs.
func (h *Handler) resolveJobImageForSubmit(ctx context.Context) (image, source string) {
	cm, err := h.currentJobImage(ctx)
	if err == nil {
		h.resetConfigMapFallbacks()
		return cm, "configmap"
	}
	count := h.bumpConfigMapFallbacks()
	level := slog.LevelWarn
	if count >= consecutiveFallbackAlertAt {
		level = slog.LevelError
	}
	h.logger.Log(ctx, level, "read boop-config for JOB_IMAGE, using startup value",
		"err", err,
		"consecutive_fallbacks", count,
		"alert_threshold", consecutiveFallbackAlertAt,
	)
	return h.cfg.JobImage, "fallback"
}

// bumpConfigMapFallbacks increments the consecutive-fallback
// counter under a lock and returns the new value. The lock is a
// separate mutex (not the dedup mutex) so the read-then-increment
// pattern stays a single critical section.
func (h *Handler) bumpConfigMapFallbacks() int {
	h.consecutiveConfigMapFallbacksLock.Lock()
	defer h.consecutiveConfigMapFallbacksLock.Unlock()
	h.consecutiveConfigMapFallbacks++
	return h.consecutiveConfigMapFallbacks
}

// resetConfigMapFallbacks zeroes the counter on a successful
// ConfigMap read. Lock-protected for the same reason as bump.
func (h *Handler) resetConfigMapFallbacks() {
	h.consecutiveConfigMapFallbacksLock.Lock()
	defer h.consecutiveConfigMapFallbacksLock.Unlock()
	h.consecutiveConfigMapFallbacks = 0
}

func hasLabel(labels []string, name string) bool {
	for _, l := range labels {
		if strings.EqualFold(l, name) {
			return true
		}
	}
	return false
}

// tenantProviderSecretName is the per-Job Secret carrying the tenant's
// provider-config.json and (optional) provider key. Same lifecycle and
// ownership as the BYOK key Secret.
func tenantProviderSecretName(jobName string) string {
	return jobName + "-provider"
}

// createTenantProviderSecret writes the profile JSON and key into the
// per-Job Secret. The key may be empty for a custom endpoint; the file
// is then omitted and the runner treats it as absent.
func (h *Handler) createTenantProviderSecret(ctx context.Context, job *batchv1.Job, configJSON, key string) error {
	if configJSON == "" || job == nil {
		return nil
	}
	// The key file is always present so the volume's Items resolve;
	// an empty key is a valid custom endpoint and the Job gets an
	// empty BOOP_PROVIDER_KEY_PATH (no read attempted).
	data := map[string]string{providerConfigFile: configJSON, providerKeyFile: key}
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      tenantProviderSecretName(job.Name),
			Namespace: h.cfg.TargetNamespace,
			Labels: map[string]string{
				"app":           "boop",
				"boop/job-name": sanitizeLabelValue(job.Name),
			},
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion:         "batch/v1",
				Kind:               "Job",
				Name:               job.Name,
				UID:                job.UID,
				Controller:         ptrBool(true),
				BlockOwnerDeletion: ptrBool(true),
			}},
		},
		Type:       corev1.SecretTypeOpaque,
		StringData: data,
	}
	_, err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Create(ctx, secret, metav1.CreateOptions{})
	if err == nil {
		return nil
	}
	if !isAlreadyExists(err) {
		return err
	}
	delCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Delete(delCtx, secret.Name, metav1.DeleteOptions{}); err != nil && !isNotFound(err) {
		return fmt.Errorf("delete stale provider secret: %w", err)
	}
	if _, err := h.kube.CoreV1().Secrets(h.cfg.TargetNamespace).Create(ctx, secret, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("recreate provider secret: %w", err)
	}
	return nil
}

// writeTenantProviderSecretOrRollback shares the failure contract with
// the BYOK secret: a failed write deletes the Job and fails the
// submission.
func (h *Handler) writeTenantProviderSecretOrRollback(ctx context.Context, createdJob *batchv1.Job, configJSON, key string) error {
	if err := h.createTenantProviderSecret(ctx, createdJob, configJSON, key); err != nil {
		rollbackCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if delErr := h.deleteJob(rollbackCtx, createdJob.Name); delErr != nil && !isNotFound(delErr) {
			h.logger.Warn("rollback job delete after provider secret failure", "job", createdJob.Name, "err", delErr)
		}
		return fmt.Errorf("create provider secret: %w", err)
	}
	return nil
}
