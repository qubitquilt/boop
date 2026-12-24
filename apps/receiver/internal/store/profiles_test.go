package store

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

// BOOP-538 + BOOP-564 + BOOP-565: the profile schema carries the
// review profile and the review-autofix profile, and the permission
// sets are data on the rows, not constants in the receiver.
func TestBOOP538_TheProfileSchemaCarriesTheTokenBoundary(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	profiles, err := s.ListProfiles(ctx)
	if err != nil {
		t.Fatalf("list profiles: %v", err)
	}
	if len(profiles) != 7 {
		t.Fatalf("profiles = %d, want exactly 7: %+v", len(profiles), profiles)
	}

	byName := map[string]Profile{}
	for _, p := range profiles {
		byName[p.Name] = p
	}

	review, ok := byName[ProfileReview]
	if !ok {
		t.Fatalf("no review profile: %+v", profiles)
	}
	// The review profile cannot push: contents: read. Assert the
	// complete map so a dropped permission fails this test.
	wantReview := map[string]string{
		"contents":      "read",
		"metadata":      "read",
		"issues":        "write",
		"pull_requests": "write",
	}
	if fmt.Sprint(review.TokenPermissions) != fmt.Sprint(wantReview) {
		t.Fatalf("the review permission set = %v, want exactly %v", review.TokenPermissions, wantReview)
	}
	if got := review.RepositoryScope; got != "repo" {
		t.Fatalf("the review profile repository scope = %q, want repo", got)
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

	autofix, ok := byName[ProfileReviewAutofix]
	if !ok {
		t.Fatalf("no review-autofix profile: %+v", profiles)
	}
	// The autofix profile can push (to the branch the run is given,
	// and to nothing else — that bound is the runner's), and carries
	// exactly the review profile's remaining set: contents: write
	// instead of contents: read, and nothing more. Assert the complete
	// map so a dropped permission fails this test.
	wantAutofix := map[string]string{
		"contents":      "write",
		"metadata":      "read",
		"issues":        "write",
		"pull_requests": "write",
	}
	if fmt.Sprint(autofix.TokenPermissions) != fmt.Sprint(wantAutofix) {
		t.Fatalf("the review-autofix permission set = %v, want exactly %v", autofix.TokenPermissions, wantAutofix)
	}
	if autofix.RepositoryScope != "repo" {
		t.Fatalf("the review-autofix profile repository scope = %q, want repo", autofix.RepositoryScope)
	}

	triage, ok := byName[ProfileTriage]
	if !ok {
		t.Fatalf("no triage profile: %+v", profiles)
	}
	wantTriage := map[string]string{
		"contents": "read",
		"metadata": "read",
		"issues":   "write",
	}
	if fmt.Sprint(triage.TokenPermissions) != fmt.Sprint(wantTriage) {
		t.Fatalf("the triage permission set = %v, want exactly %v", triage.TokenPermissions, wantTriage)
	}
	if triage.RepositoryScope != "repo" {
		t.Fatalf("the triage profile repository scope = %q, want repo", triage.RepositoryScope)
	}
	if triage.Engine != EngineOpencode {
		t.Fatalf("triage engine = %q, want %q", triage.Engine, EngineOpencode)
	}
	if triage.JobDeadlineSeconds != 600 {
		t.Fatalf("triage job_deadline_seconds = %d, want 600", triage.JobDeadlineSeconds)
	}
	if triage.ResourceClass != ResourceClassLight {
		t.Fatalf("triage resource_class = %q, want %q", triage.ResourceClass, ResourceClassLight)
	}
	if !triage.HasDispatchScope() {
		t.Fatalf("triage profile expected workflow:dispatch scope, got enabled_tools=%v", triage.EnabledTools)
	}

	planning, ok := byName[ProfilePlanning]
	if !ok {
		t.Fatalf("no planning profile: %+v", profiles)
	}
	wantPlanning := map[string]string{
		"contents": "read",
		"metadata": "read",
		"issues":   "read",
	}
	if fmt.Sprint(planning.TokenPermissions) != fmt.Sprint(wantPlanning) {
		t.Fatalf("the planning permission set = %v, want exactly %v", planning.TokenPermissions, wantPlanning)
	}
	if planning.RepositoryScope != "repo" {
		t.Fatalf("the planning profile repository scope = %q, want repo", planning.RepositoryScope)
	}
	if planning.Engine != EngineOpencode {
		t.Fatalf("planning engine = %q, want %q", planning.Engine, EngineOpencode)
	}
	if planning.JobDeadlineSeconds != 900 {
		t.Fatalf("planning job_deadline_seconds = %d, want 900", planning.JobDeadlineSeconds)
	}
	if planning.ResourceClass != ResourceClassLight {
		t.Fatalf("planning resource_class = %q, want %q", planning.ResourceClass, ResourceClassLight)
	}
	if !planning.HasDispatchScope() {
		t.Fatalf("planning profile expected workflow:dispatch scope, got enabled_tools=%v", planning.EnabledTools)
	}

	// BOOP-573 (#1083): the coding profile narrows from the existing
	// App ceiling exactly as review-autofix does, on the standard
	// class with a deadline inside the 3300s token TTL, and holds no
	// dispatch scope.
	coding, ok := byName[ProfileCoding]
	if !ok {
		t.Fatalf("no coding profile: %+v", profiles)
	}
	wantCoding := map[string]string{
		"contents":       "write",
		"metadata":       "read",
		"issues":         "write",
		"pull_requests":  "write",
	}
	if fmt.Sprint(coding.TokenPermissions) != fmt.Sprint(wantCoding) {
		t.Fatalf("the coding permission set = %v, want exactly %v", coding.TokenPermissions, wantCoding)
	}
	if coding.RepositoryScope != "repo" {
		t.Fatalf("the coding profile repository scope = %q, want repo", coding.RepositoryScope)
	}
	if coding.Engine != EngineOpencode {
		t.Fatalf("coding engine = %q, want %q", coding.Engine, EngineOpencode)
	}
	if coding.JobDeadlineSeconds != 1800 || coding.JobDeadlineSeconds > 3300 {
		t.Fatalf("coding job_deadline_seconds = %d, want 1800 (within the 3300s token TTL)", coding.JobDeadlineSeconds)
	}
	if coding.ResourceClass != ResourceClassStandard {
		t.Fatalf("coding resource_class = %q, want %q", coding.ResourceClass, ResourceClassStandard)
	}
	if coding.HasDispatchScope() {
		t.Fatalf("coding profile must not hold workflow:dispatch scope, got enabled_tools=%v", coding.EnabledTools)
	}

	// BOOP-574 (#1084): the coding-foreman profile narrows to the
	// merge-capable set the trust envelope decides (contents and
	// pull_requests write), holds workflow:dispatch scope so it can
	// dispatch coders, and stays inside the 3300s token TTL.
	foreman, ok := byName[ProfileCodingForeman]
	if !ok {
		t.Fatalf("no coding-foreman profile: %+v", profiles)
	}
	wantForeman := map[string]string{
		"contents":      "write",
		"pull_requests": "write",
	}
	if fmt.Sprint(foreman.TokenPermissions) != fmt.Sprint(wantForeman) {
		t.Fatalf("the coding-foreman permission set = %v, want exactly %v", foreman.TokenPermissions, wantForeman)
	}
	if foreman.RepositoryScope != "repo" {
		t.Fatalf("the coding-foreman profile repository scope = %q, want repo", foreman.RepositoryScope)
	}
	if foreman.Engine != EngineOpencode {
		t.Fatalf("coding-foreman engine = %q, want %q", foreman.Engine, EngineOpencode)
	}
	if foreman.JobDeadlineSeconds != 1800 || foreman.JobDeadlineSeconds > 3300 {
		t.Fatalf("coding-foreman job_deadline_seconds = %d, want 1800 (within the 3300s token TTL)", foreman.JobDeadlineSeconds)
	}
	if foreman.ResourceClass != ResourceClassStandard {
		t.Fatalf("coding-foreman resource_class = %q, want %q", foreman.ResourceClass, ResourceClassStandard)
	}
	if !foreman.HasDispatchScope() {
		t.Fatalf("coding-foreman profile expected workflow:dispatch scope, got enabled_tools=%v", foreman.EnabledTools)
	}

	got, err := s.GetProfile(ctx, ProfileReview)
	if err != nil {
		t.Fatalf("get the review profile: %v", err)
	}
	if got.Name != ProfileReview || got.Engine != EngineOpencode {
		t.Fatalf("profile = %+v", got)
	}

	got, err = s.GetProfile(ctx, ProfileReviewAutofix)
	if err != nil {
		t.Fatalf("get the review-autofix profile: %v", err)
	}
	if got.Name != ProfileReviewAutofix || got.TokenPermissions["contents"] != "write" {
		t.Fatalf("review-autofix profile = %+v", got)
	}

	// An unknown profile is refused, not answered with the default.
	// (every facet is seeded since v82, so the unknown case names a
	// profile the platform does not ship.)
	if _, err := s.GetProfile(ctx, "no-such-profile"); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("unknown profile = %v, want ErrUnknownProfile", err)
	}
	if _, err := s.GetProfile(ctx, ""); !errors.Is(err, ErrUnknownProfile) {
		t.Fatalf("empty profile name = %v, want ErrUnknownProfile", err)
	}
}
