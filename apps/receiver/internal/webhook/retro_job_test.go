package webhook

// BOOP-100 tests: the retrospective Job builder and the reconciler opt-out.
//
// Two acceptance properties are worth stating plainly because they are the
// whole ticket:
//
//   - a retro Job is NOT matched by the `app=boop` selector, so it never
//     appears in /api/reviews as a failed customer review;
//   - it carries no boop/owner or boop/repo annotation, so the lease path
//     short-circuits before touching the Lease store.

import (
	"context"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func boop345Vars() templateVars {
	return templateVars{
		Owner:           "acme",
		Repo:            "widgets",
		Number:          "42",
		SHA:             "abcdef1234567890abcdef1234567890abcdef12",
		BaseRef:         "main",
		PreviousHeadSHA: "",
		Image:           "ghcr.io/qubitquilt/boop-runner@sha256:test",
		JobTokenSecret:  "test-job-token-secret",
		DashboardURL:    "http://boop-receiver.test:8080",
		OpenRouterModel: "z-ai/glm-5.3-flash",
		InstallationID:  "12345",
		ReviewNumber:    "2",
		RunnerImage:     "",
		RunnerResources: "",
		BotLogin:        "booppr[bot]",
		LLMProvider:     "openrouter",
	}
}

func boop345Candidate() store.RetroCandidate {
	return store.RetroCandidate{
		RunID:      "boop-acme-widgets-42-abcdef1",
		TenantID:   "tenant-1",
		Owner:      "acme",
		Repo:       "widgets",
		PRNumber:   42,
		HeadSHA:    "abcdef1234567890abcdef1234567890abcdef12",
		Stratum:    store.RetroStratumBaseline,
		WindowSeed: "2026-10-09T14",
	}
}

// The OpenRouter key volume is optional so a retro Job can start on a
// cluster that provisions only the OpenCode credential.
func TestRetroJobOpenRouterKeyVolumeIsOptional(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.Name != openrouterKeyVolume {
			continue
		}
		if v.Secret == nil || v.Secret.Optional == nil || !*v.Secret.Optional {
			t.Errorf("%s volume must be optional so an OpenCode-only cluster can start", openrouterKeyVolume)
		}
		return
	}
	t.Fatalf("no %s volume on the retro Job", openrouterKeyVolume)
}

// The production sampler builds retro vars through retroTemplateVars;
// setting the field only in a test fixture let production stay empty.
func TestRetroTemplateVarsCarriesLLMProvider(t *testing.T) {
	h := &Handler{cfg: Config{
		LLMProvider:     "opencode",
		OpenRouterModel: "m",
		JobTokenSecret:  "test-job-token-secret",
		TargetNamespace: "dev-tools",
		JobImage:        "img@sha256:test",
	}}
	vars := h.retroTemplateVars()
	if vars.LLMProvider != "opencode" {
		t.Fatalf("retroTemplateVars LLMProvider = %q, want %q", vars.LLMProvider, "opencode")
	}
	job, err := buildRetrospectiveJob(vars, "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	var provider string
	for _, e := range job.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_LLM_PROVIDER" {
			provider = e.Value
		}
	}
	if provider != "opencode" {
		t.Errorf("BOOP_LLM_PROVIDER = %q, want %q", provider, "opencode")
	}
}

