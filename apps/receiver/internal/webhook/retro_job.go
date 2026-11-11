package webhook

// The retrospective Job (BOOP-100).
//
// buildJob cannot be reused. Its first 22 lines are five mandatory
// validations that all assume a PR exists (validateBaseRef,
// validateInstallationIDString, validatePreviousHeadSHA, validateHeadSHA, a
// positive PR number), then it hardwires store.BuildJobName(owner, repo, pr,
// sha7) and mints a Job token against that PR-shaped name. A retrospective
// has no PR.
//
// The differences from a review Job are all deliberate and all visible in
// one place below — the most important being that this Job gets NO GitHub
// private key and NO work volume. The retro never calls the GitHub API
// (every piece of evidence is already in Postgres and RustFS) and never
// clones. Dropping those mounts is the point: a Job that cannot reach GitHub
// cannot produce a "please fix the reviewed repo" observation by accident.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// retroJobDeadlineSeconds is 600s, against a review Job's 1800s
// (first review) / 2700s (re-review, BOOP-455).
//
// The review Job's deadline is sized for a single 25-minute OpenRouter call.
// A retrospective is three bounded calls over an already-fetched packet: if
// it has not finished in ten minutes it is not going to, and a stuck retro
// Job holds a slot the sampler will keep recreating.
const retroJobDeadlineSeconds = int64(600)

// retroJobLabel is the label that keeps a retro Job out of both other
// surfaces: /api/reviews (which selects app=boop and would report a failed
// retro as a failed customer review) and the reconciler (BOOP-100 narrowed
// its list to app=boop).
const retroJobLabel = "boop-retrospective"

// retroJobName builds a URL-safe, unique Job name. The Job token HMAC
// anchors on this name, so it must be unique per run and safe in a DNS-1123
// label and in a URL path segment.
func retroJobName(runID string) string {
	safe := make([]rune, 0, len(runID))
	for _, r := range runID {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-':
			safe = append(safe, r)
		case r >= 'A' && r <= 'Z':
			safe = append(safe, r+('a'-'A'))
		default:
			safe = append(safe, '-')
		}
	}
	name := strings.Trim(string(safe), "-")
	// DNS-1123 labels are capped at 63 characters and the prefix takes 12,
	// leaving 51. A plain truncation would drop the END of the run id — which
	// is exactly where two same-prefix ids differ, so two retrospectives
	// would collide on one Job name and the second create would be rejected
	// by the API as an AlreadyExists error. Keep a short digest of the FULL
	// id instead of the tail of the prefix.
	const maxRunIDLen = 51
	if len(name) > maxRunIDLen {
		digest := sha256.Sum256([]byte(runID))
		suffix := hex.EncodeToString(digest[:])[:8]
		name = strings.Trim(name[:maxRunIDLen-len(suffix)-1], "-") + "-" + suffix
	}
	if name == "" {
		name = "run"
	}
	return "boop-retro-" + name
}

