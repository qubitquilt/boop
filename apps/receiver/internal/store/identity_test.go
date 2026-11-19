package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"time"
)

// The run identity (BOOP-522).
//
// The identity is the contract every path depends on: the K8s Job
// name, the runs table's primary key and the URL path segment in
// every runner POST are one string. These tests pin the parts of it
// that would break the product if they changed.

func TestBOOP522_TheNameCarriesTheFacetAndADigest(t *testing.T) {
	id := JobIdentity{
		TenantID:   "acme",
		Facet:      ProfileReview,
		Owner:      "qubitquilt",
		Repo:       "boop",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "513",
		SHA:        "f0674163ec69aefa32f4f0e85778bea42fd4df67",
	}
	name := BuildJobName(id)

	// boop-{facet}-{owner[:10]}-{repo[:10]}-{d10}
	parts := strings.Split(name, "-")
	if len(parts) != 5 {
		t.Fatalf("name = %q, want five dash-separated parts", name)
	}
	if parts[0] != "boop" {
		t.Errorf("prefix = %q, want boop", parts[0])
	}
	if parts[1] != ProfileReview {
		t.Errorf("facet = %q, want %q", parts[1], ProfileReview)
	}
	if parts[2] != "qubitquilt" {
		t.Errorf("owner = %q, want qubitquilt", parts[2])
	}
	if parts[3] != "boop" {
		t.Errorf("repo = %q, want boop", parts[3])
	}
	if len(parts[4]) != 10 {
		t.Errorf("digest = %q, want ten characters", parts[4])
	}
	// The digest is the identity's: the same coordinate, the same
	// name, every time. The receiver recomputes it on a redelivery
	// to find the run it would otherwise duplicate.
	if again := BuildJobName(id); again != name {
		t.Errorf("name = %q on the second build, want %q", again, name)
	}
}

// The length budget is what the Kubernetes Job name cap makes
// non-negotiable: a name over 63 characters is rejected by the Job
// create with a 422, and the review never runs.
func TestBOOP522_TheNameFitsTheJobNameCap(t *testing.T) {
	const cap = 63
	for _, facet := range Facets {
		// The longest owner and repo a GitHub name can be: the
		// budget must hold for the length that exists, not for a
		// typical one.
		id := JobIdentity{
			TenantID:   "a-tenant-with-a-long-name",
			Facet:      facet,
			Owner:      strings.Repeat("o", 39),
			Repo:       strings.Repeat("r", 100),
			AnchorType: string(AnchorTypePR),
			AnchorRef:  "12345",
			SHA:        "f0674163ec69aefa32f4f0e85778bea42fd4df67",
		}
		name := BuildJobName(id)
		if len(name) != 38+len(facet) {
			t.Errorf("name = %q (%d characters), want %d", name, len(name), 38+len(facet))
		}
		if len(name) > cap {
			t.Errorf("the %q facet's name is %d characters, over the %d character Job name cap", facet, len(name), cap)
		}
	}
	// A short owner and repo make a shorter name, never a longer
	// one.
	short := BuildJobName(JobIdentity{
		Facet:      ProfileReview,
		Owner:      "a",
		Repo:       "b",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "1",
		SHA:        "aaaaaaa",
	})
	if len(short) != 38+len(ProfileReview)-18 {
		t.Errorf("the short name is %d characters, want %d", len(short), 38+len(ProfileReview)-18)
	}
}

// Two repositories whose names truncate to the same ten characters
// are two repositories, and their runs must not share a Job name.
//
// The fixture has to share the visible prefix, or the ids differ for
// the wrong reason: two names that differ inside the first ten
// characters are two different visible names, and the digest is never
// asked to tell them apart.
func TestBOOP522_TwoReposThatTruncateAlikeGetDifferentIds(t *testing.T) {
	base := JobIdentity{
		TenantID:   "acme",
		Facet:      ProfileReview,
		Owner:      "qubitquilt",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "7",
		SHA:        "aaaaaaa",
	}
	first := base
	first.Repo = "boop-pr-1234567890-alpha"
	second := base
	second.Repo = "boop-pr-1234567890-beta"

	// The visible part truncates to the same ten characters, so only
	// the digest can tell the two runs apart.
	if visible(first) != visible(second) {
		t.Fatalf("the test does not exercise the truncation: %q and %q", visible(first), visible(second))
	}
	if BuildJobName(first) == BuildJobName(second) {
		t.Errorf("two repositories that truncate alike share the id %q", BuildJobName(first))
	}
}