// The retro Job runs the same provider as a review Job: without the
// provider and the optional key reference, every retro on an
// OpenCode-only cluster ran as OpenRouter and failed on the missing key.
func TestRetroJobForwardsLLMProvider(t *testing.T) {
	vars := boop345Vars()
	vars.LLMProvider = "opencode"
	job, err := buildRetrospectiveJob(vars, "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	var provider string
	var opencodeKey *corev1.EnvVar
	for i, e := range job.Spec.Template.Spec.Containers[0].Env {
		switch e.Name {
		case "BOOP_LLM_PROVIDER":
			provider = e.Value
		case "OPENCODE_API_KEY":
			opencodeKey = &job.Spec.Template.Spec.Containers[0].Env[i]
		}
	}
	if provider != "opencode" {
		t.Errorf("BOOP_LLM_PROVIDER = %q, want %q", provider, "opencode")
	}
	if opencodeKey == nil || opencodeKey.ValueFrom == nil || opencodeKey.ValueFrom.SecretKeyRef == nil {
		t.Fatalf("OPENCODE_API_KEY must be a Secret reference, got %+v", opencodeKey)
	}
	ref := opencodeKey.ValueFrom.SecretKeyRef
	if ref.Name != boopSecretsName || ref.Key != "OPENCODE_API_KEY" {
		t.Errorf("OPENCODE_API_KEY ref = %s/%s, want %s/OPENCODE_API_KEY", ref.Name, ref.Key, boopSecretsName)
	}
	if ref.Optional == nil || !*ref.Optional {
		t.Error("OPENCODE_API_KEY must be optional so an OpenRouter-only cluster still starts")
	}
}

func TestBOOP345_RetroJobShape(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	if !strings.HasPrefix(job.Name, "boop-retro-") {
		t.Errorf("job name = %q, want a boop-retro- prefix", job.Name)
	}
	if job.Namespace != "dev-tools" {
		t.Errorf("namespace = %q", job.Namespace)
	}
	// 600s, not the review Job's 1800s.
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 600 {
		t.Errorf("deadline = %v, want 600", job.Spec.ActiveDeadlineSeconds)
	}
	if len(job.Spec.Template.Spec.Containers) != 1 {
		t.Fatalf("want one container, got %d", len(job.Spec.Template.Spec.Containers))
	}
	c := job.Spec.Template.Spec.Containers[0]
	if c.Name != "retro" {
		t.Errorf("container name = %q", c.Name)
	}
	// BOOP_RETRO_MODE is what the runner branches on.
	var hasMode bool
	for _, e := range c.Env {
		if e.Name == "BOOP_RETRO_MODE" && e.Value == "1" {
			hasMode = true
		}
	}
	if !hasMode {
		t.Error("BOOP_RETRO_MODE=1 must be set")
	}
	// The reviewed PR's coordinates ride along so retro log lines are
	// greppable next to the review's.
	wantEnv := map[string]string{
		"BOOP_RETRO_RUN_ID":      "boop-acme-widgets-42-abcdef1",
		"BOOP_RETRO_WINDOW_SEED": "seed-1",
		"BOOP_RETRO_OWNER":       "acme",
		"BOOP_RETRO_REPO":        "widgets",
		"BOOP_RETRO_PR":          "42",
	}
	got := map[string]string{}
	for _, e := range c.Env {
		got[e.Name] = e.Value
	}
	for k, v := range wantEnv {
		if got[k] != v {
			t.Errorf("env %s = %q, want %q", k, got[k], v)
		}
	}
}

// No repo tools means no repo access: the private key and the work volume
// are the difference between "can read the reviewed repo" and "cannot".
func TestBOOP345_RetroJobHasNoGitHubAccess(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	spec := job.Spec.Template.Spec
	volumeNames := map[string]bool{}
	for _, v := range spec.Volumes {
		volumeNames[v.Name] = true
		if v.Secret != nil && v.Secret.SecretName != "" {
			for _, it := range v.Secret.Items {
				if it.Key == "GITHUB_APP_PRIVATE_KEY" {
					t.Error("the retro Job must not mount the GitHub App private key")
				}
			}
		}
	}
	if volumeNames["github-app-private-key"] {
		t.Error("the private key volume must not be present")
	}
	if volumeNames["work"] {
		t.Error("the retro Job does not clone; the work volume must not be present")
	}
	// runner-config, the OpenRouter key, and tmp (required: read-only rootfs).
	for _, want := range []string{runnerConfigVolume, openrouterKeyVolume, tmpVolume} {
		if !volumeNames[want] {
			t.Errorf("missing volume %q", want)
		}
	}
	c := spec.Containers[0]
	var hasTmp bool
	for _, m := range c.VolumeMounts {
		if m.Name == tmpVolume && m.MountPath == tmpMountPath {
			hasTmp = true
		}
	}
	if !hasTmp {
		t.Error("tmp must be mounted: the rootfs is read-only")
	}
}

// THE first acceptance property: `app=boop` must not match a retro Job.
// This is the single selector that keeps a failed retro out of /api/reviews.
func TestBOOP345_RetroJobExcludedFromReviews(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	sel := labels.SelectorFromSet(labels.Set{"app": "boop"})
	if sel.Matches(labels.Set(job.Labels)) {
		t.Errorf("a retro Job must not match app=boop; labels are %v", job.Labels)
	}
	// And the label the reviews endpoint actually uses.
	if job.Labels["app"] != "boop-retrospective" {
		t.Errorf("app label = %q, want boop-retrospective", job.Labels["app"])
	}
}

// The second: no boop/owner or boop/repo, which is what
// releaseLeaseForJob keys on.
func TestBOOP345_RetroJobHasNoReviewAnnotations(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	for _, k := range []string{"boop/owner", "boop/repo", "boop/number", "boop/sha", "boop/base-ref"} {
		if _, ok := job.Annotations[k]; ok {
			t.Errorf("annotation %q must be absent so the lease path short-circuits", k)
		}
	}
	// The retro's own coordinates are under a different namespace.
	if job.Annotations["boop.qubit/run-id"] != "boop-acme-widgets-42-abcdef1" {
		t.Errorf("retro provenance annotation missing: %v", job.Annotations)
	}
}

// The HMAC anchors on the Job name, so a token minted for Job A must not
// validate against Job B.
func TestBOOP345_RetroJobTokenAnchorsOnJobName(t *testing.T) {
	vars := boop345Vars()
	jobA, err := buildRetrospectiveJob(vars, "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("build A: %v", err)
	}
	other := boop345Candidate()
	other.RunID = "boop-acme-widgets-99-9999999"
	jobB, err := buildRetrospectiveJob(vars, "dev-tools", other, "seed-1")
	if err != nil {
		t.Fatalf("build B: %v", err)
	}

	tokenA := ""
	for _, e := range jobA.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BOOP_DASHBOARD_TOKEN" {
			tokenA = e.Value
		}
	}
	if tokenA == "" {
		t.Fatal("no token stamped on Job A")
	}
	if !validateJobToken(vars.JobTokenSecret, jobA.Name, tokenA, time.Now()) {
		t.Error("Job A's token must validate against Job A")
	}
	if validateJobToken(vars.JobTokenSecret, jobB.Name, tokenA, time.Now()) {
		t.Error("Job A's token must NOT validate against Job B")
	}
}

