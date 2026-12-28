package webhook

// #464: the billing-mode submit gates. Platform mode stops
// hard at the bundled allowance; Free without a BYOK
// substrate is refused; BYOK mode is never allowance-gated.

import (
	"context"
	"testing"
	"time"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func seedBillingTenant(t *testing.T, st *store.Store, slug string, installID int64, plan store.TenantPlan, mode store.BillingMode, keyEnc []byte) {
	t.Helper()
	id := installID
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID:               slug,
		DisplayName:      slug,
		GitHubAppID:      &id,
		WebhookSecretEnc: []byte("test-secret"),
		Plan:             plan,
		BillingMode:      mode,
		OpenRouterAPIKeyEnc: keyEnc,
	}); err != nil {
		t.Fatalf("seed billing tenant: %v", err)
	}
}

func TestPlatformBudgetExhaustedRefusedAtSubmit(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBillingTenant(t, st, "teamco", 22345, store.PlanTeam, store.BillingModePlatform, nil)

	now := time.Now().UTC()
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	runID := "boop-teamco-app-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: runID, Owner: "teamco", Repo: "app", PRNumber: 7,
		CommitSHA: "0000000", BaseRef: "main", ReviewNumber: 1,
		Status: store.StatusSucceeded, TenantID: "teamco",
		StartedAt: monthStart.Add(time.Hour), CreatedAt: monthStart, UpdatedAt: monthStart,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := st.RecordTelemetry(ctx, store.Telemetry{RunID: runID, Model: "test/model", CostUSD: 60}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}

	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "d-budget", owner: "teamco", repo: "app", number: 8,
		headSHA: "bbbbbbb", baseRef: "main", installationID: 22345, verifiedTenantID: "teamco",
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	// Team's allowance is $50; $60 spent this month hard-stops.
	if res.Outcome != outcomeRefused || res.ResetReason != "platform_budget_exhausted" {
		t.Fatalf("got (%v, %q), want (refused, platform_budget_exhausted)", res.Outcome, res.ResetReason)
	}
	if enq.len() != 0 {
		t.Fatalf("expected 0 enqueues, got %d", enq.len())
	}
}

func TestFreeTierWithoutBYOKRefusedAtSubmit(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedBillingTenant(t, st, "ossorg", 32345, store.PlanFree, store.BillingModeBYOK, nil)

	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery: "d-free-nobyok", owner: "ossorg", repo: "public", number: 1,
		headSHA: "aaaaaaa", baseRef: "main", installationID: 32345, verifiedTenantID: "ossorg",
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Outcome != outcomeRefused || res.ResetReason != "free_tier_byok_required" {
		t.Fatalf("got (%v, %q), want (refused, free_tier_byok_required)", res.Outcome, res.ResetReason)
	}
	if enq.len() != 0 {
		t.Fatalf("expected 0 enqueues, got %d", enq.len())
	}
}
