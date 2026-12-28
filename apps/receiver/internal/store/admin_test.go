package store

// BOOP-32 store-level tests (2026 wave review FU-5): the
// Platform* aggregations' edge branches — keyset pagination
// past page 1, sortRows comparators incl. ties, audit
// filters' failure modes, and the config-override audit
// action — pinned directly against the store.

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func newAdminStore(t *testing.T) *Store {
	t.Helper()
	return newTestStore(t)
}

// seedAdminStore builds 5 tenants (acme0..acme4). acme0 gets
// 4 runs, acme1 3, ... acme3 1, acme4 0; all succeeded, so
// the KPI test pins success_rate = 1 and an untouched error
// budget. Three audit writes per tenant give the global
// audit list 15 rows with decreasing timestamps.
func seedAdminStore(t *testing.T, s *Store, ctx context.Context) {
	t.Helper()
	// Anchor the runs backwards from a single captured
	// instant: clamping forward to midnight+1min (the old
	// anchor) dates the runs a few minutes into the future
	// when the suite starts right after 00:00 UTC, and the
	// PlatformByTenant window is capped at `now`, so the
	// board came up short (seen 2026-10-06 00:01 UTC in the
	// receiver -race CI). Backward stamps are <= now at any
	// hour and the [-2h, now] window is not day-scoped.
	anchor := time.Now().UTC()
	for i := 0; i < 5; i++ {
		id := fmt.Sprintf("acme%d", i)
		tenant := Tenant{
			ID: id, DisplayName: fmt.Sprintf("Acme %d", i), Plan: PlanTeam, StorageQuotaGB: 1,
		}
		if i == 0 {
			// #461: acme0 is the grandfathered tenant — the
			// solo->team migration lock at $15. The KPI and
			// billing tests pin EffectiveMonthlyPriceUSD
			// through it: with no override row anywhere,
			// ladder price and effective price coincide and
			// reverting the admin wiring would stay green.
			override := 15
			tenant.PriceOverrideUSD = &override
		}
		if _, err := s.UpsertTenant(ctx, tenant); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
		if _, err := s.UpsertTenantRepo(ctx, TenantRepo{
			TenantID: id, Owner: "acme", Name: fmt.Sprintf("repo%d", i), DefaultBranch: "main",
		}); err != nil {
			t.Fatalf("seed repo %s: %v", id, err)
		}
		for j := 0; j <= 3-i; j++ {
			run := Run{
				ID:    fmt.Sprintf("boop-%s-boop-%d-aaaaaaa", id, j),
				Owner: "acme", Repo: "boop", PRNumber: j + 1,
				CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1,
				InstallationID: 1,
				Status:         StatusSucceeded,
				StartedAt:      anchor.Add(-time.Duration(3-j) * time.Minute),
				TenantID:       id,
			}
			if _, err := s.UpsertRun(ctx, run); err != nil {
				t.Fatalf("seed run %s: %v", run.ID, err)
			}
		}
	}
	for i := 0; i < 5; i++ {
		for j := 0; j < 3; j++ {
			if _, err := s.RecordAuditEvent(ctx, AuditEvent{
				Action:     fmt.Sprintf("config.field%d.update", j+1),
				Actor:      fmt.Sprintf("github:%d", 4000+i),
				TargetID:   fmt.Sprintf("acme%d", i),
				OccurredAt: time.Now().UTC().Add(-time.Duration(i*3+j) * time.Minute),
			}); err != nil {
				t.Fatalf("seed audit: %v", err)
			}
		}
	}
}

func TestPlatformListTenants_KeysetPages(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	seedAdminStore(t, s, ctx)

	p1, err := s.PlatformListTenants(ctx, "", "", 1)
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	if len(p1.Tenants) != 1 || p1.NextCursor == "" {
		t.Fatalf("page1 = %+v cursor=%q", p1.Tenants, p1.NextCursor)
	}
	if p1.Tenants[0].RepoCount != 1 {
		t.Errorf("repo_count = %d, want 1", p1.Tenants[0].RepoCount)
	}

	// Walk the cursor to exhaustion: the union across
	// pages is exactly the 5 seeded tenants, no repeats.
	seen := map[string]bool{p1.Tenants[0].ID: true}
	total := len(p1.Tenants)
	cursor := p1.NextCursor
	pages := 1
	for cursor != "" {
		page, err := s.PlatformListTenants(ctx, "", cursor, 1)
		if err != nil {
			t.Fatalf("page walk: %v", err)
		}
		pages++
		for _, tn := range page.Tenants {
			if seen[tn.ID] {
				t.Errorf("tenant %s visited twice", tn.ID)
			}
			seen[tn.ID] = true
		}
		total += len(page.Tenants)
		cursor = page.NextCursor
		if pages > 10 {
			t.Fatal("cursor loop")
		}
	}
	if pages < 4 {
		t.Errorf("pages = %d, want 5 (one row each)", pages)
	}
	if total != 5 {
		t.Errorf("total on pages = %d, want 5", total)
	}

	// Malformed cursor fails loudly, not as an empty page.
	if _, err := s.PlatformListTenants(ctx, "", "notacursor", 10); err == nil {
		t.Error("malformed cursor accepted")
	}
}