// The extraction must be value-identical to what buildJob had inline.
func TestBOOP345_SharedSecurityContextsUnchanged(t *testing.T) {
	pod := podSecurityContext()
	if pod.RunAsUser == nil || *pod.RunAsUser != 1000 {
		t.Errorf("RunAsUser = %v, want 1000", pod.RunAsUser)
	}
	if pod.RunAsGroup == nil || *pod.RunAsGroup != 1000 {
		t.Errorf("RunAsGroup = %v, want 1000", pod.RunAsGroup)
	}
	if pod.RunAsNonRoot == nil || !*pod.RunAsNonRoot {
		t.Error("RunAsNonRoot must be true")
	}
	if pod.FSGroup == nil || *pod.FSGroup != 1000 {
		t.Errorf("FSGroup = %v, want 1000", pod.FSGroup)
	}
	if pod.SeccompProfile == nil || pod.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Errorf("seccompProfile = %+v, want RuntimeDefault", pod.SeccompProfile)
	}

	cont := containerSecurityContext()
	if cont.ReadOnlyRootFilesystem == nil || !*cont.ReadOnlyRootFilesystem {
		t.Error("ReadOnlyRootFilesystem must be true")
	}
	if cont.AllowPrivilegeEscalation == nil || *cont.AllowPrivilegeEscalation {
		t.Error("AllowPrivilegeEscalation must be false")
	}
	if cont.Capabilities == nil || len(cont.Capabilities.Drop) != 1 || cont.Capabilities.Drop[0] != "ALL" {
		t.Errorf("Capabilities.Drop = %+v, want [ALL]", cont.Capabilities)
	}
	if cont.SeccompProfile == nil || cont.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Errorf("container seccompProfile = %+v", cont.SeccompProfile)
	}

	// The review Job must still get the same contexts after the extraction.
	review, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	rs := review.Spec.Template.Spec.SecurityContext
	if rs.RunAsNonRoot == nil || !*rs.RunAsNonRoot {
		t.Error("the review Job lost its RunAsNonRoot")
	}
	rc := review.Spec.Template.Spec.Containers[0].SecurityContext
	if rc.ReadOnlyRootFilesystem == nil || !*rc.ReadOnlyRootFilesystem {
		t.Error("the review Job lost its ReadOnlyRootFilesystem")
	}
}

// A review Job still matches the selector the reconciler now uses, so
// narrowing the walk did not exclude real reviews.
func TestBOOP345_ReviewJobStillMatchesSelector(t *testing.T) {
	review, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	sel := labels.SelectorFromSet(labels.Set{"app": "boop"})
	if !sel.Matches(labels.Set(review.Labels)) {
		t.Errorf("a review Job must still match app=boop; labels are %v", review.Labels)
	}
}

// The reconciler must ignore a terminal retro Job: no run-status write.
func TestBOOP345_ReconcilerIgnoresNonReviewJobs(t *testing.T) {
	h := newBOOP344Handler(t)
	sel := labels.SelectorFromSet(labels.Set{"app": "boop"})

	review, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	review.Status.Succeeded = 1
	if _, err := h.kube.BatchV1().Jobs(review.Namespace).Create(context.Background(), review, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create review job: %v", err)
	}

	retro, err := buildRetrospectiveJob(boop345Vars(), h.cfg.TargetNamespace, boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("build retro job: %v", err)
	}
	retro.Status.Failed = 1
	if _, err := h.kube.BatchV1().Jobs(retro.Namespace).Create(context.Background(), retro, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create retro job: %v", err)
	}

	// What the reconciler now lists.
	list, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).List(context.Background(),
		metav1.ListOptions{LabelSelector: sel.String()})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list.Items) != 1 {
		t.Fatalf("selector returned %d jobs, want 1 (the review only)", len(list.Items))
	}
	if list.Items[0].Name != review.Name {
		t.Errorf("selector returned %q, want the review Job %q", list.Items[0].Name, review.Name)
	}
}