// Two tenants on one GitHub org reviewing the same pull request and
// the same head SHA are two runs.
func TestBOOP522_TwoTenantsGetDifferentIds(t *testing.T) {
	base := JobIdentity{
		Facet:      ProfileReview,
		Owner:      "qubitquilt",
		Repo:       "boop",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "7",
		SHA:        "aaaaaaa",
	}
	first := base
	first.TenantID = "acme"
	second := base
	second.TenantID = "globex"

	if BuildJobName(first) == BuildJobName(second) {
		t.Errorf("two tenants share the id %q", BuildJobName(first))
	}
}

// Two runs of the same head SHA are two runs, and the attempt number
// is what tells them apart.
func TestBOOP522_TwoAttemptsGetDifferentIds(t *testing.T) {
	base := JobIdentity{
		TenantID:   "acme",
		Facet:      ProfileReview,
		Owner:      "qubitquilt",
		Repo:       "boop",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "7",
		SHA:        "aaaaaaa",
	}
	first := base
	second := base
	second.Attempt = 1

	if BuildJobName(first) == BuildJobName(second) {
		t.Errorf("two attempts share the id %q", BuildJobName(first))
	}
}

// A review and a coding run on one head SHA are two runs, and the
// facet is what tells them apart.
func TestBOOP522_TwoFacetsGetDifferentIds(t *testing.T) {
	base := JobIdentity{
		TenantID:   "acme",
		Owner:      "qubitquilt",
		Repo:       "boop",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "7",
		SHA:        "aaaaaaa",
	}
	first := base
	first.Facet = ProfileReview
	second := base
	second.Facet = ProfileCoding

	if BuildJobName(first) == BuildJobName(second) {
		t.Errorf("two facets share the id %q", BuildJobName(first))
	}
}

// The pull request leaves the visible part of the name and rides the
// digest instead: two pull requests on one repository are two runs,
// and the name's length does not grow with the pull request number.
func TestBOOP522_TheAnchorRidesTheDigest(t *testing.T) {
	base := JobIdentity{
		TenantID: "acme",
		Facet:    ProfileReview,
		Owner:    "qubitquilt",
		Repo:     "boop",
		SHA:      "aaaaaaa",
	}
	first := base
	first.AnchorRef = "7"
	second := base
	second.AnchorRef = "8"

	if BuildJobName(first) == BuildJobName(second) {
		t.Errorf("two pull requests share the id %q", BuildJobName(first))
	}
	if len(BuildJobName(first)) != len(BuildJobName(second)) {
		t.Errorf("the anchor changed the name's length: %d and %d", len(BuildJobName(first)), len(BuildJobName(second)))
	}
}

// visible is the name without its digest: the part a reader sees.
func visible(id JobIdentity) string {
	name := BuildJobName(id)
	if i := strings.LastIndex(name, "-"); i > 0 {
		return name[:i]
	}
	return name
}

// The count that produces the next attempt (BOOP-522). It counts the
// runs of a coordinate and ignores every other coordinate: another
// pull request, another repository, another tenant, another facet.
func TestBOOP522_TheCoordinateCountIgnoresOtherRuns(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()

	for _, tenant := range []string{"acme", "globex"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: tenant, DisplayName: tenant, Plan: PlanSolo}); err != nil {
			t.Fatalf("seed tenant %s: %v", tenant, err)
		}
	}

	run := func(id, tenant, owner, repo string, pr int, facet string) {
		if _, err := s.UpsertRun(ctx, Run{
			ID: id, Owner: owner, Repo: repo, PRNumber: pr,
			CommitSHA: "aaaaaaa", BaseRef: "main", Status: StatusSucceeded,
			StartedAt: now, TenantID: tenant, Facet: facet,
		}); err != nil {
			t.Fatalf("upsert %s: %v", id, err)
		}
	}

	run("boop-review-acme-boop-1-aaaaaaa", "acme", "acme", "boop", 1, ProfileReview)
	run("boop-review-acme-boop-1-aaaaaaa-r1", "acme", "acme", "boop", 1, ProfileReview)
	// Another pull request, another repository, another tenant and
	// another facet: none of them is this coordinate.
	run("boop-review-acme-boop-2-aaaaaaa", "acme", "acme", "boop", 2, ProfileReview)
	run("boop-review-globex-boop-1-aaaaaaa", "globex", "acme", "boop", 1, ProfileReview)
	run("boop-review-acme-boop-1-aaaaaaa-c", "acme", "acme", "boop", 1, ProfileCoding)

	got, err := s.CountRunsForCoordinate(ctx, "acme", "acme", "boop", 1, ProfileReview)
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if got != 2 {
		t.Errorf("count = %d, want 2 (the two runs of this coordinate)", got)
	}

	// A coordinate with no runs counts zero, and a legacy row (no
	// tenant) counts against the empty tenant.
	got, err = s.CountRunsForCoordinate(ctx, "acme", "acme", "boop", 99, ProfileReview)
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if got != 0 {
		t.Errorf("count = %d, want 0 (a coordinate with no runs)", got)
	}
	run("boop-legacy-boop-1-aaaaaaa", "", "acme", "boop", 1, ProfileReview)
	got, err = s.CountRunsForCoordinate(ctx, "", "acme", "boop", 1, ProfileReview)
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if got != 1 {
		t.Errorf("count = %d, want 1 (the legacy row has no tenant)", got)
	}
}

