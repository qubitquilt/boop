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
		repoPrivate: true,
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
