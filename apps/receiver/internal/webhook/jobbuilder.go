package webhook

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// baseRefRegex permits the characters a legitimate git refname may
// contain: ASCII alnum, dot, underscore, slash, and hyphen. Anything
// outside this set is rejected before it can reach the Job spec. The
// regex is a defense-in-depth check; the Job is now built with
// typed K8s objects (see buildJob) so a hostile ref can no longer
// break out of the YAML structure, but rejecting bad input at the
// boundary also keeps the Job name and labels clean.
var baseRefRegex = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// hexSHARegex validates lowercase hex commit SHAs of 7 to 64 characters
// (covering abbreviated SHAs plus full 40-char SHA-1 and 64-char SHA-256
// object IDs). Short SHAs are accepted by design; mirrors runner safeShaRegex.
var hexSHARegex = regexp.MustCompile(`^[0-9a-f]{7,64}$`)

const (
	// Volume and mount names. Kept short and stable so a kubectl
	// describe on a failed Job reads naturally.
	runnerConfigVolume  = "runner-config"
	openrouterKeyVolume = "openrouter-api-key"
	workVolume          = "work"
	tmpVolume           = "tmp"
	// The per-Job Secret carrying this run's narrowed GitHub
	// installation token (BOOP-564). Created after the Job with an
	// ownerReference; the pod mounts it as a 0400 file at
	// githubTokenMountPath and reads it at handshake. The App
	// private key never enters the Job.
	githubTokenVolume = "github-token"
	// BOOP-293: the per-Job Secret carrying the tenant's own
	// BYOK OpenRouter key. The volume is only added when the
	// tenant stored a key; see tenantKeyVolume.
	tenantKeyVolume = "tenant-openrouter-key"
	// Per-Job Secret carrying the tenant's provider config + key.
	// Added only when the tenant has a saved review profile.
	providerVolume = "tenant-provider"
	// BOOP-15: tenant PVC volume. Mounted at the same
	// /work path as the legacy EmptyDir work volume,
	// but with a subPath that scopes the mount to a
	// single (tenant, owner, name) subdirectory. One
	// shared RWX PVC per tenant holds every repo's
	// working tree + LFS cache; the subPath keeps the
	// mount namespace clean. The PVC is only attached
	// when templateVars.PVCName is non-empty (the BOOP-14
	// onboarding path). Legacy single-tenant clusters
	// (no BOOP-14) keep the EmptyDir work volume.
	tenantRepoVolume = "tenant-repo"
	// Data key inside the per-Job Secret. Matches the key
	// name pattern the other per-Job Secrets use so the mount's
	// SubPath and the runner's readSecretFile label stay in step.
	githubTokenSecretKey   = "GITHUB_TOKEN"
	githubTokenMountPath   = "/secrets/github-token"
	openrouterKeyMountPath = "/secrets/openrouter-api-key"
	// BOOP-293: where the tenant's own BYOK key mounts. A
	// distinct path from openrouterKeyMountPath so both
	// files can exist at once — the Job still carries the
	// platform key, and BOOP_OPENROUTER_API_KEY_PATH is what
	// selects which one the runner reads.
	tenantKeyMountPath = "/secrets/tenant-openrouter-api-key"
	// Provider config + key mount. A directory so both files ride
	// one Secret; env points at each file.
	providerMountPath  = "/secrets/provider"
	providerConfigFile = "provider-config.json"
	providerKeyFile    = "provider-key"
	// Data key inside the per-Job Secret. Matches the key
	// name in boop-secrets so the runner's readSecretFile
	// label and the mount's subPath read the same either way.
	tenantKeySecretKey    = "OPENROUTER_API_KEY"
	runnerConfigMountPath = "/home/runner/.config/runner"
	workMountPath         = "/work"
	tmpMountPath          = "/tmp"
	// BOOP-551: the private work volume. Each review gets its own
	// emptyDir here, so two reviews of one repository never share a
	// working tree. It is a sibling of the tenant PVC's mount, not a
	// path inside it: Kubernetes does not support a volume mounted
	// under another volume. See repo_mode.go for the mode.
	isolatedRepoMountPath     = "/job"
	isolatedWorkVolumeName    = "job-work"
	boopRunnerConfigConfigMap = "boop-runner-config"
	boopSecretsName           = "boop-secrets"
	boopJobServiceAccount     = "boop-job"

	// Mode for mounted secret files. 0400 = read-only for owner, no
	// access for group/other. The pod runs as uid 1000 (see
	// buildJob), so the secret file is readable by the runner and
	// unreadable by any other uid that might land in the pod via
	// a co-located process or a future sidecar.
	secretFileMode int32 = 0o400

	// Job timing knobs. The runner has a 25-min hard kill on
	// the OpenRouter SDK call (see RUNNER_CALL_TIMEOUT_MS in
	// apps/runner/src/lib/config.ts), leaving 5 min of
	// headroom against the 30-min active deadline.
	jobTTLSeconds = 3600
	// jobBackoffLimit is 0 (QUB-102). Combined with RestartPolicy
	// Never, a single pod failure ends the Job in `Failed` state
	// immediately. Any pod restart would mint a fresh installation
	// token + PATCH the status comment + POST the summary + POST the
	// inline comments — all with the same BOOP_JOB_NAME, so the
	// receiver's claimJobSlot dedup (handler.go:497) cannot tell two
	// pods of the same Job apart, and every GitHub side-effect would
	// land twice. The runner's startup guard (runStages in
	// workflow.mjs) is a belt-and-suspenders defense for the case
	// where a second pod does start (operator re-trigger, K8s bug,
	// etc.) and detects prior progress via the QUB-92 status-comment
	// state.
	jobBackoffLimit       = 0
	jobActiveDeadlineSecs = 1800

	// BOOP-455: the re-review ceiling. A re-review re-adjudicates the
	// prior review's findings (prior-adjudications + the meta-review
	// challenge/refine loop), which on qubitquilt/boop#776 stretched
	// dispatch to ~20 min and pushed the run past the 30-min default —
	// the Job died with a completed pipeline that never posted its
	// summary. Re-reviews get 45 min; the runner also receives the
	// deadline as BOOP_JOB_DEADLINE_SECS and skips optional polish
	// stages when the remaining budget runs low (runner-side budget
	// discipline lives in apps/runner/src/lib/workflow.ts).
	jobReReviewActiveDeadlineSecs = 2700

	// installationTokenTTLSecs is GitHub's installation-token
	// lifetime. The effective active deadline — tenant override
	// included — is capped below it so the credential outlives the
	// work it was minted for: a run killed by the deadline has
	// already finished, and a deadline beyond the token's life
	// would be killed by an expired credential instead. The rule is
	// one sentence in docs/receiver.md.
	installationTokenTTLSecs    = 3600
	installationDeadlineCapSecs = 3300

	// Resource requests and limits. Mirrored from the old
	// job-template.yaml so capacity planning does not regress.
	jobCPURequest = "1"
	jobMemRequest = "2Gi"
	jobCPULimit   = "4"
	jobMemLimit   = "6Gi"
	jobRunAsUser  = int64(1000)
	jobRunAsGroup = int64(1000)
	jobFSGroup    = int64(1000)

	// #1362: UTF-8 byte caps for PR_TITLE and PR_BODY on the review
	// Job spec. Aligned with the runner's MAX_PR_TITLE_BYTES and
	// MAX_PR_BODY_BYTES so a large description cannot bloat the Job
	// object or prompt budgets.
	maxPRTitleBytes = 512
	maxPRBodyBytes  = 8192
)

// capUTF8Bytes strips NUL bytes (illegal in container env vars) and
// truncates s to at most maxBytes UTF-8 bytes without splitting a
// multi-byte rune.
func capUTF8Bytes(s string, maxBytes int) string {
	if strings.ContainsRune(s, '\x00') {
		s = strings.ReplaceAll(s, "\x00", "")
	}
	if len(s) <= maxBytes {
		return s
	}
	s = s[:maxBytes]
	for !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}

