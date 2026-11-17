package webhook

import (
	"context"
	"errors"
	"testing"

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
	if _, err := h.resolveProfile(ctx, "coding-foreman"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("unknown profile = %v, want ErrUnknownProfile", err)
	}

	// The profile's deadline overrides the receiver's default.
	vars := boop345Vars()
	vars.Profile = store.Profile{Name: store.ProfileReview, JobDeadlineSeconds: 900}
	job, err := buildJob(vars, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != 900 {
		t.Fatalf("activeDeadlineSeconds = %v, want 900", job.Spec.ActiveDeadlineSeconds)
	}

	// A profile with no deadline keeps the receiver's default.
	vars = boop345Vars()
	vars.Profile = store.Profile{Name: store.ProfileReview}
	job, err = buildJob(vars, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds == 900 {
		t.Fatalf("activeDeadlineSeconds = %v, want the receiver's default", job.Spec.ActiveDeadlineSeconds)
	}
}
