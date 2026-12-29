package webhook

// #462: the Free plan is public-only. Onboarding stamps it
// only when every installed repo is public; the submit gate
// refuses private-repo deliveries for Free tenants.

import (
	"context"
	"testing"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestFreeEligible(t *testing.T) {
	cases := []struct {
		name  string
		repos []installationRepo
		want  bool
	}{
		{"no repos proves nothing", nil, false},
		{"one public repo", []installationRepo{{Owner: "o", Name: "r"}}, true},
		{"many public repos", []installationRepo{{Owner: "o", Name: "a"}, {Owner: "o", Name: "b"}}, true},
		{"one private repo", []installationRepo{{Owner: "o", Name: "a", Private: true}}, false},
		{"mixed visibility", []installationRepo{{Owner: "o", Name: "a"}, {Owner: "o", Name: "b", Private: true}}, false},
	}
	for _, tc := range cases {
		if got := freeEligible(tc.repos); got != tc.want {
			t.Errorf("%s: freeEligible = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestFreeTierPrivateRepoRefusedAtSubmit(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	id := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:               "ossorg",
		DisplayName:      "ossorg",
		GitHubAppID:      &id,
		WebhookSecretEnc: []byte("test-secret"),
		Plan:             store.PlanFree,
	}); err != nil {
		t.Fatalf("seed free tenant: %v", err)
	}
	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "d-free-private", owner: "ossorg", repo: "secret", number: 1,
		headSHA: "aaaaaaa", baseRef: "main", installationID: 12345, verifiedTenantID: "ossorg",
		repoVisibility: repoVisibilityPrivate,
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Outcome != outcomeRefused || res.ResetReason != "free_tier_private_repo" {
		t.Fatalf("got (%v, %q), want (refused, free_tier_private_repo)", res.Outcome, res.ResetReason)
	}
	if enq.len() != 0 {
		t.Fatalf("expected 0 enqueues, got %d", enq.len())
	}
}

// The on-demand path fetches the pull request before it
// submits, so it marks the args requireRepoVisibility: a
// fetch that carried no visibility answer must fail closed
// (rate-limited unverified), never read as a public repo.
func TestFreeTierUnknownVisibilityFailsClosedWhenRequired(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBillingTenant(t, st, "ossorg", 12346, store.PlanFree, store.BillingModeBYOK, []byte("test-byok-key"))
	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "d-free-unknown", owner: "ossorg", repo: "secret", number: 1,
		headSHA: "aaaaaaa", baseRef: "main", installationID: 12346, verifiedTenantID: "ossorg",
		// repoVisibility left at its zero value: unknown.
		requireRepoVisibility: true,
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Outcome != outcomeRateLimited || res.ResetReason != "repo_visibility_unverified" {
		t.Fatalf("got (%v, %q), want (rate limited, repo_visibility_unverified)", res.Outcome, res.ResetReason)
	}
	if enq.len() != 0 {
		t.Fatalf("expected 0 enqueues, got %d", enq.len())
	}
}

// The same fetch-shaped args with a public answer submit
// normally: the requirement is proof of visibility, not a
// block on the on-demand path.
func TestFreeTierPublicVisibilityRequiredSubmits(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBillingTenant(t, st, "ossorg", 12347, store.PlanFree, store.BillingModeBYOK, []byte("test-byok-key"))
	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)

	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "d-free-public", owner: "ossorg", repo: "public", number: 1,
		headSHA: "aaaaaaa", baseRef: "main", installationID: 12347, verifiedTenantID: "ossorg",
		repoVisibility:        repoVisibilityPublic,
		requireRepoVisibility: true,
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("got (%v, %q, %q), want accepted", res.Outcome, res.ResetReason, res.Detail)
	}
	if enq.len() != 1 {
		t.Fatalf("expected 1 enqueue, got %d", enq.len())
	}
}