// buildRetrospectiveJob builds the Job that runs the retrospective analyzer
// over one already-completed review run.
//
// It takes templateVars for the same receiver-level knobs buildJob uses
// (image, dashboard URL, token secret) rather than reaching into h.cfg for
// values that live on a different struct — that mismatch is a bug source,
// and templateVars is the established carrier.
func buildRetrospectiveJob(v templateVars, namespace string, c store.RetroCandidate, seed string) (*batchv1.Job, error) {
	if c.RunID == "" {
		return nil, fmt.Errorf("retro job: empty run id")
	}
	if !store.ValidRetroStratum(c.Stratum) {
		return nil, fmt.Errorf("retro job: invalid stratum %q", c.Stratum)
	}

	ttl := int32(jobTTLSeconds)
	backoff := int32(jobBackoffLimit)
	deadline := retroJobDeadlineSeconds
	jobName := retroJobName(c.RunID)
	image := tenantRunnerImage(v.Image, v.RunnerImage)

	jobToken, err := mintJobToken(v.JobTokenSecret, jobName,
		jobTokenDeadline(time.Now(), time.Duration(deadline)*time.Second))
	if err != nil {
		return nil, fmt.Errorf("retro job: mint job token: %w", err)
	}

	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      jobName,
			Namespace: namespace,
			Labels: map[string]string{
				"app":                 retroJobLabel,
				"boop.qubit/role":     "retrospective",
				"boop.qubit/tenant":   sanitizeLabelValue(c.TenantID),
				"boop.qubit/stratum":  string(c.Stratum),
				"boop.qubit/run-id":   sanitizeLabelValue(c.RunID),
				"boop.qubit/reviewed": fmt.Sprintf("%s-%s", sanitizeLabelValue(c.Owner), sanitizeLabelValue(c.Repo)),
			},
			// boop/owner and boop/repo are DELIBERATELY ABSENT.
			//
			// They are what releaseLeaseForJob keys on, so omitting them
			// short-circuits the lease path before it touches the Lease
			// store — a retro has no repo and must never release (or wait
			// on) a review's serialization Lease.
			Annotations: map[string]string{
				"boop.qubit/run-id":      c.RunID,
				"boop.qubit/window-seed": seed,
				"boop.qubit/stratum":     string(c.Stratum),
			},
		},
		Spec: batchv1.JobSpec{
			TTLSecondsAfterFinished: &ttl,
			// 0 matches every other Job here: a failed retro is recorded
			// as failed and the run stays available for a manual re-run.
			BackoffLimit:          &backoff,
			ActiveDeadlineSeconds: &deadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: map[string]string{"app": retroJobLabel},
				},
				Spec: corev1.PodSpec{
					RestartPolicy:      corev1.RestartPolicyNever,
					ServiceAccountName: boopJobServiceAccount,
					SecurityContext:    podSecurityContext(),
					Containers: []corev1.Container{
						{
							Name:  "retro",
							Image: image,
							Env:   retroJobEnv(v, c, jobName, jobToken, seed),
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
							VolumeMounts: append([]corev1.VolumeMount{
								{
									Name:      runnerConfigVolume,
									ReadOnly:  true,
									MountPath: runnerConfigMountPath,
								},
								{
									Name:      openrouterKeyVolume,
									ReadOnly:  true,
									SubPath:   "OPENROUTER_API_KEY",
									MountPath: openrouterKeyMountPath,
								},
								// Required: the rootfs is read-only, so
								// without this the runner cannot write
								// anything at all.
								{Name: tmpVolume, MountPath: tmpMountPath},
							}, tenantKeyMount(v.TenantOpenRouterKey != "")...),
						},
					},
					Volumes: append([]corev1.Volume{
						{
							Name: runnerConfigVolume,
							VolumeSource: corev1.VolumeSource{
								ConfigMap: &corev1.ConfigMapVolumeSource{
									LocalObjectReference: corev1.LocalObjectReference{Name: boopRunnerConfigConfigMap},
									// The rubric (BOOP-104) is a
									// hand-written prefix entry, not a
									// generated one: the retro is not a
									// dispatchable skill, so gen-skill-index
									// will never recreate it.
									Items: append([]corev1.KeyToPath{
										{Key: "skill-boop", Path: "skills/boop/SKILL.md"},
										{Key: "skill-boop-agent-ste-polisher", Path: "skills/boop/agents/ste-polisher.md"},
										{Key: "skill-boop-agent-retro", Path: "skills/boop/agents/retro.md"},
										{Key: "skill-boop-resource-persona", Path: "skills/boop/resources/persona.md"},
									}, boopReviewSkillItems...),
								},
							},
						},
						{
							Name: openrouterKeyVolume,
							VolumeSource: corev1.VolumeSource{
								Secret: &corev1.SecretVolumeSource{
									SecretName:  boopSecretsName,
									DefaultMode: ptrInt32(secretFileMode),
									Optional:    ptrBool(true),
									Items: []corev1.KeyToPath{
										{Key: "OPENROUTER_API_KEY", Path: "OPENROUTER_API_KEY"},
									},
								},
							},
						},
						{
							Name:         tmpVolume,
							VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
						},
					}, tenantKeyVolumeFor(v.TenantOpenRouterKey != "", jobName)...),
				},
			},
		},
	}
	if v.ProviderConfigJSON != "" {
		container := &job.Spec.Template.Spec.Containers[0]
		container.VolumeMounts = append(container.VolumeMounts, providerMount(true)...)
		job.Spec.Template.Spec.Volumes = append(job.Spec.Template.Spec.Volumes, providerVolumeFor(true, jobName)...)
	}
	return job, nil
}