// validateBaseRef enforces a safe base ref. PR authors can name
// their branch almost anything; only the subset of git refname
// characters that Boop legitimately needs is allowed through. The
// check is the gate between an attacker-controlled string and the
// Job spec; rejection is a 411 to the webhook.
func validateBaseRef(s string) error {
	if s == "" {
		return fmt.Errorf("base ref is empty")
	}
	if len(s) > 255 {
		return fmt.Errorf("base ref too long: %d bytes", len(s))
	}
	if !baseRefRegex.MatchString(s) {
		return fmt.Errorf("base ref contains unsafe characters: %q", s)
	}
	// A leading `-` is a flag-injection vector: the YAML
	// pipeline is gone, but the value still lands in the Job
	// name (and in any future code that passes it to a CLI).
	// Forbid it explicitly.
	if s[0] == '-' {
		return fmt.Errorf("base ref must not start with -: %q", s)
	}
	if s[0] == '/' || s[len(s)-1] == '/' {
		return fmt.Errorf("base ref must not start or end with /: %q", s)
	}
	if strings.Contains(s, "..") {
		return fmt.Errorf("base ref must not contain ..: %q", s)
	}
	if strings.HasSuffix(s, ".lock") {
		return fmt.Errorf("base ref must not end with .lock: %q", s)
	}
	if strings.HasSuffix(s, ".") {
		return fmt.Errorf("base ref must not end with .: %q", s)
	}
	return nil
}

// validateInstallationIDString re-checks the formatted InstallationID
// before it lands in the Job spec. parseInstallationID already
// rejects non-integers, zero, and negative values when the header is
// parsed; this catches the case where the caller hands a pre-formatted
// string (e.g. "0" or "-1") and stops it from reaching K8s.
func validateInstallationIDString(s string) error {
	if s == "" {
		return fmt.Errorf("installation id is empty")
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return fmt.Errorf("installation id is not a valid integer: %q", s)
	}
	if n <= 0 {
		return fmt.Errorf("installation id must be positive: %d", n)
	}
	return nil
}

// validatePreviousHeadSHA accepts a hex SHA (7-64 chars, covering
// SHA-1 and SHA-256) or the empty string (no prior review marker).
// Other shapes are rejected so the annotation is always either absent,
// empty, or a real SHA.
func validatePreviousHeadSHA(s string) error {
	if s == "" {
		return nil
	}
	if !hexSHARegex.MatchString(s) {
		return fmt.Errorf("previous head SHA is not a valid hex SHA: %q", s)
	}
	return nil
}

// validateHeadSHA accepts a hex SHA (7-64 chars, covering SHA-1 and
// SHA-256). Unlike the previous-head SHA, the head SHA is mandatory;
// an empty string is rejected so a future caller that mishandles a
// string field does not get a silent green light.
func validateHeadSHA(s string) error {
	if s == "" {
		return fmt.Errorf("head SHA is empty")
	}
	if !hexSHARegex.MatchString(s) {
		return fmt.Errorf("head SHA is not a valid hex SHA: %q", s)
	}
	return nil
}

// buildJob assembles a review Job as a typed batchv1.Job. This
// replaces the old strings.ReplaceAll + yaml.Unmarshal pattern,
// which let a PR author break out of a YAML scalar and inject
// arbitrary env vars into the runner pod (see C1 in the security
// review). With the Job built in Go the K8s API serialises every
// value with proper escaping; user input never re-enters the YAML
// pipeline.
//
// namespace is stamped on the Job's ObjectMeta and must be the
// namespace the caller creates the Job in — the API server rejects
// a create whose object namespace differs from the request's, so
// the stamp and the create call have to agree (BOOP-395 review,
// B1). Callers pass Config.TargetNamespace, the same value
// createJob targets.
// validateReviewJobInputs validates the five PR/job coordinates shared
// by buildJob and enqueueIntent (BOOP-526). One source of truth ensures
// synchronous enqueue-time validation cannot drift from Job spec
// validation.
func validateReviewJobInputs(baseRef, installationID, previousHeadSHA, headSHA, prNumber string) (int, error) {
	if err := validateBaseRef(baseRef); err != nil {
		return 0, err
	}
	if err := validateInstallationIDString(installationID); err != nil {
		return 0, err
	}
	if err := validatePreviousHeadSHA(previousHeadSHA); err != nil {
		return 0, err
	}
	// Defense-in-depth: the K8s API serialises headSHA safely today,
	// but the SHA also lands in the Job name and the runner's
	// assertSafeSha. Validating here closes the gap so a future
	// caller that reads the SHA from a less-typed source cannot
	// bypass the check. Unlike the previous-head SHA, the head
	// SHA is mandatory, so an empty string is rejected here.
	if err := validateHeadSHA(headSHA); err != nil {
		return 0, err
	}
	number, err := strconv.Atoi(prNumber)
	if err != nil || number <= 0 {
		return 0, fmt.Errorf("pr number is not a positive integer: %q", prNumber)
	}
	return number, nil
}