func TestBOOP345_RetroJobNameIsURLSafeAndBounded(t *testing.T) {
	cases := []string{
		"boop-acme-widgets-42-abcdef1",
		"BOOP_Upper_CASE/run:42", // must be sanitized, not rejected
		"a/b/c",
		strings.Repeat("x", 200),
		"",
	}
	for _, id := range cases {
		name := retroJobName(id)
		if !strings.HasPrefix(name, "boop-retro-") {
			t.Errorf("retroJobName(%q) = %q, missing prefix", id, name)
		}
		if len(name) > 63 {
			t.Errorf("retroJobName(%q) is %d chars, over the DNS-1123 limit", id, len(name))
		}
		for _, r := range name {
			ok := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-'
			if !ok {
				t.Errorf("retroJobName(%q) = %q contains %q, which is not URL/DNS safe", id, name, r)
			}
		}
	}
	// Distinct long ids sharing a prefix must still differ, or two retro
	// Jobs would collide on the Job name.
	long1 := strings.Repeat("same", 20) + "-one"
	long2 := strings.Repeat("same", 20) + "-two"
	if retroJobName(long1) == retroJobName(long2) {
		t.Error("two long run ids with a shared prefix produced the same Job name")
	}
}

func TestBOOP345_RetroJobRejectsBadInput(t *testing.T) {
	vars := boop345Vars()
	if _, err := buildRetrospectiveJob(vars, "dev-tools", store.RetroCandidate{}, "s"); err == nil {
		t.Error("expected an error for an empty run id")
	}
	bad := boop345Candidate()
	bad.Stratum = "not_a_stratum"
	if _, err := buildRetrospectiveJob(vars, "dev-tools", bad, "s"); err == nil {
		t.Error("expected an error for an invalid stratum")
	}
	noSecret := vars
	noSecret.JobTokenSecret = ""
	if _, err := buildRetrospectiveJob(noSecret, "dev-tools", boop345Candidate(), "s"); err == nil {
		t.Error("expected an error without a token secret")
	}
}

// The rubric mount is a hand-written prefix entry (BOOP-104), NOT one of
// the generated review-skill items.
func TestBOOP345_RubricIsMountedFromTheHandWrittenPrefix(t *testing.T) {
	job, err := buildRetrospectiveJob(boop345Vars(), "dev-tools", boop345Candidate(), "seed-1")
	if err != nil {
		t.Fatalf("buildRetrospectiveJob: %v", err)
	}
	var found bool
	for _, v := range job.Spec.Template.Spec.Volumes {
		if v.ConfigMap == nil || v.ConfigMap.Name != boopRunnerConfigConfigMap {
			continue
		}
		for _, it := range v.ConfigMap.Items {
			if it.Key == "skill-boop-agent-retro" {
				found = true
				if it.Path != "skills/boop/agents/retro.md" {
					t.Errorf("rubric path = %q, want skills/boop/agents/retro.md", it.Path)
				}
			}
		}
	}
	if !found {
		t.Error("the rubric is not mounted into the retro Job")
	}
}

func TestBOOP345_SubmitRetrospectiveJob(t *testing.T) {
	h := newBOOP344Handler(t)
	h.cfg.JobImage = "img@sha256:test"
	c := boop345Candidate()
	if err := h.submitRetrospectiveJob(context.Background(), h.retroTemplateVars(), c, "seed-1"); err != nil {
		t.Fatalf("submitRetrospectiveJob: %v", err)
	}
	got, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(context.Background(),
		retroJobName(c.RunID), metav1.GetOptions{})
	if err != nil {
		t.Fatalf("job was not created: %v", err)
	}
	if got.Labels["app"] != "boop-retrospective" {
		t.Errorf("created job has the wrong labels: %v", got.Labels)
	}
}

func TestBOOP345_SubmitRequiresKubeClient(t *testing.T) {
	h := newBOOP344Handler(t)
	h.kube = nil
	err := h.submitRetrospectiveJob(context.Background(), h.retroTemplateVars(), boop345Candidate(), "s")
	if err == nil {
		t.Fatal("expected an error without a kube client")
	}
}

// Keep the batchv1 import meaningful if the file is edited down.
var _ = batchv1.Job{}