// retroJobEnv is the retro Job's entire environment. The smallness IS the
// design — there is no BOOP_PR_*, App identity, or repo token, because a
// retrospective does not need them to read already-recorded evidence.
func retroJobEnv(v templateVars, c store.RetroCandidate, jobName, jobToken, seed string) []corev1.EnvVar {
	keyPath := openrouterKeyMountPath
	if v.TenantOpenRouterKey != "" {
		keyPath = tenantKeyMountPath
	}
	return []corev1.EnvVar{
		{Name: "BOOP_RETRO_MODE", Value: "1"},
		{Name: "BOOP_RETRO_RUN_ID", Value: c.RunID},
		{Name: "BOOP_RETRO_WINDOW_SEED", Value: seed},
		{Name: "BOOP_RETRO_STRATUM", Value: string(c.Stratum)},
		// The reviewed PR's coordinates, so every retro log line is
		// greppable alongside the original review's lines (log.ts stamps
		// `pr` and `sha` from these). Supplying the REVIEWED run's
		// coordinates is not a fudge: it is the first thing anyone will
		// want when a retrospective surprises them.
		{Name: "BOOP_RETRO_OWNER", Value: c.Owner},
		{Name: "BOOP_RETRO_REPO", Value: c.Repo},
		{Name: "BOOP_RETRO_PR", Value: strconv.FormatInt(c.PRNumber, 10)},
		{Name: "BOOP_RETRO_SHA", Value: c.HeadSHA},
		{Name: "BOOP_DASHBOARD_URL", Value: v.DashboardURL},
		{Name: "BOOP_DASHBOARD_TOKEN", Value: jobToken},
		{Name: "BOOP_JOB_NAME", Value: jobName},
		{Name: "OPENROUTER_MODEL", Value: v.OpenRouterModel},
		// The same provider choice the review Job gets. Without it a
		// retro always ran as OpenRouter and failed reading a missing
		// key file on an OpenCode-only cluster.
		{Name: "BOOP_LLM_PROVIDER", Value: v.LLMProvider},
		// Optional credential for BOOP_LLM_PROVIDER=opencode. Absent
		// from boop-secrets by default, so the reference is optional.
		{Name: "OPENCODE_API_KEY", ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{
				LocalObjectReference: corev1.LocalObjectReference{Name: boopSecretsName},
				Key:                  "OPENCODE_API_KEY",
				Optional:             ptrBool(true),
			},
		}},
		{Name: "BOOP_OPENROUTER_API_KEY_PATH", Value: keyPath},
		{Name: "BOOP_PROVIDER_CONFIG_PATH", Value: providerConfigPath(v.ProviderConfigJSON)},
		{Name: "BOOP_PROVIDER_KEY_PATH", Value: providerKeyPath(v.ProviderConfigJSON, v.ProviderKey)},
	}
}

// sanitizeLabelValue makes a value safe for a Kubernetes label value:
// alphanumeric plus '-', '_' and '.', and capped at 63 characters.
func sanitizeLabelValue(s string) string {
	if s == "" {
		return ""
	}
	if len(s) > 63 {
		s = s[:63]
	}
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9',
			r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteRune('-')
		}
	}
	return strings.Trim(b.String(), "-_.")
}

// submitRetrospectiveJob creates the Job for a candidate. It is the seam the
// sampler calls, so a build failure and a submit failure are both recorded
// on the retrospective row rather than aborting the batch.
func (h *Handler) submitRetrospectiveJob(ctx context.Context, v templateVars, c store.RetroCandidate, seed string) error {
	if h.kube == nil {
		return fmt.Errorf("retro job: no kube client")
	}
	bundle, err := h.TenantReviewProvider(ctx, c.TenantID)
	if err != nil {
		return fmt.Errorf("tenant provider for retro: %w", err)
	}
	key := ""
	if bundle.ConfigJSON == "" {
		key, err = h.TenantOpenRouterKey(ctx, c.TenantID)
		if err != nil {
			return fmt.Errorf("tenant BYOK key for retro: %w", err)
		}
	}
	v.TenantOpenRouterKey = key
	v.ProviderConfigJSON = bundle.ConfigJSON
	v.ProviderKey = bundle.Key
	job, err := buildRetrospectiveJob(v, h.cfg.TargetNamespace, c, seed)
	if err != nil {
		return err
	}
	created, err := h.createJob(ctx, job)
	if err != nil {
		return err
	}
	if bundle.ConfigJSON != "" {
		if err := h.writeTenantProviderSecretOrRollback(ctx, created, bundle.ConfigJSON, bundle.Key); err != nil {
			return err
		}
	}
	if key != "" {
		return h.writeTenantKeySecretOrRollback(ctx, created, key)
	}
	return nil
}
