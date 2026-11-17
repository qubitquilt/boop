package store

import (
	"context"
	"errors"
	"testing"
)

// BOOP-538: the profile schema and one profile.
//
// The credential questions are open, so the one profile reproduces
// today's behaviour exactly. A test that asserts anything else would
// be asserting a decision nobody has taken.
func TestBOOP538_TheProfileSchemaCarriesOneProfile(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	profiles, err := s.ListProfiles(ctx)
	if err != nil {
		t.Fatalf("list profiles: %v", err)
	}
	if len(profiles) != 1 {
		t.Fatalf("profiles = %d, want exactly 1: %+v", len(profiles), profiles)
	}
	review := profiles[0]
	if review.Name != ProfileReview {
		t.Fatalf("the only profile is %q, want %q", review.Name, ProfileReview)
	}
	// Today's behaviour: the full-scope installation token, the whole
	// installation as the scope, and the standard deadline.
	if review.TokenPermissions != "full" || review.RepositoryScope != "full" {
		t.Fatalf("the review profile narrows the token: %+v", review)
	}
	if review.Engine != EngineOpencode {
		t.Fatalf("engine = %q, want %q", review.Engine, EngineOpencode)
	}
	if review.JobDeadlineSeconds != 0 {
		t.Fatalf("job_deadline_seconds = %d, want 0 (the receiver's own deadline)", review.JobDeadlineSeconds)
	}
	if review.ResourceClass != ResourceClassStandard {
		t.Fatalf("resource_class = %q, want %q", review.ResourceClass, ResourceClassStandard)
	}

	got, err := s.GetProfile(ctx, ProfileReview)
	if err != nil {
		t.Fatalf("get the review profile: %v", err)
	}
	if got.Name != ProfileReview || got.Engine != EngineOpencode {
		t.Fatalf("profile = %+v", got)
	}

	// An unknown profile is refused, not answered with the default.
	if _, err := s.GetProfile(ctx, "coding-foreman"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("unknown profile = %v, want ErrUnknownProfile", err)
	}
	if _, err := s.GetProfile(ctx, ""); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("empty profile name = %v, want ErrUnknownProfile", err)
	}
}