func buildJob(v templateVars, namespace string) (*batchv1.Job, error) {
	number, err := validateReviewJobInputs(v.BaseRef, v.InstallationID, v.PreviousHeadSHA, v.SHA, v.Number)
	if err != nil {
		return nil, err
	}

	ttl := int32(jobTTLSeconds)
	backoff := int32(jobBackoffLimit)

	// BOOP-455: the deadline follows the review kind. The re-review
	// of a PR with prior findings re-adjudicates them and runs
	// longer than a first review, so a single constant starved it.
	// ReviewNumber 0 (a legacy path without a number) reads as
	// "first review" — the tight end. The runner receives the same
	// value as BOOP_JOB_DEADLINE_SECS.
	//
	// BOOP-538: the profile's deadline overrides that resolution.
	// effectiveJobDeadlineSecs owns the whole decision, so the
	// Job's activeDeadlineSeconds and the runner's budget signal
	// are the same number.
	deadline := effectiveJobDeadlineSecs(v)

	// BOOP-30: the tenant's pod-spec overrides. The image and
	// resource docs are parsed here (not inlined as env vars) —
	// the pod spec is where their effect lives. Unusable docs
	// fall back to the receiver defaults, never fail the submit.
	jobImage := tenantRunnerImage(v.Image, v.RunnerImage)
	tenantRequests, tenantLimits, _ := tenantRunnerResources(v.RunnerResources)
	// BOOP-538: the profile's resource class is the platform's
	// envelope. It sits between the receiver's defaults and the
	// tenant's own values, and the tenant's values are applied over
	// it per field: a tenant that set one field keeps the profile's
	// defaults for the others.
	profileRequests, profileLimits := profileResources(v.Profile.ResourceClass)
	requests := mergeResourceList(corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse(jobCPURequest),
		corev1.ResourceMemory: resource.MustParse(jobMemRequest),
	}, profileRequests)
	requests = mergeResourceList(requests, tenantRequests)
	limits := mergeResourceList(corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse(jobCPULimit),
		corev1.ResourceMemory: resource.MustParse(jobMemLimit),
	}, profileLimits)
	limits = mergeResourceList(limits, tenantLimits)
	// Keep the Job token's lifetime in sync with the (possibly
	// overridden) deadline — see mintJobToken below.
	//
	// v.JobName, when set, is the BOOP-126 re-review's name (the
	// attempt it takes): the Job, its per-Job token, and
	// BOOP_JOB_NAME must all carry the same id, or the runner's
	// token check and the reconciler's lease release disagree.
	// Empty builds the canonical name, as every pre-377 caller
	// does.
	//
	// BOOP-522: the canonical name is the run identity, and the
	// identity hashes the tenant and the facet. Both ride the
	// template vars, so the name a Job carries and the name its run
	// row carries are the same name.
	jobName := v.JobName
	facet := store.FacetOrDefault(v.Facet)
	if jobName == "" {
		jobName = store.BuildJobName(store.JobIdentity{
			TenantID:   v.TenantID,
			Facet:      facet,
			Owner:      v.Owner,
			Repo:       v.Repo,
			AnchorType: string(store.AnchorTypePR),
			AnchorRef:  strconv.Itoa(number),
			SHA:        v.SHA,
		})
	}

	// BOOP-13: mint a per-Job token. The deadline matches
	// the Job's ActiveDeadlineSeconds + the grace window
	// from dashboard.go:jobTokenGrace so the runner has the
	// full K8s deadline plus a 5-minute drain window to
	// post final telemetry. The token is scoped to this
	// JobName; a leaked token from one Job cannot
	// impersonate another.
	jobToken, err := mintJobToken(v.JobTokenSecret, jobName, jobTokenDeadline(time.Now(), time.Duration(deadline)*time.Second))
	if err != nil {
		return nil, fmt.Errorf("mint job token: %w", err)
	}

	// Pod-level and container-level security contexts are shared with the
	// retrospective Job (BOOP-100). Extracting them means the two builders
	// cannot drift apart on hardening — the failure mode being a retro Job
	// that quietly runs with a weaker posture than a review Job.
	// TestSharedSecurityContextsUnchanged pins the values.
	podSec := podSecurityContext()
	contSec := containerSecurityContext()

	annotations := map[string]string{
		"boop/owner":             v.Owner,
		"boop/repo":              v.Repo,
		"boop/number":            v.Number,
		"boop/sha":               v.SHA,
		"boop/base-ref":          v.BaseRef,
		"boop/previous-head-sha": v.PreviousHeadSHA,
		// BOOP-522: the tenant and the facet. The run id hashes
		// them, so a reader that cannot see them cannot tell two
		// runs apart either: the annotations say which tenant the
		// Job belongs to and which runner type it is.
		"boop/tenant": v.TenantID,
		"boop/facet":  facet,
	}

	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      jobName,
			Namespace: namespace,
			// BOOP-522: the facet and the tenant are labels as well
			// as annotations, so a label selector can ask for one
			// tenant's reviews or for one runner type's Jobs without
			// reading every Job's annotations.
			Labels: map[string]string{
				"app":         "boop",
				"pr-number":   v.Number,
				"sha":         v.SHA,
				"boop/facet":  facet,
				"boop/tenant": v.TenantID,
			},
			Annotations: annotations,
		},
		Spec: batchv1.JobSpec{
			TTLSecondsAfterFinished: &ttl,
			BackoffLimit:            &backoff,
			ActiveDeadlineSeconds:   &deadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					// BOOP-522: the pod template carries the identity's
					// tenant and facet too, so a pod-level selector
					// finds the same run the Job does.
					Labels: map[string]string{
						"app":         "boop",
						"pr-number":   v.Number,
						"boop/facet":  facet,
						"boop/tenant": v.TenantID,
					},
				},
				Spec: corev1.PodSpec{
					// BOOP-20: per-tenant PriorityClass.
					// The receiver passes the tenant's
					// `priority_class` column value
					// here. An empty value means "leave
					// the field off" so the Pod uses
					// the cluster default — the same
					// fallback the legacy single-tenant
					// path applied. The three BOOP-20
					// classes are `boop-low` (value
					// -10), `boop-medium` (0),
					// `boop-high` (100); the
					// `priorityClassName: <name>`
					// reference resolves at the API
					// server and a non-existent class
					// rejects the Pod with
					// `InvalidPriorityClass`, so we
					// only stamp a class name the
					// operator can recognise.
					PriorityClassName:  priorityClassNameOrEmpty(v.PriorityClass),
					RestartPolicy:      corev1.RestartPolicyNever,
					ServiceAccountName: boopJobServiceAccount,
					SecurityContext:    podSec,
					// BOOP-566 / BOOP-567: the isolation. The
					// RuntimeClass puts the pod under a
					// userspace kernel, and the node selection
					// lands it on a node that accepts the shim.
					// Both are empty unless the isolation flag
					// is on, so a default install runs under
					// the cluster's runtime on any node.
					RuntimeClassName: runtimeClassNameOrEmpty(v.RuntimeClass),
					NodeSelector:     v.NodeSelector,
					Containers: []corev1.Container{
						{
							Name:  "review",
							Image: jobImage,
							// imagePullPolicy: IfNotPresent pairs with
							// digest-pinned images (see sync-image-digests
							// workflow). Skips the registry round-trip on
							// the happy path; still re-pulls on a tag
							// change because the kubelet compares the
							// resolved manifest digest, not the tag.
							ImagePullPolicy: corev1.PullIfNotPresent,
							// BOOP-15: tenant PVC env vars are appended
							// inside reviewJobEnvVars so the env
							// block stays auditable in one place;
							// see reviewJobEnvVars below.
							Env:             reviewJobEnvVars(v, jobToken),
							SecurityContext: contSec,
							Resources: corev1.ResourceRequirements{
								// BOOP-30: the tenant's
								// runner_resources doc wins per
								// field; unset fields keep the
								// receiver defaults (mirrored from
								// the old job-template.yaml).
								// BOOP-538: the profile's resource
								// class sits under the tenant's
								// values and over the receiver's
								// defaults.
								Requests: requests,
								Limits:   limits,
							},
							VolumeMounts: append([]corev1.VolumeMount{
								{
									Name:      runnerConfigVolume,
									ReadOnly:  true,
									MountPath: runnerConfigMountPath,
								},
								{
									Name:     githubTokenVolume,
									ReadOnly: true,
									// SubPath pins the mount to a single
									// token from the per-Job Secret.
									SubPath:   githubTokenSecretKey,
									MountPath: githubTokenMountPath,
								},
								{
									Name:      openrouterKeyVolume,
									ReadOnly:  true,
									SubPath:   "OPENROUTER_API_KEY",
									MountPath: openrouterKeyMountPath,
								},
								// BOOP-15: tenant PVC mounts at /work
								// when PVCName is set; otherwise the
								// legacy EmptyDir work volume applies.
								// The PVC subPath scopes the mount to a
								// single (tenant, owner, name) so one
								// shared RWX PVC per tenant can hold
								// every repo's working tree.
								pvcWorkMount(v.PVCName, v.PVCSubPath),
								{Name: tmpVolume, MountPath: tmpMountPath},
								// BOOP-293: the tenant's own BYOK key.
								// Empty slice (no mount) unless
								// tenant_secrets has an openrouter row.
							}, tenantKeyMount(v.TenantOpenRouterKey != "")...),
						},
					},
					Volumes: append([]corev1.Volume{
						{
							Name: runnerConfigVolume,
							VolumeSource: corev1.VolumeSource{
								ConfigMap: &corev1.ConfigMapVolumeSource{
									LocalObjectReference: corev1.LocalObjectReference{Name: boopRunnerConfigConfigMap},
									Items: append([]corev1.KeyToPath{
										// HAND-WRITTEN PREFIX. Entries here are
										// NOT generated: gen-skill-index.ts
										// appends boopReviewSkillItems AFTER
										// this slice and rewrites only its own
										// block, so it will never recreate —
										// nor clobber — these. If you add one
										// here, nothing regenerates it, which is
										// exactly why they are commented as such.
										//
										// The runner reads its model name from OPENROUTER_MODEL
										// (a Job env var) and calls the OpenRouter SDK
										// in-process.
										{Key: "skill-boop", Path: "skills/boop/SKILL.md"},
										{Key: "skill-boop-agent-ste-polisher", Path: "skills/boop/agents/ste-polisher.md"},
										// BOOP-160: the auto-fix wave's fixer agent.
										// Hand-written like the two below: the
										// generator scans skills/boop/review/ only
										// and will never recreate this entry.
										{Key: "skill-boop-agent-auto-fixer", Path: "skills/boop/agents/auto-fixer.md"},
										// BOOP-104: the retrospective rubric, read
										// by BOOP-101's retro mode. Not a dispatchable
										// skill, so it is absent from
										// GET /api/skills by construction.
										{Key: "skill-boop-agent-retro", Path: "skills/boop/agents/retro.md"},
										{Key: "skill-boop-resource-persona", Path: "skills/boop/resources/persona.md"},
										// BOOP-305: the per-language rule layer. Hand-written
										// like the entries above: the generator scans
										// skills/boop/review/ only, so it will never
										// recreate these and would clobber them if
										// they sat in the generated slice. The rules
										// directory is the catalog — the runner lists
										// it at runtime — so a new language is a new
										// ConfigMap key, a new entry here, and a new
										// file under skills/boop/rules/.
										{Key: "skill-boop-rule-typescript", Path: "skills/boop/rules/typescript.md"},
										{Key: "skill-boop-rule-javascript", Path: "skills/boop/rules/javascript.md"},
										{Key: "skill-boop-rule-go", Path: "skills/boop/rules/go.md"},
										{Key: "skill-boop-rule-python", Path: "skills/boop/rules/python.md"},
										{Key: "skill-boop-rule-rust", Path: "skills/boop/rules/rust.md"},
										// Review-skill catalog: generated
										// by apps/runner/scripts/gen-skill-
										// index.ts (one ConfigMap key per
										// skill file under skills/boop/
										// review/). See skillvolumes_gen.go.
									}, boopReviewSkillItems...),
								},
							},
						},
						{
							Name: githubTokenVolume,
							VolumeSource: corev1.VolumeSource{
								Secret: &corev1.SecretVolumeSource{
									SecretName:  githubTokenSecretName(jobName),
									DefaultMode: ptrInt32(secretFileMode),
									// Not optional: a pod that starts
									// without its repository credential
									// has no way to do the work, and a
									// silent unauthenticated clone is
									// worse than a ContainerCreating pod.
									Items: []corev1.KeyToPath{
										{Key: githubTokenSecretKey, Path: githubTokenSecretKey},
									},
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
						// BOOP-15: the work volume is either a
						// per-tenant PVC (the cached path) or
						// the legacy EmptyDir (single-tenant
						// clusters without BOOP-14). pvcWorkVolume
						// returns whichever applies.
						pvcWorkVolume(v.PVCName, v.PVCSubPath),
						{
							Name: tmpVolume,
							VolumeSource: corev1.VolumeSource{
								EmptyDir: &corev1.EmptyDirVolumeSource{},
							},
						},
						// BOOP-293: the per-Job Secret holding the
						// tenant's BYOK key, created by the submit
						// path right after this Job. Empty (no
						// volume) when the tenant stored no key.
					}, tenantKeyVolumeFor(v.TenantOpenRouterKey != "", jobName)...),
				},
			},
		},
	}
	// BOOP-551: the private work volume. It is a separate append so
	// the shared mode's volume list stays byte-for-byte what it was.
	job.Spec.Template.Spec.Volumes = append(
		job.Spec.Template.Spec.Volumes,
		isolatedWorkVolumeIf(v.Isolated, v.StorageQuotaGB)...,
	)
	job.Spec.Template.Spec.Containers[0].VolumeMounts = append(
		job.Spec.Template.Spec.Containers[0].VolumeMounts,
		isolatedWorkMountIf(v.Isolated)...,
	)
	// A saved provider profile adds one Secret-backed directory. Done
	// after the literal so the legacy mount list stays untouched.
	if v.ProviderConfigJSON != "" {
		container := &job.Spec.Template.Spec.Containers[0]
		container.VolumeMounts = append(container.VolumeMounts, providerMount(true)...)
		job.Spec.Template.Spec.Volumes = append(job.Spec.Template.Spec.Volumes, providerVolumeFor(true, jobName)...)
	}
	return job, nil
}

