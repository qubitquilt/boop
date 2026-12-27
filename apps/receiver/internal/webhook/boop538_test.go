package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-538: the receiver resolves a profile by name when it builds a
// Job, and the profile's fields override the Job builder's defaults.
func TestBOOP538_TheReceiverResolvesTheProfileAndTheJobFollowsIt(t *testing.T) {
	h := newTestHandlerWithStore(t)
	ctx := context.Background()

	// The seeded profile resolves.
	profile, err := h.resolveProfile(ctx, store.ProfileReview)
	if err != nil {
		t.Fatalf("resolve the review profile: %v", err)
	}
	if profile.Name != store.ProfileReview {
		t.Fatalf("profile = %+v", profile)
	}

	// An unknown profile is refused at resolution, not at Job create.
	// (every facet is seeded since v82, so the unknown case names a
	// profile the platform does not ship.)
	if _, err := h.resolveProfile(ctx, "no-such-profile"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("unknown profile = %v, want ErrUnknownProfile", err)
	}

	// The profile's deadline overrides the receiver's default, and the
	// runner's budget signal carries the same number. The two are one
	// decision: a runner that budgeted against the receiver's default
	// keeps doing optional work until Kubernetes kills the pod.
	vars := boop345Vars()
	vars.Profile = store.Profile{Name: store.ProfileReview, JobDeadlineSeconds: 900}
	before := time.Now()
	job, err := buildJob(vars, "dev-tools")
	after := time.Now()
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 900 {
		t.Fatalf("activeDeadlineSeconds = %v, want 900", job.Spec.ActiveDeadlineSeconds)
	}
	if got := jobEnv(t, job, "BOOP_JOB_DEADLINE_SECS"); got != "900" {
		t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want %q", got, "900")
	}

	// The minted Job token outlives the overridden deadline by the
	// drain grace: the runner posts its final telemetry after the
	// deadline fires, and the token has to still be valid then.
	expiry := jobTokenExpiry(t, jobEnv(t, job, "BOOP_DASHBOARD_TOKEN"))
	lo := before.Add(900*time.Second + jobTokenGrace).Unix()
	hi := after.Add(900*time.Second + jobTokenGrace).Unix()
	if expiry < lo || expiry > hi {
		t.Errorf("job token expiry = %d, want between %d and %d (the deadline plus the drain grace)", expiry, lo, hi)
	}

	// A profile with no deadline keeps the receiver's default. The
	// fixture is a re-review, so that default is the 45-minute one.
	vars = boop345Vars()
	vars.Profile = store.Profile{Name: store.ProfileReview}
	job, err = buildJob(vars, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 2700 {
		t.Fatalf("activeDeadlineSeconds = %v, want the receiver's default (2700)", job.Spec.ActiveDeadlineSeconds)
	}
	if got := jobEnv(t, job, "BOOP_JOB_DEADLINE_SECS"); got != "2700" {
		t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want %q", got, "2700")
	}

	// The tenant's own deadline and the profile's differ: whatever
	// wins, the Job's deadline and the runner's budget signal are the
	// same number. The runner budgeting against a deadline
	// Kubernetes does not enforce is the failure this pins.
	vars = boop345Vars()
	vars.RunnerResources = `{"active_deadline_seconds":3600}`
	vars.Profile = store.Profile{Name: store.ProfileReview, JobDeadlineSeconds: 900}
	job, err = buildJob(vars, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil {
		t.Fatal("activeDeadlineSeconds is unset; want the resolved deadline")
	}
	if got, want := jobEnv(t, job, "BOOP_JOB_DEADLINE_SECS"), strconv.FormatInt(*job.Spec.ActiveDeadlineSeconds, 10); got != want {
		t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want the Job's own deadline %q", got, want)
	}
}

// BOOP-538: the profile's resource class is the platform's envelope and
// the tenant's own values are applied over it per field. A tenant that
// set one field keeps the profile's defaults for the others.
func TestBOOP538_TheProfileResourceClassAppliesPerField(t *testing.T) {
	cases := []struct {
		name            string
		runnerResources string
		wantRequests    map[string]string
		wantLimits      map[string]string
	}{
		{
			name:         "no tenant override keeps the profile's envelope",
			wantRequests: map[string]string{"cpu": "1", "memory": "2Gi"},
			wantLimits:   map[string]string{"cpu": "2", "memory": "4Gi"},
		},
		{
			name:            "a tenant override on one field keeps the profile's other defaults",
			runnerResources: `{"cpu_request":"2"}`,
			wantRequests:    map[string]string{"cpu": "2", "memory": "2Gi"},
			wantLimits:      map[string]string{"cpu": "2", "memory": "4Gi"},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vars := boop345Vars()
			vars.Profile = store.Profile{Name: store.ProfileReview, ResourceClass: "large"}
			vars.RunnerResources = c.runnerResources
			job, err := buildJob(vars, "dev-tools")
			if err != nil {
				t.Fatalf("buildJob: %v", err)
			}
			res := job.Spec.Template.Spec.Containers[0].Resources
			assertResources(t, "requests", res.Requests, c.wantRequests)
			assertResources(t, "limits", res.Limits, c.wantLimits)
		})
	}

	t.Run("light resource class sets the triage envelope", func(t *testing.T) {
		vars := boop345Vars()
		vars.Profile = store.Profile{Name: store.ProfileTriage, ResourceClass: store.ResourceClassLight, JobDeadlineSeconds: 600}
		job, err := buildJob(vars, "dev-tools")
		if err != nil {
			t.Fatalf("buildJob: %v", err)
		}
		if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 600 {
			t.Fatalf("activeDeadlineSeconds = %v, want 600", job.Spec.ActiveDeadlineSeconds)
		}
		res := job.Spec.Template.Spec.Containers[0].Resources
		assertResources(t, "requests", res.Requests, map[string]string{"cpu": "500m", "memory": "1Gi"})
		assertResources(t, "limits", res.Limits, map[string]string{"cpu": "1", "memory": "2Gi"})
	})
}

// BOOP-538: the profile is resolved on the submission path, so a
// submitted Job carries the resolved profile's deadline and resource
// envelope. The test drives submitJob rather than buildJob, so it
// fails when the submit path stops passing the resolved profile on.
func TestBOOP538_TheResolvedProfileReachesTheSubmittedJob(t *testing.T) {
	const (
		owner    = "alpha"
		repo     = "boop"
		number   = 42
		headSHA  = "abcdef0123456789abcdef0123456789abcdef01"
		tenantID = "acme"
		// Matches seedTenant's installation id.
		installID = int64(67890)
		delivery  = "boop538-profile-submit"
	)
	ctx := context.Background()
	h, kube, _ := newBOOP395Handler(t)
	seedTenant(t, h.store, tenantID)

	// The profile carries a deadline and a resource class the
	// receiver's own defaults do not have, so the assertions below
	// fail when the resolved profile stops reaching the Job.
	if _, err := h.store.DB().ExecContext(ctx, `
		UPDATE profiles
		SET job_deadline_seconds = 900, resource_class = 'large'
		WHERE name = 'review'
	`); err != nil {
		t.Fatalf("seed the profile: %v", err)
	}
	// The tenant overrides one resource field only. The profile's
	// defaults must survive for the others.
	if _, err := h.store.PatchTenantConfigField(ctx, tenantID, store.FieldRunnerResources,
		json.RawMessage(`{"cpu_request":"2"}`), "boop538-test", "127.0.0.1"); err != nil {
		t.Fatalf("seed the tenant's runner resources: %v", err)
	}
	// A tenant with a config row gets the empty-skill-set gate, so
	// the catalog needs one skill the tenant's plan may run.
	if err := h.store.SeedSkills(ctx, []store.SkillSeedEntry{skillSeedEntry("boop538-pattern")}); err != nil {
		t.Fatalf("seed skills: %v", err)
	}

	if _, err := h.OnboardTenantRepo(ctx, tenantID, owner, repo, "main"); err != nil {
		t.Fatalf("onboard: %v", err)
	}
	if err := h.store.MarkOnboardingState(ctx, tenantID, owner, repo, store.OnboardingReady); err != nil {
		t.Fatalf("mark ready: %v", err)
	}

	w := httptest.NewRecorder()
	ok, err := h.submitJob(ctx, w, submitJobArgs{
		delivery:       delivery,
		owner:          owner,
		repo:           repo,
		number:         number,
		headSHA:        headSHA,
		baseRef:        "main",
		reason:         "pull_request.opened",
		installationID: installID,
		// The intent's review number is resolved by the path that
		// produces the intent, not by the caller. The attempt is the
		// one the run id hashes, and this is the first run of this
		// head SHA, so it is the canonical attempt.
		attempt:          0,
		verifiedTenantID: tenantID,
	})
	if err != nil {
		t.Fatalf("submitJob: %v", err)
	}
	if !ok {
		t.Fatalf("submitJob returned ok=false; want the create to land (status=%d body=%s)", w.Code, w.Body.String())
	}

	jobName := store.BuildJobName(reviewIdentity(tenantID, owner, repo, number, headSHA, 0))
	job, err := kube.BatchV1().Jobs(boop395Namespace).Get(ctx, jobName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("review job in %s: %v", boop395Namespace, err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 900 {
		t.Errorf("activeDeadlineSeconds = %v, want the profile's 900", job.Spec.ActiveDeadlineSeconds)
	}
	if got := jobEnv(t, job, "BOOP_JOB_DEADLINE_SECS"); got != "900" {
		t.Errorf("BOOP_JOB_DEADLINE_SECS = %q, want %q", got, "900")
	}
	res := job.Spec.Template.Spec.Containers[0].Resources
	assertResources(t, "requests", res.Requests, map[string]string{"cpu": "2", "memory": "2Gi"})
	assertResources(t, "limits", res.Limits, map[string]string{"cpu": "2", "memory": "4Gi"})
}

// jobTokenExpiry reads the wall-clock instant the minted Job token
// stops validating.
func jobTokenExpiry(t *testing.T, token string) int64 {
	t.Helper()
	_, deadlineStr, ok := splitJobToken(token)
	if !ok {
		t.Fatalf("malformed job token %q", token)
	}
	expiry, err := parseDeadlineUnix(deadlineStr)
	if err != nil {
		t.Fatalf("parse the job token deadline %q: %v", deadlineStr, err)
	}
	return expiry
}

// assertResources compares a resource list against the wanted
// quantities, per resource name.
func assertResources(t *testing.T, label string, got corev1.ResourceList, want map[string]string) {
	t.Helper()
	for name, quantity := range want {
		q, ok := got[corev1.ResourceName(name)]
		if !ok {
			t.Errorf("%s has no %s", label, name)
			continue
		}
		if q.String() != quantity {
			t.Errorf("%s %s = %s, want %s", label, name, q.String(), quantity)
		}
	}
	if len(got) != len(want) {
		t.Errorf("%s = %v, want %v", label, got, want)
	}
}