// The identity's length budget is a function of the facet alone, so
// the longest facet decides it. The test states the number so a
// change to the facet list cannot pass unnoticed.
func TestBOOP522_TheBudgetHoldsForEveryFacet(t *testing.T) {
	longest := 0
	for _, facet := range Facets {
		if len(facet) > longest {
			longest = len(facet)
		}
	}
	// The two longest facets are the review-autofix profile (BOOP-565)
	// and the coding foreman (BOOP-574). Both are fourteen
	// characters, so the longest name is 52: eleven under the 63
	// character Job name cap, which is what the budget is for.
	if longest != 14 {
		t.Errorf("the longest facet is %d characters, want 14", longest)
	}
	for _, facet := range []string{ProfileReviewAutofix, ProfileCodingForeman} {
		if len(facet) != 14 {
			t.Errorf("the facet %q is %d characters, want 14", facet, len(facet))
		}
	}
	if got := 38 + longest; got != 52 {
		t.Errorf("the longest name is %d characters, want 52", got)
	}
	if len(Facets) != 7 {
		t.Errorf("the platform ships %d facets, want 7: %v", len(Facets), Facets)
	}
	for _, facet := range Facets {
		if strings.ContainsAny(facet, "ABCDEFGHIJKLMNOPQRSTUVWXYZ_.") {
			t.Errorf("the facet %q is not a DNS-1123 token", facet)
		}
	}
}

// BOOP-559: both halves of the anchor ride the digest. A review of a
// SHA on a pull request and a planning run of the same SHA on a ticket
// are two runs; changing either half of the anchor changes the id.
func TestBOOP559_AnchorTypeAndRefAreBothInTheHash(t *testing.T) {
	base := JobIdentity{
		TenantID: "acme",
		Facet:    ProfileReview,
		Owner:    "qubitquilt",
		Repo:     "boop",
		SHA:      "f0674163ec69aefa32f4f0e85778bea42fd4df67",
	}
	review := base
	review.AnchorType = string(AnchorTypePR)
	review.AnchorRef = "42"
	planning := base
	planning.AnchorType = string(AnchorTypeTicket)
	planning.AnchorRef = "42"
	otherTicket := base
	otherTicket.AnchorType = string(AnchorTypeTicket)
	otherTicket.AnchorRef = "43"

	if BuildJobName(review) == BuildJobName(planning) {
		t.Errorf("a PR review and a ticket plan of the same SHA share the id %q", BuildJobName(review))
	}
	if BuildJobName(planning) == BuildJobName(otherTicket) {
		t.Errorf("two different tickets of the same SHA share the id %q", BuildJobName(planning))
	}
	// The visible part is unchanged: the anchor is digest-only, so
	// the Job name keeps its length budget.
	if len(BuildJobName(review)) != len(BuildJobName(planning)) {
		t.Errorf("the anchor changed the name's length: %d and %d", len(BuildJobName(review)), len(BuildJobName(planning)))
	}
}

// A PR run's id is unchanged by BOOP-559. Recomputing the pre-change
// digest independently (tenant|facet|owner|repo|PR|sha7|attempt) is
// the only honest way to pin this: calling Digest would only compare
// the new code with itself.
func TestBOOP559_PRAnchorKeepsTheBOOP522Digest(t *testing.T) {
	id := JobIdentity{
		TenantID:   "acme",
		Facet:      ProfileReview,
		Owner:      "qubitquilt",
		Repo:       "boop",
		AnchorType: string(AnchorTypePR),
		AnchorRef:  "42",
		SHA:        "f0674163ec69aefa32f4f0e85778bea42fd4df67",
	}
	oldInput := "acme|review|qubitquilt|boop|42|f067416|0"
	old := sha256.Sum256([]byte(oldInput))
	want := hex.EncodeToString(old[:])[:10]
	if got := id.Digest(); got != want {
		t.Errorf("PR digest = %q, want the pre-BOOP-559 %q (input %q)", got, want, oldInput)
	}
	// An empty type from a legacy caller hashes the same way.
	id.AnchorType = ""
	if got := id.Digest(); got != want {
		t.Errorf("legacy untyped PR digest = %q, want %q", got, want)
	}
}