func providerConfigPath(configJSON string) string {
	if configJSON == "" {
		return ""
	}
	return providerMountPath + "/" + providerConfigFile
}

func providerKeyPath(configJSON, key string) string {
	if configJSON == "" || key == "" {
		return ""
	}
	return providerMountPath + "/" + providerKeyFile
}

func ptrInt32(v int32) *int32 { return &v }
func ptrInt64(v int64) *int64 { return &v }
func ptrBool(v bool) *bool    { return &v }

// githubTokenSecretName is the per-Job Secret that carries this
// run's narrowed GitHub installation token (BOOP-564).
//
// Same lifecycle as the BYOK Secret: the name is derived from the
// Job name, the Secret carries an ownerReference to the Job, and
// the Job's TTLSecondsAfterFinished reaps it when the run's time is
// up. The token itself is minted by the receiver right before the
// Job is created — it is never stored anywhere else and never rides
// the Job spec.
func githubTokenSecretName(jobName string) string {
	return jobName + "-github-token"
}

// tenantKeySecretName is the per-Job Secret that carries the
// tenant's own BYOK OpenRouter key (BOOP-293).
//
// The name is derived from the Job name so the receiver can
// find it again without another store read, and so the Secret
// disappears with the Job: createTenantKeySecret sets an
// ownerReference on the Job, and the Job carries
// TTLSecondsAfterFinished (3600s), so the GC removes both
// together. Without the ownerReference a BYOK key would sit
// in the namespace as an orphan long after its review.
//
// Before BOOP-293 the key rode the Job as a plaintext
// BOOP_OPENROUTER_API_KEY env Value. env values are stored
// unencrypted in etcd and are readable by anyone who can
// `kubectl get job -o yaml`, which is a materially weaker
// posture than the mounted platform key.
func tenantKeySecretName(jobName string) string {
	return jobName + "-byok"
}

// tenantKeyMount returns the VolumeMount for the tenant's BYOK
// key, or nil when the tenant stored no key. A slice (not a
// single value) so the caller can spread it into the literal
// list without a zero-value filter, the same shape
// tenantPVCJobEnvVars uses for the env block.
func tenantKeyMount(hasTenantKey bool) []corev1.VolumeMount {
	if !hasTenantKey {
		return nil
	}
	return []corev1.VolumeMount{{
		Name:     tenantKeyVolume,
		ReadOnly: true,
		SubPath:  tenantKeySecretKey,
		// A distinct path from openrouterKeyMountPath so both
		// files coexist; reviewJobEnvVars repoints
		// BOOP_OPENROUTER_API_KEY_PATH at whichever applies.
		MountPath: tenantKeyMountPath,
	}}
}

// tenantKeyVolumeFor is the matching volume declaration. It
// sources the per-Job Secret the submit path created, with the
// same 0400 defaultMode the platform-key mount uses.
//
// Optional is deliberately left false (the API default). A pod
// whose BYOK Secret has not landed stays in ContainerCreating
// rather than starting with a missing file and quietly running on
// the platform key — the review-B1 rule is that a tenant who
// chose BYOK never gets a silent downgrade.
func tenantKeyVolumeFor(hasTenantKey bool, jobName string) []corev1.Volume {
	if !hasTenantKey {
		return nil
	}
	return []corev1.Volume{{
		Name: tenantKeyVolume,
		VolumeSource: corev1.VolumeSource{
			Secret: &corev1.SecretVolumeSource{
				SecretName:  tenantKeySecretName(jobName),
				DefaultMode: ptrInt32(secretFileMode),
				Items: []corev1.KeyToPath{
					{Key: tenantKeySecretKey, Path: tenantKeySecretKey},
				},
			},
		},
	}}
}

// providerMount returns the mount for the tenant's provider config +
// key, or nil when the Job has no profile. 0400 files, same posture as
// the BYOK key mount.
func providerMount(hasProvider bool) []corev1.VolumeMount {
	if !hasProvider {
		return nil
	}
	return []corev1.VolumeMount{{
		Name:      providerVolume,
		ReadOnly:  true,
		MountPath: providerMountPath,
	}}
}

// providerVolumeFor is the matching volume declaration.
func providerVolumeFor(hasProvider bool, jobName string) []corev1.Volume {
	if !hasProvider {
		return nil
	}
	return []corev1.Volume{{
		Name: providerVolume,
		VolumeSource: corev1.VolumeSource{
			Secret: &corev1.SecretVolumeSource{
				SecretName:  tenantProviderSecretName(jobName),
				DefaultMode: ptrInt32(secretFileMode),
				Items: []corev1.KeyToPath{
					{Key: providerConfigFile, Path: providerConfigFile},
					{Key: providerKeyFile, Path: providerKeyFile},
				},
			},
		},
	}}
}

// profileResources resolves a profile's resource class into the
// envelope the Job asks for (BOOP-538).
//
// The classes are the platform's own. "standard" is what the receiver
// asks for today; an unknown class falls back to it rather than
// failing the submit, because a profile that names a class the
// receiver does not know must not take the reviews down.
func profileResources(class string) (corev1.ResourceList, corev1.ResourceList) {
	switch class {
	case store.ResourceClassLight:
		return corev1.ResourceList{
			corev1.ResourceCPU:    resourceMustParse("500m"),
			corev1.ResourceMemory: resourceMustParse("1Gi"),
		}, corev1.ResourceList{
			corev1.ResourceCPU:    resourceMustParse("1"),
			corev1.ResourceMemory: resourceMustParse("2Gi"),
		}
	case "large":
		return corev1.ResourceList{
			corev1.ResourceCPU:    resourceMustParse("1"),
			corev1.ResourceMemory: resourceMustParse("2Gi"),
		}, corev1.ResourceList{
			corev1.ResourceCPU:    resourceMustParse("2"),
			corev1.ResourceMemory: resourceMustParse("4Gi"),
		}
	default:
		return corev1.ResourceList{}, corev1.ResourceList{}
	}
}

// resourceMustParse parses a quantity the profile table carries as a
// string. The values are the platform's own, so a parse failure is a
// programming error rather than input.
func resourceMustParse(value string) resource.Quantity {
	return resource.MustParse(value)
}

// priorityClassNameOrEmpty returns the typed Job
// PriorityClassName field for a BOOP-20 class.
// Returns "" (the zero value) when the value is empty
// so the field is OMITTED from the rendered Job, which
// preserves the cluster-default priority for legacy
// single-tenant clusters and for any future tenant
// whose `priority_class` is unset.
//
// The Go typed Job struct uses a `string` (not *string)
// for PriorityClassName; an empty string omits the
// field at JSON serialise time. Returning the raw value
// here keeps the buildJob function flat.
//
// Future BOOP-26 Enterprise tier adds
// `boop-enterprise` (value 1000) — same shape, just a
// bigger number on the same `priority_class` column.
func priorityClassNameOrEmpty(s string) string {
	if s == "" {
		return ""
	}
	return s
}