func TestPlatformListTenants_NameFilter(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	seedAdminStore(t, s, ctx)
	page, err := s.PlatformListTenants(ctx, "Acme 3", "", 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(page.Tenants) != 1 || page.Tenants[0].ID != "acme3" {
		t.Fatalf("filtered = %+v, want acme3", page.Tenants)
	}
}

func TestPlatformListAuditEvents_KeysetAndFilters(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	_ = json.Marshal

	seedAdminStore(t, s, ctx)
	page, err := s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "", "", 500)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(page.Events) != 15 {
		t.Fatalf("events = %d, want 15", len(page.Events))
	}
	for i := 1; i < len(page.Events); i++ {
		if page.Events[i].OccurredAt.After(page.Events[i-1].OccurredAt) {
			t.Fatalf("order violated at %d: not occurred_at desc", i)
		}
	}
	if page.Events[0].TargetType != "config" {
		t.Errorf("target_type = %q, want config derived from the action prefix", page.Events[0].TargetType)
	}

	// target_type narrows to the prefix.
	page, err = s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "config", "", 500)
	if err != nil {
		t.Fatalf("target_type list: %v", err)
	}
	if len(page.Events) != 15 || page.Events[0].Action != "config.field1.update" {
		t.Fatalf("target_type filter = %+v", page.Events[0])
	}

	// Unknown target_type / malformed cursor fail closed.
	if _, err := s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "galaxy", "", 500); err == nil {
		t.Error("unknown target_type accepted")
	}
	if _, err := s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "", "bogus", 10); err == nil {
		t.Error("malformed cursor accepted")
	}

	// Keyset: limit=4 → 4 rows + cursor; page 2 head is
	// older than page 1 tail.
	page1, err := s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "", "", 4)
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	if len(page1.Events) != 4 || page1.NextCursor == "" {
		t.Fatalf("page1 = %d rows, cursor=%q", len(page1.Events), page1.NextCursor)
	}
	page2, err := s.PlatformListAuditEvents(ctx, ListAuditEventsFilter{}, "", page1.NextCursor, 4)
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	if len(page2.Events) == 0 || !page2.Events[0].OccurredAt.Before(page1.Events[len(page1.Events)-1].OccurredAt) {
		t.Fatalf("page2 head = %+v, want strictly older than page1 tail", page2.Events[0])
	}
}

func TestPlatformByTenant_SortsAndBounds(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	seedAdminStore(t, s, ctx)
	now := time.Now().UTC() // window from -2h..now covers the seeded runs
	rows, err := s.PlatformByTenant(ctx, now.Add(-2*time.Hour), now, ByTenantSortRuns)
	if err != nil {
		t.Fatalf("by-tenant: %v", err)
	}
	if len(rows) != 5 {
		t.Fatalf("rows = %d, want 5 (every tenant on the board)", len(rows))
	}
	if rows[0].TenantID != "acme0" || rows[0].Runs != 4 {
		t.Errorf("head = %+v, want acme0 with 4 runs", rows[0])
	}
	if rows[4].Runs != 0 {
		t.Errorf("tail = %+v, want a 0-run tenant", rows[4])
	}
	// Ties: tenants with equal run counts keep the board
	// total at 5 for every sort key (order among ties is
	// unspecified).
	for _, key := range []PlatformByTenantSort{ByTenantSortCost, ByTenantSortErrors} {
		board, err := s.PlatformByTenant(ctx, now.Add(-2*time.Hour), now, key)
		if err != nil {
			t.Fatalf("%s sort: %v", key, err)
		}
		if len(board) != 5 {
			t.Errorf("%s sort rows = %d, want 5", key, len(board))
		}
	}
	// Invalid sort rejected.
	if _, err := s.PlatformByTenant(ctx, now.Add(-2*time.Hour), now, "planets"); err == nil {
		t.Error("invalid sort accepted")
	}
}

// TestSortRows comparators pin all three keys descending,
// including stable handling of ties.
func TestSortRows_Comparators(t *testing.T) {
	base := func() []PlatformTenantRollup {
		return []PlatformTenantRollup{
			{TenantID: "a", Runs: 9, Cost: 3.5, Errors: 1},
			{TenantID: "b", Runs: 4, Cost: 9.0, Errors: 7},
			{TenantID: "c", Runs: 4, Cost: 9.0, Errors: 2},
		}
	}
	rows := base()
	sortRows(rows, ByTenantSortRuns)
	if rows[0].TenantID != "a" || rows[0].Runs != 9 {
		t.Errorf("runs sort head = %+v", rows[0])
	}
	rows = base()
	sortRows(rows, ByTenantSortCost)
	if rows[0].TenantID != "b" && rows[0].TenantID != "c" {
		t.Errorf("cost sort head = %+v, want b or c", rows[0])
	}
	// Ties among equal keys keep both rows.
	if rows[1].Cost != rows[0].Cost {
		t.Errorf("cost tie broken away from the pair")
	}
	rows = base()
	sortRows(rows, ByTenantSortErrors)
	if rows[0].TenantID != "b" {
		t.Errorf("errors sort head = %+v, want b", rows[0])
	}
}

