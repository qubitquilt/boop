package webhook

import (
	"context"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// BOOP-522: the Job carries the identity's two parts that a reader
// needs without parsing the name: the tenant it belongs to and the
// runner type it is.
//
// They ride the labels as well as the annotations, because a label
// selector is how the receiver asks "the review Jobs of this tenant"
// and how the reconciler asks "the Jobs of another runner type".
func TestBOOP522_TheJobCarriesTheTenantAndTheFacet(t *testing.T) {
	job, err := buildJob(templateVars{
		Owner:           "acme",
		Repo:            "boop",
		Number:          "7",
		SHA:             "aaaaaaa",
		SHA7:            "aaaaaaa",
		BaseRef:         "main",
		PreviousHeadSHA: "",
		Image:           "ghcr.io/example/boop-runner:dev",
		ReviewNumber:    "1",
		InstallationID:  "12345",
		BotLogin:        "booppr[bot]",
		JobTokenSecret:  "test-job-token-secret",
		TenantID:        "acme",
		Facet:           store.ProfileReview,
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}

	if got := job.Labels["boop/tenant"]; got != "acme" {
		t.Errorf("the Job's boop/tenant label = %q, want acme", got)
	}
	if got := job.Labels["boop/facet"]; got != store.ProfileReview {
		t.Errorf("the Job's boop/facet label = %q, want %q", got, store.ProfileReview)
	}
	if got := job.Annotations["boop/tenant"]; got != "acme" {
		t.Errorf("the Job's boop/tenant annotation = %q, want acme", got)
	}
	if got := job.Annotations["boop/facet"]; got != store.ProfileReview {
		t.Errorf("the Job's boop/facet annotation = %q, want %q", got, store.ProfileReview)
	}
	// The pod template carries the labels too, so a pod-level
	// selector finds it.
	if got := job.Spec.Template.Labels["boop/facet"]; got != store.ProfileReview {
		t.Errorf("the pod's boop/facet label = %q, want %q", got, store.ProfileReview)
	}
	if got := job.Spec.Template.Labels["boop/tenant"]; got != "acme" {
		t.Errorf("the pod's boop/tenant label = %q, want acme", got)
	}
}

// BOOP-522: a Job of another facet is not an active review of the
// pull request.
//
// The check holds back a review when one is already in flight. A
// coding run or an auto-fix on the same pull request is not a review,
// and treating it as one would leave the tenant's review waiting for
// a runner that was never going to review anything.
func TestBOOP522_AnotherFacetsJobIsNotAnActiveReview(t *testing.T) {
	ctx := context.Background()

	// A review Job of this pull request: it is an active review.
	review := activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA)
	review.Labels["boop/facet"] = store.ProfileReview
	h := coalesceHandler(t, review)
	active, err := h.hasActiveReviewForPR(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("hasActiveReviewForPR: %v", err)
	}
	if !active {
		t.Error("the review Job was not read as an active review")
	}

	// A coding run of the same pull request: it is not.
	coding := activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA)
	coding.Labels["boop/facet"] = store.ProfileCoding
	h = coalesceHandler(t, coding)
	active, err = h.hasActiveReviewForPR(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("hasActiveReviewForPR: %v", err)
	}
	if active {
		t.Error("a coding run was read as an active review of the pull request")
	}

	// A Job with no facet label predates the facet and is a review.
	legacy := activeReviewJob("acme", "acme", "boop", 7, coalesceOldSHA)
	h = coalesceHandler(t, legacy)
	active, err = h.hasActiveReviewForPR(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("hasActiveReviewForPR: %v", err)
	}
	if !active {
		t.Error("a Job with no facet label was not read as a review")
	}

	// A review of another repository: the pull request number repeats
	// across repositories, so the annotations decide.
	other := activeReviewJob("acme", "acme", "other", 7, coalesceOldSHA)
	h = coalesceHandler(t, other)
	active, err = h.hasActiveReviewForPR(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("hasActiveReviewForPR: %v", err)
	}
	if active {
		t.Error("a review of another repository was read as an active review")
	}
}

// BOOP-522: the reconciler's deferral key is the coordinate, not a
// name.
//
// The run id is a digest now, so a name cannot be matched against a
// coordinate: the digest hides the pull request, the SHA and the
// attempt behind ten characters. The key comes from the Job's own
// annotations and label.
func TestBOOP522_TheDeferralKeyIsTheCoordinate(t *testing.T) {
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name: "boop-review-acme-boop-2a01e72d5c",
			Labels: map[string]string{
				"app":        "boop",
				"pr-number":  "7",
				"boop/facet": store.ProfileReview,
			},
			Annotations: map[string]string{
				"boop/owner": "acme",
				"boop/repo":  "boop",
			},
		},
	}
	key, ok := reviewPRKey(job)
	if !ok {
		t.Fatal("reviewPRKey reported no key for a Job that carries the coordinates")
	}
	if key != "acme/boop#7" {
		t.Errorf("the deferral key = %q, want acme/boop#7", key)
	}

	// A Job with no annotations (the retrospective Job deliberately
	// has none) reports no key.
	noAnnotations := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{
		Labels: map[string]string{"app": "boop", "pr-number": "7"},
	}}
	if _, ok := reviewPRKey(noAnnotations); ok {
		t.Error("reviewPRKey reported a key for a Job with no coordinates")
	}
}