// runtimeClassNameOrEmpty returns the typed PodSpec RuntimeClassName
// field for the isolation runtime (BOOP-566). The field is a pointer
// in the typed Pod spec, so an empty value has to be nil rather than
// "": an empty string names a runtime class that does not exist, and
// the API server rejects the Pod with `UnsupportedRuntimeClass`.
//
// Nil means the pod runs under the cluster's default runtime, which
// is today's behaviour while the isolation flag is off.
func runtimeClassNameOrEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// tenantRepoSubPath returns the on-PVC subPath for a
// (tenant, owner, name) triple. BOOP-14's onboarding
// controller provisioned the directory tree
// `<tenant>/<owner>-<name>` inside the tenant's RWX
// PVC; the runner mounts the PVC at /work with that
// subPath so the runner's `paths.repoDir = /work` is
// already scoped to the right working tree. The format
// is `<tenant>/<owner>-<name>` (note the hyphen
// between owner and name — matches the on-PVC path
// layout BOOP-14's init Job creates with
// `git clone ... /work/<tenant>/<owner>-<name>`).
//
// The function is the load-bearing link between the
// tenant_repo row's natural key and the K8s VolumeMount
// subPath. A future change to either side (different
// on-PVC layout, different naming convention) lands
// here.
func tenantRepoSubPath(tenantID, owner, name string) string {
	return tenantID + "/" + owner + "-" + name
}

// pvcWorkMount returns the VolumeMount for /work. When
// the BOOP-15 tenant PVC is wired (PVCName set), the
// mount is read-write so the LFS scoped pull's checkout
// writes the new LFS objects into the cache; the next
// review reuses them. When PVCName is empty the helper
// returns the legacy EmptyDir-shaped mount so the
// single-tenant path is unchanged.
//
// The ReadWrite mode is load-bearing: a future change
// to ReadOnly would silently break the LFS scoped pull
// (objects cannot land in the cache). The mode is
// pinned here rather than per-Volume so the
// per-tenant-PVC and EmptyDir paths cannot drift.
func pvcWorkMount(pvcName, pvcSubPath string) corev1.VolumeMount {
	if pvcName == "" {
		return corev1.VolumeMount{Name: workVolume, MountPath: workMountPath}
	}
	return corev1.VolumeMount{
		Name:      tenantRepoVolume,
		MountPath: workMountPath,
		// The subPath is the on-PVC path the BOOP-14
		// onboarding controller provisioned. One PVC
		// per tenant holds every (owner, name)
		// combination; the subPath scopes the mount
		// to a single repo's working tree.
		SubPath: pvcSubPath,
	}
}

// pvcWorkVolume is the matching volume declaration. The
// legacy EmptyDir volume uses the same `work` name as
// before so the VolumeMount's Name stays consistent
// across the two paths.
func pvcWorkVolume(pvcName, pvcSubPath string) corev1.Volume {
	if pvcName == "" {
		return corev1.Volume{
			Name: workVolume,
			VolumeSource: corev1.VolumeSource{
				EmptyDir: &corev1.EmptyDirVolumeSource{},
			},
		}
	}
	return corev1.Volume{
		Name: tenantRepoVolume,
		VolumeSource: corev1.VolumeSource{
			PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{
				ClaimName: pvcName,
			},
		},
	}
}

// isolatedWorkMount is the private work volume's mount. It is a
// sibling of the tenant PVC's mount rather than a path inside it:
// Kubernetes does not support one volume mounted under another, so
// the private checkout cannot live at /work/<something>.
//
// The size limit is the tenant's storage quota. The emptyDir
// carries the review's checkout and its structural index, and the
// kubelet enforces the limit against the node's disk — it does not
// reserve the space, so the limit is a ceiling on one review rather
// than a guarantee that N reviews fit.
func isolatedWorkMount() corev1.VolumeMount {
	return corev1.VolumeMount{
		Name:      isolatedWorkVolumeName,
		MountPath: isolatedRepoMountPath,
	}
}

// isolatedWorkVolume is the private work volume. It is an emptyDir
// because the volume's whole job is to be private to one review and
// to disappear with the pod: a review that crashes leaves nothing
// behind for the next one to trip over.
//
// The size limit is the tenant's storage quota. A quota of zero means
// the tenant's quota could not be read, and the volume then carries
// NO limit at all: an explicit zero quantity is not the same thing as
// an absent limit, and the kubelet's treatment of a zero size limit
// is not something this repository can verify. A review that runs out
// of disk fails loudly on the write, which is the honest outcome
// when no limit was ever set.
func isolatedWorkVolume(quotaGB int) corev1.Volume {
	emptyDir := &corev1.EmptyDirVolumeSource{}
	if quotaGB > 0 {
		emptyDir.SizeLimit = resource.NewQuantity(int64(quotaGB)*1024*1024*1024, resource.BinarySI)
	}
	return corev1.Volume{
		Name: isolatedWorkVolumeName,
		VolumeSource: corev1.VolumeSource{
			EmptyDir: emptyDir,
		},
	}
}

// isolatedWorkMountIf returns the private work volume's mount in
// the isolated mode and nothing otherwise, so the shared mode's Job
// spec keeps exactly the volumes it had.
func isolatedWorkMountIf(isolated bool) []corev1.VolumeMount {
	if !isolated {
		return nil
	}
	return []corev1.VolumeMount{isolatedWorkMount()}
}

// isolatedWorkVolumeIf is the matching volume declaration.
func isolatedWorkVolumeIf(isolated bool, quotaGB int) []corev1.Volume {
	if !isolated {
		return nil
	}
	return []corev1.Volume{isolatedWorkVolume(quotaGB)}
}

// tenantPVCJobEnvVars returns the BOOP-15 env vars
// the receiver stamps on the Job so the runner knows
// it is on the cached path. BOOP_TENANT_REPO is the
// (tenant, owner, name) triple; BOOP_REPO_MOUNT_PATH
// is the on-PVC subPath (so the runner's Ctx can log
// which mount it is operating against without
// re-deriving). Both are empty when the legacy
// single-tenant path applies.
//
// The helper returns the env vars as a slice ready to
// append to the Job's container.Env, matching the
// buildJob pattern of building slices inline.
func tenantPVCJobEnvVars(pvcName, pvcSubPath string) []corev1.EnvVar {
	if pvcName == "" {
		// Empty env vars so the runner's Ctx sees
		// tenantRepo=null and falls into the legacy
		// clone-only branch. The values are "" not
		// unset because EnvVar is a required field on
		// the typed K8s object; the runner's
		// loadConfig uses `env.X || null` so an empty
		// string coerces to null and the gate fires
		// correctly.
		return []corev1.EnvVar{
			{Name: "BOOP_TENANT_REPO", Value: ""},
			{Name: "BOOP_REPO_MOUNT_PATH", Value: ""},
		}
	}
	return []corev1.EnvVar{
		{Name: "BOOP_TENANT_REPO", Value: pvcSubPath},
		// BOOP_REPO_MOUNT_PATH is the absolute path the
		// runner's Ctx sees as `repoMountPath`. The
		// PVC's subPath mount makes /work the working
		// tree root, so this is the same as
		// workMountPath. Kept as a separate env var
		// for the future case where the runner's
		// repoDir diverges from the mount root
		// (e.g. multi-repo on a single PVC).
		{Name: "BOOP_REPO_MOUNT_PATH", Value: workMountPath},
	}
}

// isolatedRepoDirValue is the private checkout path in the
// isolated mode, and empty in the shared mode so the runner's own
// default applies.
//
// BOOP-551: in the isolated mode the review's checkout is its own
// directory on its own emptyDir. The tenant PVC keeps a git CACHE
// instead of a working tree: the review refreshes the cache with
// the pull request's head and clones a private repository that
// borrows the cache's objects. Nothing two reviews of one
// repository share, so they may run at the same time.
//
// The paths are absolute and the runner reads them from the
// environment, so the override is complete.
func isolatedRepoDirValue(isolated bool) string {
	if !isolated {
		return ""
	}
	return isolatedRepoMountPath + "/repo"
}

// isolatedCacheDirValue is the shared git cache on the tenant PVC.
func isolatedCacheDirValue(isolated bool) string {
	if !isolated {
		return ""
	}
	return workMountPath + "/repo"
}

// isolatedTokenadeDirValue is where this review's structural index
// lives. The image pins the index under the shared volume, and two
// reviews writing the same SQLite databases would read each other's
// half-written index.
func isolatedTokenadeDirValue(isolated bool) string {
	if !isolated {
		return ""
	}
	return isolatedRepoMountPath + "/.tokenade"
}