func TestPlatformKPIs_NumbersSumFromSeed(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	seedAdminStore(t, s, ctx)
	kpis, err := s.PlatformKPIs(ctx)
	if err != nil {
		t.Fatalf("kpis: %v", err)
	}
	// 5 active team tenants: 4 at the $100 ladder price plus
	// acme0 grandfathered at $15 (#461) = $415. The 15 is the
	// pin: MRR must come from EffectiveMonthlyPriceUSD, not
	// the ladder price alone.
	if kpis.ActiveTenants != 5 || kpis.MRR != 415 {
		t.Errorf("kpis = %+v, want 5 active / 415 mrr", kpis)
	}
	if kpis.RunsToday == 0 {
		t.Errorf("runs_today = 0, want the seeded runs (started within the last hour = today)")
	}
	// All seeded runs succeeded: rate 1, budget untouched.
	if kpis.SuccessRate != 1 {
		t.Errorf("success_rate = %v, want 1", kpis.SuccessRate)
	}
	if kpis.ErrorBudgetPct != 100 {
		t.Errorf("error_budget_pct = %v, want 100 (0-100 scale; untouched 95%% budget)", kpis.ErrorBudgetPct)
	}
}

func TestPlatformBilling_SpendAndLadder(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	seedAdminStore(t, s, ctx)
	rows, err := s.PlatformBilling(ctx)
	if err != nil {
		t.Fatalf("billing: %v", err)
	}
	if len(rows) != 5 {
		t.Fatalf("rows = %d, want 5", len(rows))
	}
	for _, row := range rows {
		// acme0 carries the #461 $15 grandfather lock; every
		// other row reads the $100 Team ladder price. If the
		// row price ever stops coming from
		// EffectiveMonthlyPriceUSD, acme0's row goes back to
		// 100 and this fails.
		wantPrice := 100
		if row.TenantID == "acme0" {
			wantPrice = 15
		}
		if row.Plan != string(PlanTeam) || row.MonthlyPriceUSD != wantPrice || row.PlanDisplayName != "Team" {
			t.Errorf("row = %+v, want team at $%d", row, wantPrice)
		}
		if row.StripeStatus != "stubbed" {
			t.Errorf("stripe status = %q, want the stub marker", row.StripeStatus)
		}
	}
}

func TestPatchTenantConfigFieldOverride_AuditedDistinctAction(t *testing.T) {
	s := newAdminStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanFree, StorageQuotaGB: 1}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.UpsertTenantConfig(ctx, DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	cfg, err := s.PatchTenantConfigFieldOverride(
		ctx, "acme", TenantConfigField("persona"),
		json.RawMessage(`{"name":"Boop","voice":"x","signature":"B"}`),
		"github:9090", "10.0.0.9", "why",
	)
	if err != nil {
		t.Fatalf("override: %v", err)
	}
	if string(cfg.Persona) == "" {
		t.Error("override did not land")
	}
	// Empty reason rejected (the audit tagged action needs
	// its reason to be attributable).
	if _, err := s.PatchTenantConfigFieldOverride(
		ctx, "acme", TenantConfigField("persona"), json.RawMessage(`{}`),
		"github:9090", "10.0.0.9", "",
	); err == nil {
		t.Error("empty override_reason accepted")
	}

	// The override audit row is distinct from the
	// tenant-side config.<field>.update; the reason rides
	// the details blob.
	if _, err := s.PatchTenantConfigField(ctx, "acme", TenantConfigField("persona"), json.RawMessage(`{"name":"Boop","voice":"tenant","signature":"B"}`), "github:4242", "10.0.0.1"); err != nil {
		t.Fatalf("tenant patch: %v", err)
	}
	events, err := s.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	actions := map[string][]string{}
	for _, ev := range events {
		var d map[string]any
		_ = json.Unmarshal([]byte(ev.Details), &d)
		if why, ok := d["override_reason"]; ok {
			actions[ev.Action] = append(actions[ev.Action], fmt.Sprintf("%v", why))
		}
	}
	if got, ok := actions["admin.config.persona.override"]; !ok || len(got) != 1 || got[0] != "why" {
		t.Errorf("override audit details = %v, want the reason on the admin action", actions)
	}
	if _, seen := actions["config.persona.update"]; seen {
		t.Errorf("tenant-side update must not carry override_reason")
	}
}