// inlineConfigEnvVars returns the BOOP-30 per-tenant
// config env vars for the Job, omitting any field whose
// value is "" (table default or missing row). Every name in
// this list has a runner reader (BOOP_PERSONA_JSON → prompt
// persona block, BOOP_MODELS_JSON → agents-config merge,
// BOOP_DEFAULT_SKILL_SET_JSON / BOOP_CUSTOM_SKILLS_JSON →
// dispatch panel) — the review of 2026-09-16 (B1) found the
// first two dead-ended at unread env vars and the skill docs
// never delivered at all. The budget / runner_image /
// runner_resources fields are NOT inlined: the receiver
// enforces or applies them directly (the monthly-budget gate,
// the pod spec below). The runner's loadConfig applies its
// built-in default when the env var is absent, so a "set"
// field is the only thing the inline ever carries — keeps the
// Job's env surface clean and makes the runner's diff in
// `kubectl describe job` tell the operator exactly what the
// tenant has tuned.
func inlineConfigEnvVars(v templateVars) []corev1.EnvVar {
	var out []corev1.EnvVar
	if v.PersonaConfig != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_PERSONA_JSON", Value: v.PersonaConfig})
	}
	// BOOP-48: the persona bundle siblings. The addendum
	// is logged (never re-read) by the runner; the slug is
	// what the run-detail view shows as "persona".
	if v.PersonaAddendum != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_PERSONA_ADDENDUM_JSON", Value: v.PersonaAddendum})
	}
	if v.PersonaSlug != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_PERSONA_SLUG", Value: v.PersonaSlug})
	}
	// BOOP-49: the resolved skill set. BOOP_SKILLS_JSON
	// carries the dispatch menu (the classifier ranks, the
	// ceiling is stamped by the receiver); the quota +
	// tier are the operator-visible knobs.
	//
	// BOOP-1370: the quota is the tier's packet ceiling. The
	// number did not change (3/5/8/12), so the runner's
	// dispatch caps the skill panel with the same value it
	// capped it with before. The Job carries the packet set
	// itself in #1378.
	if v.SkillsJSON != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_SKILLS_JSON", Value: v.SkillsJSON})
	}
	if v.SkillQuota != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_SKILL_QUOTA", Value: v.SkillQuota})
	}
	if v.SkillsTier != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_SKILLS_TIER_MIN", Value: v.SkillsTier})
	}
	// BOOP-1378: the resolved bundle set (packet set), capped by
	// the tier's packet ceiling. The Job carries this so the
	// runner can use the bundle catalog as its menu.
	if v.PacketSetJson != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_PACKET_SET_JSON", Value: v.PacketSetJson})
	}
	if v.ModelsConfig != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_MODELS_JSON", Value: v.ModelsConfig})
	}
	if v.DefaultSkillSet != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_DEFAULT_SKILL_SET_JSON", Value: v.DefaultSkillSet})
	}
	if v.CustomSkills != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_CUSTOM_SKILLS_JSON", Value: v.CustomSkills})
	}
	// BOOP-49: the per-PR-type default dispatch pools. The
	// runner's classifier binds them as the fallback when its
	// ranked list is empty; absent = the static map applies.
	if v.PRTypeExperts != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_PR_TYPE_EXPERTS_JSON", Value: v.PRTypeExperts})
	}
	// BOOP-44 D1: the resolved feature-flag set. The
	// runner's lib/flags.ts accessor zod-parses it; absent
	// = no flags. The flags affect runner behavior only —
	// never receiver routing (the resolution happened
	// before the spec build by contract).
	if v.FeatureFlags != "" {
		out = append(out, corev1.EnvVar{Name: "BOOP_FEATURE_FLAGS_JSON", Value: v.FeatureFlags})
	}
	return out
}

// tenantRunnerImage resolves the container image for the Job:
// the receiver's configured image by default, overridden by the
// tenant's runner_image document ({repository, tag, digest}).
// Returns the default when the doc is empty, the table default,
// or unusable (missing repository with no digest) — a malformed
// doc never fails a submit (the PATCH validator rejects unknown
// keys, so reaching here with garbage requires a raw store
// write). The tag must be non-empty when repository is present
// (the same rule the PATCH validator enforces; a digest-only
// override falls back to the default because the receiver
// cannot verify digests it did not pin).
func tenantRunnerImage(defaultImage, doc string) string {
	if strings.TrimSpace(doc) == "" {
		return defaultImage
	}
	var parsed struct {
		Repository string `json:"repository"`
		Tag        string `json:"tag"`
		Digest     string `json:"digest"`
	}
	if err := json.Unmarshal([]byte(doc), &parsed); err != nil {
		return defaultImage
	}
	if parsed.Repository == "" {
		return defaultImage
	}
	if parsed.Tag == "" {
		return defaultImage
	}
	image := fmt.Sprintf("%s:%s", parsed.Repository, parsed.Tag)
	if strings.TrimSpace(parsed.Digest) != "" {
		digest := strings.TrimSpace(parsed.Digest)
		if !strings.Contains(digest, ":") {
			// Normalize a bare hex digest to the sha256 form.
			digest = "sha256:" + digest
		}
		image += "@" + digest
	}
	return image
}

// resolveJobDeadlineSecs returns the activeDeadlineSeconds a review
// Job gets: the tenant's runner_resources override when it sets one,
// otherwise the review-kind default — 30 min for a first review, 45
// min for a re-review (BOOP-455). reviewNumber 1 means first review;
// anything larger is a re-review. Shared with the admin run-log
// stream, whose fallback deadline must cover the Job it watches.
func resolveJobDeadlineSecs(tenantDeadline, reviewNumber int64) int64 {
	if tenantDeadline > 0 {
		return tenantDeadline
	}
	if reviewNumber > 1 {
		return jobReReviewActiveDeadlineSecs
	}
	return int64(jobActiveDeadlineSecs)
}

// effectiveJobDeadlineSecs is the templateVars spelling of
// resolveJobDeadlineSecs: it re-reads the tenant's deadline from
// the runner_resources document and the review number from the
// env block. Both buildJob (the pod spec) and reviewJobEnvVars
// (BOOP_JOB_DEADLINE_SECS, so the runner can budget its remaining
// wall time) resolve through it — one decision, two consumers.
//
// BOOP-538: the profile's deadline overrides that resolution, and
// it does so here, in the one place both consumers read. A runner
// that budgeted against a longer deadline than the one Kubernetes
// enforces keeps doing optional work until the pod is killed, so
// the Job's activeDeadlineSeconds and the runner's budget signal
// must be the same number.
//
// BOOP-564: whatever wins, the effective deadline is capped below
// the installation token's one-hour TTL (installationDeadlineCapSecs
// < installationTokenTTLSecs), tenant override and profile
// deadline included — the rule is one sentence in docs/receiver.md.
func effectiveJobDeadlineSecs(v templateVars) int64 {
	reviewNumber, _ := strconv.ParseInt(v.ReviewNumber, 10, 64)
	_, _, tenantDeadline := tenantRunnerResources(v.RunnerResources)
	deadline := resolveJobDeadlineSecs(tenantDeadline, reviewNumber)
	// Zero means the profile does not carry a deadline, which is
	// the review profile's own value today.
	if v.Profile.JobDeadlineSeconds > 0 {
		deadline = int64(v.Profile.JobDeadlineSeconds)
	}
	if deadline > installationDeadlineCapSecs {
		deadline = installationDeadlineCapSecs
	}
	return deadline
}

// runStreamDeadlineSecs is the admin run-log stream's spelling of
// resolveJobDeadlineSecs (BOOP-455): the same decision, in the same
// unit — SECONDS, like its sibling. The caller converts to a
// time.Duration once, where the stream's context deadline is set.
//
// The stream's context deadline must cover the Job it watches: the
// tenant's override moves the cap with the Job in both directions —
// a stretched Job keeps its stream, a shortened one stops being
// overwatched after the Job is gone — and a re-review's 45-min Job
// keeps its stream until the summary posts. The cap is re-derived
// from the tenant's LIVE config, while the Job's own
// activeDeadlineSeconds was frozen from that config when the Job was
// submitted, so the two agree unless the tenant changes the setting
// mid-run.
//
// A failed tenant lookup degrades to the review-kind default: the
// stream is a diagnostic, so a store hiccup shortens the relay
// rather than failing the request. The failure Warns so a truncated
// stream is attributable in a retrospective — a store error and a
// tenant with no override otherwise look identical.
func (h *Handler) runStreamDeadlineSecs(ctx context.Context, run store.Run) int64 {
	tenantDeadline := int64(0)
	if run.TenantID != "" {
		cfg, err := h.store.GetTenantConfig(ctx, run.TenantID)
		if err != nil {
			h.logger.Warn("admin run stream tenant deadline lookup", "tenant", run.TenantID, "err", err)
		} else {
			_, _, tenantDeadline = tenantRunnerResources(string(cfg.RunnerResources))
		}
	}
	return resolveJobDeadlineSecs(tenantDeadline, int64(run.ReviewNumber))
}

// tenantRunnerResources parses the tenant's runner_resources
// document into the pod overrides: container requests/limits
// and the Job's activeDeadlineSeconds. Zero/empty fields keep
// the receiver's defaults. per_stage_timeouts has no pod-spec
// mapping (stage timeouts are runner-internal) and stays
// stored-only. The returned deadline is 0 when the doc does not
// set one (the caller keeps resolveJobDeadlineSecs's default).
func tenantRunnerResources(doc string) (requests, limits corev1.ResourceList, deadline int64) {
	requests = corev1.ResourceList{}
	limits = corev1.ResourceList{}
	deadline = 0
	if strings.TrimSpace(doc) == "" {
		return nil, nil, 0
	}
	var parsed struct {
		CPURequest            string         `json:"cpu_request"`
		CPULimit              string         `json:"cpu_limit"`
		MemoryRequest         string         `json:"memory_request"`
		MemoryLimit           string         `json:"memory_limit"`
		ActiveDeadlineSeconds int64          `json:"active_deadline_seconds"`
		PerStageTimeouts      map[string]any `json:"per_stage_timeouts"`
	}
	if err := json.Unmarshal([]byte(doc), &parsed); err != nil {
		return nil, nil, 0
	}
	req := corev1.ResourceList{}
	lim := corev1.ResourceList{}
	parse := func(v string) (resource.Quantity, bool) {
		q, err := resource.ParseQuantity(strings.TrimSpace(v))
		if err != nil || q.Value() < 0 {
			return resource.Quantity{}, false
		}
		return q, true
	}
	if parsed.CPURequest != "" {
		if q, ok := parse(parsed.CPURequest); ok {
			req[corev1.ResourceCPU] = q
		}
	}
	if parsed.MemoryRequest != "" {
		if q, ok := parse(parsed.MemoryRequest); ok {
			req[corev1.ResourceMemory] = q
		}
	}
	if parsed.CPULimit != "" {
		if q, ok := parse(parsed.CPULimit); ok {
			lim[corev1.ResourceCPU] = q
		}
	}
	if parsed.MemoryLimit != "" {
		if q, ok := parse(parsed.MemoryLimit); ok {
			lim[corev1.ResourceMemory] = q
		}
	}
	dl := int64(0)
	if parsed.ActiveDeadlineSeconds > 0 {
		dl = parsed.ActiveDeadlineSeconds
	}
	if len(req) == 0 && len(lim) == 0 && dl == 0 {
		// Nothing usable in the doc — keep the receiver defaults
		// (nil maps mean "no override" at the merge site).
		return nil, nil, 0
	}
	return req, lim, dl
}

// mergeResourceList overlays the tenant overrides onto the
// receiver defaults, per key. An unset tenant key keeps the
// default value; a set one replaces it.
func mergeResourceList(base, overrides corev1.ResourceList) corev1.ResourceList {
	if len(overrides) == 0 {
		return base
	}
	out := corev1.ResourceList{}
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overrides {
		out[k] = v
	}
	return out
}

// reviewJobEnvVars returns the full Env block for the
// review Job, including the BOOP-30 per-tenant config
// inline. The helper exists because the inline slice
// literal cannot spread a variadic helper, and reading
// the entire block in one place keeps the env surface
// auditable — every BOOP_* env var the runner sees lives
// here.
func reviewJobEnvVars(v templateVars, jobToken string) []corev1.EnvVar {
	// BOOP-293: which OpenRouter key file the runner reads.
	// The tenant's own key when one is stored, else the
	// platform key. The env var is always a POINTER — the
	// plaintext value never enters the Job spec.
	openrouterKeyPath := openrouterKeyMountPath
	if v.TenantOpenRouterKey != "" {
		openrouterKeyPath = tenantKeyMountPath
	}
	env := []corev1.EnvVar{
		{Name: "PR_OWNER", Value: v.Owner},
		{Name: "PR_REPO", Value: v.Repo},
		{Name: "PR_NUMBER", Value: v.Number},
		{Name: "PR_HEAD_SHA", Value: v.SHA},
		{Name: "PR_BASE_REF", Value: v.BaseRef},
		{Name: "PR_PREVIOUS_HEAD_SHA", Value: v.PreviousHeadSHA},
		// #1362: pull request title and description from the webhook
		// payload (or GitHub fetch), capped to keep the Job spec
		// bounded. Empty when unavailable; the runner treats empty
		// as absent.
		{Name: "PR_TITLE", Value: capUTF8Bytes(v.PRTitle, maxPRTitleBytes)},
		{Name: "PR_BODY", Value: capUTF8Bytes(v.PRBody, maxPRBodyBytes)},
		// BOOP-564 / BOOP-565: the runner's profile. It is the facet
		// the run identity hashes and the name the fix stage gates
		// on: only `review-autofix` may push.
		{Name: "BOOP_PROFILE", Value: v.Profile.Name},
		// PR_OWNER and friends above ride plain Values; the App
		// identity does not. The runner holds no App credential: the
		// receiver minted a narrowed installation token for this
		// run and mounted it as a 0400 file at githubTokenMountPath;
		// BOOP_GITHUB_TOKEN_PATH is a pointer to it, never a value.
		// BOOP-293 brought the same posture to the OpenRouter key.
		{Name: "BOOP_STATUS_COMMENT_ID", Value: v.StatusCommentID},
		{Name: "BOOP_REACTION_COMMENT_ID", Value: v.ReactionCommentID},
		{Name: "BOOP_REVIEW_NUMBER", Value: v.ReviewNumber},
		// BOOP-455: the Job's effective activeDeadlineSeconds, so the
		// runner can budget its remaining wall time (skip optional
		// polish stages when the budget runs low). Mirrors the
		// deadline buildJob stamps on the spec: the profile's
		// deadline (BOOP-538) over the tenant override or the
		// review-kind default. Both read effectiveJobDeadlineSecs,
		// so the runner never budgets against a different number
		// than the one Kubernetes enforces. The runner treats an
		// unset/zero value (local runs) as "no budget signal".
		{Name: "BOOP_JOB_DEADLINE_SECS", Value: strconv.FormatInt(effectiveJobDeadlineSecs(v), 10)},
		// BOOP-368 / BOOP-369: the retrigger. The stage to run
		// again, and the scope it lives in (empty for a macro
		// stage, the macro stage's id for a sub-stage). Both empty
		// means "resume": the runner continues from where the prior
		// run stopped. The runner owns the stage vocabulary, so the
		// receiver passes the name through untouched.
		{Name: "BOOP_RETRIGGER_SCOPE", Value: v.RetriggerScope},
		{Name: "BOOP_RETRIGGER_STAGE", Value: v.RetriggerStage},
		// QUB-99: the issue_comment sender login (empty for
		// pull_request-driven runs). The runner uses this to
		// render the "Triggered by @user" line on the initial
		// status comment it creates on its first postStatus
		// call.
		{Name: "BOOP_SENDER_LOGIN", Value: v.TriggeredBy},
		{Name: "BOOP_BOT_LOGIN", Value: v.BotLogin},
		{Name: "BOOP_SKIP_SKILL", Value: "0"},
		// BOOP-329: the deepest review depth the tenant's plan
		// buys. The runner caps its auto-selected depth with it,
		// so a plan that buys Base never runs an Apex review.
		// Empty = no cap (the runner's own choice stands).
		{Name: "BOOP_REVIEW_MAX_DEPTH", Value: v.ReviewMaxDepth},
		// Model provider for the runner's embedded OpenCode host.
		// "openrouter" (default) or "opencode".
		{Name: "BOOP_LLM_PROVIDER", Value: v.LLMProvider},
		// BOOP-551: the isolated checkout. The three vars point
		// the runner at this review's own directory and at the
		// shared git cache it borrows from. Empty in the shared
		// mode, where the runner's own defaults apply.
		{Name: "BOOP_REPO_DIR", Value: isolatedRepoDirValue(v.Isolated)},
		{Name: "BOOP_TENANT_CACHE_DIR", Value: isolatedCacheDirValue(v.Isolated)},
		{Name: "BOOP_TOKENADE_DIR", Value: isolatedTokenadeDirValue(v.Isolated)},
		// QUB-106: model id forwarded to the runner as
		// OPENROUTER_MODEL. The runner reads it as
		// ctx.openRouterModel and calls the OpenRouter SDK
		// with it (openrouter.mjs:43). An empty value here
		// triggers the "OPENROUTER_MODEL is unset or empty"
		// throw — desired, so a misconfigured receiver
		// Deployment surfaces a loud failure on the first
		// review instead of silently landing a Job that
		// always fails.
		{Name: "OPENROUTER_MODEL", Value: v.OpenRouterModel},
		// Optional credential for BOOP_LLM_PROVIDER=opencode. The
		// key is absent from boop-secrets by default; optional:true
		// keeps the Job spec valid on clusters that never switch.
		{Name: "OPENCODE_API_KEY", ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{
				LocalObjectReference: corev1.LocalObjectReference{Name: boopSecretsName},
				Key:                  "OPENCODE_API_KEY",
				Optional:             ptrBool(true),
			},
		}},
		// App identity forwarded onto every runner Job. The
		// runner's sdk.ts reads these via buildAppIdentity
		// and passes the populated subset to new OpenRouter({...})
		// so every outbound call carries the BoopPr
		// HTTP-Referer / X-Title / X-App-Categories
		// headers. Empty values land as empty env vars;
		// buildAppIdentity drops them so a half-configured
		// cluster does not ship a blank header.
		{Name: "OPENROUTER_HTTP_REFERER", Value: v.OpenRouterHTTPReferer},
		{Name: "OPENROUTER_APP_TITLE", Value: v.OpenRouterAppTitle},
		{Name: "OPENROUTER_APP_CATEGORIES", Value: v.OpenRouterAppCategories},
		// Tell the runner where on disk to find each mounted
		// secret. The runner reads the file at process start
		// and stops referencing the path.
		{Name: "BOOP_GITHUB_TOKEN_PATH", Value: githubTokenMountPath},
		{Name: "BOOP_OPENROUTER_API_KEY_PATH", Value: openrouterKeyPath},
		// BOOP_CONFIG_SRC points the runner at the mounted
		// runner-config ConfigMap. The runner has the same
		// literal as its built-in default (config.ts:317),
		// but setting it explicitly makes the pairing a single
		// decision in this file — no cross-language literal
		// that a future rename in one place has to remember
		// to update in the other.
		{Name: "BOOP_CONFIG_SRC", Value: runnerConfigMountPath},
		// Dashboard data layer. The BOOP_DASHBOARD_URL is
		// empty when the operator hasn't opted in
		// (RUNNER_TOKEN unset); the runner treats the empty
		// pair as "no telemetry".
		{Name: "BOOP_DASHBOARD_URL", Value: v.DashboardURL},
		// BOOP-13: per-Job token minted from
		// v.JobTokenSecret; see dashboard.go:mintJobToken.
		// The token is scoped to this jobName and expires at
		// jobTokenDeadline(now, activeDeadline + grace).
		{Name: "BOOP_DASHBOARD_TOKEN", Value: jobToken},
		{Name: "BOOP_JOB_NAME", Value: v.JobName},
		// Public tenant run-view link (QUB-115): the runner's
		// summary footer links this instead of ever printing
		// the in-cluster BOOP_DASHBOARD_URL. Empty when the
		// operator has not set PUBLIC_API_URL; the runner renders
		// the label unlinked in that case.
		{Name: "BOOP_RUN_URL", Value: v.RunURL},
		// Public tenant PR-view link: the runner's summary footer
		// links this instead of a bare short SHA. Empty when the
		// operator has not set PUBLIC_API_URL, or in the legacy
		// tenant-less path; the runner then renders the PR label
		// unlinked.
		{Name: "BOOP_PR_URL", Value: v.PRURL},
		// BOOP-307: the repo-relative CI artifact the review may
		// read, from the receiver's optional BOOP_CI_ARTIFACT_PATH.
		// Empty is the normal case and a no-op in the runner. The
		// value is a path, never artifact content: nothing from CI
		// rides the Job spec.
		{Name: "BOOP_CI_ARTIFACT_PATH", Value: v.CIArtifactPath},
		// BOOP-309: the diff-size routing table. The runner
		// matches the diff's size against it to pick the run's
		// model, when the `diff_size_routing` flag is on. Empty
		// means no table: the run keeps its configured model.
		{Name: "BOOP_MODEL_ROUTING_JSON", Value: v.ModelRoutingJSON},
		// Tenant provider bundle. Empty paths keep the legacy
		// platform/BYOK path until the cutover.
		{Name: "BOOP_PROVIDER_CONFIG_PATH", Value: providerConfigPath(v.ProviderConfigJSON)},
		{Name: "BOOP_PROVIDER_KEY_PATH", Value: providerKeyPath(v.ProviderConfigJSON, v.ProviderKey)},
	}
	// #1364: stacked-PR chain and bottom PR intent. Omitted entirely for
	// default-branch and non-stack PRs so their Jobs and prompts stay
	// unchanged.
	if v.StackPlanJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_STACK_PLAN_JSON",
			Value: v.StackPlanJSON,
		})
	}
	// #1367: deterministic stack vector (ordered ancestor head SHAs + root
	// base SHA) and optional ancestor-delta context for stale-descendant
	// follow-up reviews. Omitted entirely for non-stacked PRs.
	if v.StackVectorJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_STACK_VECTOR_JSON",
			Value: v.StackVectorJSON,
		})
	}
	if v.StackAncestorDeltaJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_STACK_ANCESTOR_DELTA_JSON",
			Value: v.StackAncestorDeltaJSON,
		})
	}
	// BOOP-574 (#1084): the durable plan item a coding run implements,
	// stamped by the dispatch executor from the store. Omitted for
	// every other profile so their Jobs stay unchanged.
	if v.CodingPlanItemJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_CODING_PLAN_ITEM_JSON",
			Value: v.CodingPlanItemJSON,
		})
	}
	// BOOP-574 (#1084): one foreman stage slice's inputs, stamped by
	// the receiver-side foreman workflow. Omitted for every other
	// profile.
	if v.ForemanSliceJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_FOREMAN_SLICE_JSON",
			Value: v.ForemanSliceJSON,
		})
	}
	// BOOP-575 (#1085): the head commit's learning context, stamped by
	// the dispatch executor from store rows. Omitted for every other
	// profile.
	if v.LearningContextJSON != "" {
		env = append(env, corev1.EnvVar{
			Name:  "BOOP_LEARNING_CONTEXT_JSON",
			Value: v.LearningContextJSON,
		})
	}
	// BOOP-30: per-tenant config inline. Each env var
	// carries the JSON document verbatim; the runner parses
	// via json_loads and falls back to its built-in
	// defaults when the env var is absent. The
	// "BOOP_*_JSON" suffix makes the payload kind
	// self-documenting in the runner's loadConfig.
	env = append(env, inlineConfigEnvVars(v)...)
	// BOOP-40 / BOOP-293: the per-tenant BYOK key is not in
	// this block at all. It rides a per-Job Secret the submit
	// path creates (createTenantKeySecret) and mounts at
	// tenantKeyMountPath; openrouterKeyPath above points the
	// runner there. A Job with a tenant key therefore shows no
	// API key value anywhere in its spec.
	// BOOP-15: tenant PVC env vars. The subPath is
	// `<tenant>/<owner>-<name>` so the runner's Ctx can log
	// which mount it is on without re-deriving.
	env = append(env, tenantPVCJobEnvVars(v.PVCName, v.PVCSubPath)...)
	return env
}

// podSecurityContext is the pod-level security posture shared by every Job
// the receiver builds.
//
// runAsNonRoot + runAsUser 1000 are required for the distroless-style
// posture: a misbehaving sub-process cannot gain uid 0 inside the pod.
// seccompProfile RuntimeDefault is the upstream-recommended baseline; it
// blocks a wide class of kernel-bound exploits without us hand-rolling a
// profile.
func podSecurityContext() *corev1.PodSecurityContext {
	runAsNonRoot := true
	return &corev1.PodSecurityContext{
		RunAsUser:    ptrInt64(jobRunAsUser),
		RunAsGroup:   ptrInt64(jobRunAsGroup),
		RunAsNonRoot: &runAsNonRoot,
		FSGroup:      ptrInt64(jobFSGroup),
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}
}

// containerSecurityContext is the container-level posture.
//
// readOnlyRootFilesystem is the single biggest hardening knob: every writable
// location the runner needs becomes a mounted volume, so a code-exec bug
// cannot persist artefacts. capabilities.drop ["ALL"] +
// allowPrivilegeEscalation: false removes the entire Linux capabilities
// surface. The seccomp profile is repeated at the container level so
// policies that key off one or the other both fire.
func containerSecurityContext() *corev1.SecurityContext {
	readOnly := true
	noEscalation := false
	return &corev1.SecurityContext{
		ReadOnlyRootFilesystem:   &readOnly,
		AllowPrivilegeEscalation: &noEscalation,
		Capabilities: &corev1.Capabilities{
			Drop: []corev1.Capability{"ALL"},
		},
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}
}
