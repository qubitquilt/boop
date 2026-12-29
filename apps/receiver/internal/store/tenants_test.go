package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// sampleTenant builds a Tenant with sensible defaults so
// each test only specifies the fields it cares about. The
// id is the slug the dashboard URL references; the test
// refers to it back through the same literal.
func sampleTenant(id, displayName string, plan TenantPlan) Tenant {
	appID := int64(12345)
	budget := 25.0
	return Tenant{
		ID:                      id,
		DisplayName:             displayName,
		Plan:                    plan,
		GitHubAppID:             &appID,
		GitHubAppClientID:       "Iv1.abc123",
		MonthlyReviewLimit:      1000,
		PriorityClass:           "boop-low",
		StorageQuotaGB:          5,
		OpenRouterMonthlyBudget: &budget,
	}
}

// sampleTenantRepo builds a TenantRepo with sensible defaults
// so each test only specifies the fields it cares about.
func sampleTenantRepo(tenantID, owner, name string) TenantRepo {
	return TenantRepo{
		TenantID:        tenantID,
		Owner:           owner,
		Name:            name,
		DefaultBranch:   "main",
		LFSEnabled:      false,
		OnboardingState: OnboardingPending,
	}
}

// BOOP-10: a fresh UpsertTenant + GetTenant round-trips
// every projected field, including the nullable ones.
// The encrypted-blob columns round-trip as
// raw []byte (BOOP-12 wraps them in a KMS envelope; this
// test pins the storage shape only).
func TestUpsertTenant_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	in := sampleTenant("acme", "Acme Corp", PlanTeam)
	in.GitHubAppClientSecretEnc = []byte("client-secret-bytes")
	in.WebhookSecretEnc = []byte("webhook-secret-bytes")
	in.OpenRouterAPIKeyEnc = []byte("openrouter-bytes")

	got, err := s.UpsertTenant(ctx, in)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if got.ID != in.ID {
		t.Errorf("id = %q, want %q", got.ID, in.ID)
	}
	if got.DisplayName != in.DisplayName {
		t.Errorf("display_name = %q, want %q", got.DisplayName, in.DisplayName)
	}
	if got.Plan != PlanTeam {
		t.Errorf("plan = %q, want %q", got.Plan, PlanTeam)
	}
	if got.GitHubAppID == nil || *got.GitHubAppID != 12345 {
		t.Errorf("github_app_id = %v, want 12345", got.GitHubAppID)
	}
	if got.GitHubAppClientID != "Iv1.abc123" {
		t.Errorf("client_id = %q", got.GitHubAppClientID)
	}
	if string(got.GitHubAppClientSecretEnc) != "client-secret-bytes" {
		t.Errorf("client_secret = %q", got.GitHubAppClientSecretEnc)
	}
	if string(got.WebhookSecretEnc) != "webhook-secret-bytes" {
		t.Errorf("webhook_secret = %q", got.WebhookSecretEnc)
	}
	if string(got.OpenRouterAPIKeyEnc) != "openrouter-bytes" {
		t.Errorf("openrouter_key = %q", got.OpenRouterAPIKeyEnc)
	}
	if got.OpenRouterMonthlyBudget == nil || *got.OpenRouterMonthlyBudget != 25.0 {
		t.Errorf("budget = %v, want 25.0", got.OpenRouterMonthlyBudget)
	}
	if got.MonthlyReviewLimit != 1000 {
		t.Errorf("monthly = %d, want 1000", got.MonthlyReviewLimit)
	}
	if got.PriorityClass != "boop-low" {
		t.Errorf("priority_class = %q", got.PriorityClass)
	}
	if got.StorageQuotaGB != 5 {
		t.Errorf("storage_quota = %d, want 5", got.StorageQuotaGB)
	}
	if got.Paused {
		t.Errorf("paused = true on fresh row")
	}
	if got.CreatedAt.IsZero() || got.UpdatedAt.IsZero() {
		t.Errorf("timestamps not set: created=%v updated=%v", got.CreatedAt, got.UpdatedAt)
	}

	// Round-trip through GetTenant.
	reread, err := s.GetTenant(ctx, in.ID)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if reread.ID != in.ID {
		t.Errorf("reread id = %q", reread.ID)
	}
}

// BOOP-10: a second UpsertTenant overwrites the mutable
// fields but leaves id and created_at untouched. The split
// mirrors UpsertRun's immutable-fields contract.
func TestUpsertTenant_UpdatePreservesImmutable(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	first := sampleTenant("acme", "Acme", PlanFree)
	firstCreated, err := s.UpsertTenant(ctx, first)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	// Sleep a beat so updated_at on the second row is
	// distinguishable from updated_at on the first.
	time.Sleep(10 * time.Millisecond)

	second := first
	second.DisplayName = "Acme Corp"
	second.Plan = PlanTeam
	// BOOP-113: even an explicit Paused: true must not move the
	// column on conflict — PauseTenant is paused's only writer.
	second.Paused = true
	got, err := s.UpsertTenant(ctx, second)
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if got.ID != first.ID {
		t.Errorf("id changed: %q -> %q", first.ID, got.ID)
	}
	if !got.CreatedAt.Equal(firstCreated.CreatedAt) {
		t.Errorf("created_at moved: %v -> %v", firstCreated.CreatedAt, got.CreatedAt)
	}
	if got.DisplayName != "Acme Corp" {
		t.Errorf("display_name = %q, want Acme Corp", got.DisplayName)
	}
	if got.Plan != PlanTeam {
		t.Errorf("plan = %q, want team", got.Plan)
	}
	if got.Paused {
		t.Errorf("paused = true after an upsert that set it, want untouched (BOOP-113: PauseTenant is the only writer)")
	}
	if !got.UpdatedAt.After(firstCreated.UpdatedAt) {
		t.Errorf("updated_at did not advance: %v -> %v", firstCreated.UpdatedAt, got.UpdatedAt)
	}
}

// BOOP-10: empty id / display_name / plan are rejected.
// The receiver's first-write path (BOOP-23 onboarding)
// sets these from operator input; we want a clean 400
// rather than a SQLite constraint violation.
func TestUpsertTenant_RejectsEmptyFields(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{DisplayName: "x", Plan: PlanFree}); err == nil {
		t.Error("empty id accepted")
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "x", Plan: PlanFree}); err == nil {
		t.Error("empty display_name accepted")
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "x", DisplayName: "x"}); err == nil {
		t.Error("empty plan accepted")
	}
}

// BOOP-10: GetTenant returns ErrUnknownTenant for a
// missing id (not a sql.ErrNoRows that the handler has to
// unwrap). The dashboard's tenant detail page uses this
// sentinel to map to 404.
func TestGetTenant_UnknownReturnsErrUnknownTenant(t *testing.T) {
	s := newTestStore(t)
	_, err := s.GetTenant(context.Background(), "no-such-tenant")
	if !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
	}
}

// BOOP-10: ListTenants returns every row in id order.
// Empty input returns an empty (non-nil) slice so callers
// can range over it without a nil check.
func TestListTenants_EmptyReturnsEmpty(t *testing.T) {
	s := newTestStore(t)
	got, err := s.ListTenants(context.Background())
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if got == nil {
		t.Error("list = nil, want empty slice")
	}
	if len(got) != 0 {
		t.Errorf("len = %d, want 0", len(got))
	}
}

func TestListTenants_OrderedByID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"acme", "bravo", "delta"} {
		if _, err := s.UpsertTenant(ctx, sampleTenant(id, id, PlanFree)); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	got, err := s.ListTenants(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("len = %d, want 3", len(got))
	}
	want := []string{"acme", "bravo", "delta"}
	for i, w := range want {
		if got[i].ID != w {
			t.Errorf("got[%d].ID = %q, want %q", i, got[i].ID, w)
		}
	}
}

// BOOP-10: PauseTenant flips the paused column and
// stamps updated_at. A missing id is a no-op (the dashboard
// can race a delete and should not surface the race as an
// error).
func TestPauseTenant_FlipsAndStamps(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	in := sampleTenant("acme", "Acme", PlanFree)
	created, err := s.UpsertTenant(ctx, in)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	time.Sleep(10 * time.Millisecond)
	if err := s.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause: %v", err)
	}
	got, err := s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if !got.Paused {
		t.Errorf("paused = false, want true")
	}
	if !got.UpdatedAt.After(created.UpdatedAt) {
		t.Errorf("updated_at did not advance: %v -> %v", created.UpdatedAt, got.UpdatedAt)
	}
	if err := s.PauseTenant(ctx, "acme", false); err != nil {
		t.Fatalf("resume: %v", err)
	}
	got, err = s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Paused {
		t.Errorf("paused = true after resume")
	}
}

func TestPauseTenant_MissingIsNoop(t *testing.T) {
	s := newTestStore(t)
	if err := s.PauseTenant(context.Background(), "missing", true); err != nil {
		t.Errorf("missing id returned err: %v", err)
	}
}

// BOOP-113: paused is writable only through PauseTenant. An
// installation webhook re-upserts the row on every
// installation.updated (GitHub delivers one whenever someone
// re-visits the App's install screen), and onboarding never
// sets the field — an unguarded `paused = excluded.paused`
// rewrote every operator pause to active, silently, with no
// audit row.
func TestUpsertTenant_DoesNotMovePaused(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// A paused tenant stays paused when an installation
	// webhook re-upserts the row (the onboarding literal
	// carries Paused unset — the Go zero value).
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := s.PauseTenant(ctx, "acme", true); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("installation.updated re-upsert: %v", err)
	}
	got, err := s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get after updated: %v", err)
	}
	if !got.Paused {
		t.Errorf("paused = false after installation.updated re-upsert, want still paused")
	}

	// ...and a genuine re-install (installation.created) does
	// not reactivate it either.
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("installation.created re-upsert: %v", err)
	}
	got, err = s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get after created: %v", err)
	}
	if !got.Paused {
		t.Errorf("paused = false after installation.created re-upsert, want still paused")
	}

	// The INSERT path keeps its explicit value: a brand-new
	// row created with Paused: true lands paused.
	in := sampleTenant("globex", "Globex", PlanFree)
	in.Paused = true
	if _, err := s.UpsertTenant(ctx, in); err != nil {
		t.Fatalf("insert paused: %v", err)
	}
	got, err = s.GetTenant(ctx, "globex")
	if err != nil {
		t.Fatalf("get inserted: %v", err)
	}
	if !got.Paused {
		t.Errorf("paused = false on insert with Paused: true, want paused")
	}
}

// BOOP-10: UpsertTenantRepo + GetTenantRepo round-trips.
// The PVC / Lease names are nullable until BOOP-14
// provisions them; the round-trip preserves both the
// empty-default and the explicit-set shapes.
func TestUpsertTenantRepo_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	in := sampleTenantRepo("acme", "alpha", "boop")
	in.PVCName = "boop-acme-alpha-boop"
	in.LeaseName = "boop-acme-alpha-boop-lock"
	in.LFSEnabled = true
	in.OnboardingState = OnboardingReady
	syncedAt := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	in.LastSyncedAt = &syncedAt
	in.LastSyncedSHA = "abc1234"

	got, err := s.UpsertTenantRepo(ctx, in)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if got.TenantID != in.TenantID || got.Owner != in.Owner || got.Name != in.Name {
		t.Errorf("key = (%q, %q, %q), want (%q, %q, %q)",
			got.TenantID, got.Owner, got.Name,
			in.TenantID, in.Owner, in.Name)
	}
	if got.PVCName != "boop-acme-alpha-boop" {
		t.Errorf("pvc = %q", got.PVCName)
	}
	if got.LeaseName != "boop-acme-alpha-boop-lock" {
		t.Errorf("lease = %q", got.LeaseName)
	}
	if !got.LFSEnabled {
		t.Errorf("lfs = false")
	}
	if got.OnboardingState != OnboardingReady {
		t.Errorf("state = %q", got.OnboardingState)
	}
	if got.LastSyncedAt == nil || !got.LastSyncedAt.Equal(syncedAt) {
		t.Errorf("last_synced_at = %v, want %v", got.LastSyncedAt, syncedAt)
	}
	if got.LastSyncedSHA != "abc1234" {
		t.Errorf("last_synced_sha = %q", got.LastSyncedSHA)
	}

	// Re-read.
	reread, err := s.GetTenantRepo(ctx, in.TenantID, in.Owner, in.Name)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if reread.PVCName != in.PVCName {
		t.Errorf("reread pvc = %q", reread.PVCName)
	}
}

// BOOP-10: UpsertTenantRepo defaults missing
// DefaultBranch and OnboardingState. The onboarding
// controller (BOOP-14) sets the explicit values; a
// webhook's first-touch call (BOOP-23) creates the row
// before the controller runs and relies on these defaults.
func TestUpsertTenantRepo_AppliesDefaults(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	in := TenantRepo{TenantID: "acme", Owner: "alpha", Name: "boop"}
	got, err := s.UpsertTenantRepo(ctx, in)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if got.DefaultBranch != "main" {
		t.Errorf("default_branch = %q, want main", got.DefaultBranch)
	}
	if got.OnboardingState != OnboardingPending {
		t.Errorf("state = %q, want pending", got.OnboardingState)
	}
}

// BOOP-394: UpsertTenantRepo's default_branch follows the
// "empty means no change" COALESCE contract the tenant credential
// columns use. A caller with no resolution available hands in ""
// and the stored value survives — a re-onboard cannot clobber the
// branch a previous onboarding recorded. A caller that resolved
// the branch (a fresh fetch or a newer payload) writes it, so a
// repo whose default branch changed updates the column together
// with the init Job env the same resolution feeds.
func TestUpsertTenantRepo_PreservesDefaultBranchOnConflict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	first := sampleTenantRepo("acme", "alpha", "boop")
	first.DefaultBranch = "develop"
	first.OnboardingState = OnboardingReady
	if _, err := s.UpsertTenantRepo(ctx, first); err != nil {
		t.Fatalf("first upsert: %v", err)
	}
	// An unresolved re-onboard hands in "" — the column keeps the
	// value the first write recorded.
	second := sampleTenantRepo("acme", "alpha", "boop")
	second.DefaultBranch = ""
	second.OnboardingState = OnboardingProvisioning
	got, err := s.UpsertTenantRepo(ctx, second)
	if err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	if got.DefaultBranch != "develop" {
		t.Errorf("default_branch after empty re-onboard = %q, want develop (unchanged)", got.DefaultBranch)
	}
	if got.OnboardingState != OnboardingProvisioning {
		t.Errorf("onboarding_state = %q, want provisioning (still follows excluded)", got.OnboardingState)
	}
	// A caller that resolved the branch writes it — the repo
	// renamed its default branch and the column follows.
	third := sampleTenantRepo("acme", "alpha", "boop")
	third.DefaultBranch = "trunk"
	if _, err := s.UpsertTenantRepo(ctx, third); err != nil {
		t.Fatalf("third upsert: %v", err)
	}
	final, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("final get: %v", err)
	}
	if final.DefaultBranch != "trunk" {
		t.Errorf("default_branch after resolved re-onboard = %q, want trunk", final.DefaultBranch)
	}
}

// BOOP-10: empty composite key fields are rejected.
// Each of (tenant_id, owner, name) is part of the natural
// key and must be present.
func TestUpsertTenantRepo_RejectsEmptyKey(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenantRepo(ctx, TenantRepo{Owner: "a", Name: "b"}); err == nil {
		t.Error("empty tenant_id accepted")
	}
	if _, err := s.UpsertTenantRepo(ctx, TenantRepo{TenantID: "a", Name: "b"}); err == nil {
		t.Error("empty owner accepted")
	}
	if _, err := s.UpsertTenantRepo(ctx, TenantRepo{TenantID: "a", Owner: "b"}); err == nil {
		t.Error("empty name accepted")
	}
}

// BOOP-10: GetTenantRepo returns ErrUnknownTenantRepo
// for a missing (tenant_id, owner, name) triple.
func TestGetTenantRepo_UnknownReturnsErrUnknownTenantRepo(t *testing.T) {
	s := newTestStore(t)
	_, err := s.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if !errors.Is(err, ErrUnknownTenantRepo) {
		t.Errorf("err = %v, want ErrUnknownTenantRepo", err)
	}
}

// BOOP-10: ListTenantRepos returns every row for the
// given tenant, ordered by (owner, name). Other tenants'
// rows are excluded.
func TestListTenantRepos_FiltersByTenantAndOrders(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"acme", "bravo"} {
		if _, err := s.UpsertTenant(ctx, sampleTenant(id, id, PlanFree)); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	repos := []TenantRepo{
		sampleTenantRepo("acme", "alpha", "boop"),
		sampleTenantRepo("acme", "alpha", "baz"),
		sampleTenantRepo("acme", "gamma", "qux"),
		sampleTenantRepo("bravo", "delta", "bar"),
	}
	for _, r := range repos {
		if _, err := s.UpsertTenantRepo(ctx, r); err != nil {
			t.Fatalf("seed %v: %v", r, err)
		}
	}
	got, err := s.ListTenantRepos(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("len = %d, want 3", len(got))
	}
	wantKeys := []struct{ o, n string }{
		{"alpha", "baz"},
		{"alpha", "boop"},
		{"gamma", "qux"},
	}
	for i, w := range wantKeys {
		if got[i].Owner != w.o || got[i].Name != w.n {
			t.Errorf("got[%d] = (%q, %q), want (%q, %q)",
				i, got[i].Owner, got[i].Name, w.o, w.n)
		}
	}
	// bravo's rows are not in the result.
	for _, r := range got {
		if r.TenantID != "acme" {
			t.Errorf("tenant_id = %q, want acme", r.TenantID)
		}
	}
}

// BOOP-10: MarkOnboardingState advances the column on
// the matching row. Empty state is rejected. A missing
// row is a silent no-op (the controller's state machine
// can race the operator deleting a row).
func TestMarkOnboardingState_Advances(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanFree)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.UpsertTenantRepo(ctx, sampleTenantRepo("acme", "alpha", "boop")); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingProvisioning); err != nil {
		t.Fatalf("mark: %v", err)
	}
	got, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.OnboardingState != OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning", got.OnboardingState)
	}
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingReady); err != nil {
		t.Fatalf("mark ready: %v", err)
	}
	got, _ = s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if got.OnboardingState != OnboardingReady {
		t.Errorf("state = %q, want ready", got.OnboardingState)
	}
}

func TestMarkOnboardingState_RejectsEmpty(t *testing.T) {
	s := newTestStore(t)
	if err := s.MarkOnboardingState(context.Background(), "a", "b", "c", ""); err == nil {
		t.Error("empty state accepted")
	}
}

func TestMarkOnboardingState_MissingIsNoop(t *testing.T) {
	s := newTestStore(t)
	if err := s.MarkOnboardingState(context.Background(), "missing", "x", "y", OnboardingFailed); err != nil {
		t.Errorf("missing row returned err: %v", err)
	}
}

// BOOP-12: LookupTenantByInstallation returns the tenant
// whose github_app_id matches the GitHub installation id.
// The encrypted webhook_secret_enc byte slice is returned
// as-is (caller does the KMS decryption).
func TestLookupTenantByInstallation_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	in := sampleTenant("acme", "Acme", PlanTeam)
	in.GitHubAppClientSecretEnc = []byte("client-secret")
	in.WebhookSecretEnc = []byte("webhook-secret-bytes")
	if _, err := s.UpsertTenant(ctx, in); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	got, err := s.LookupTenantByInstallation(ctx, 12345)
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if got.ID != "acme" {
		t.Errorf("id = %q, want acme", got.ID)
	}
	if string(got.WebhookSecretEnc) != "webhook-secret-bytes" {
		t.Errorf("webhook_secret = %q, want plaintext (noop KMS)", got.WebhookSecretEnc)
	}
}

// BOOP-12: unknown installation id and zero/negative id
// both return ErrUnknownTenant. The webhook handler
// matches the sentinel to fall back to the legacy env-var
// secret path.
func TestLookupTenantByInstallation_Unknown(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.LookupTenantByInstallation(context.Background(), 999); !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
	}
	if _, err := s.LookupTenantByInstallation(context.Background(), 0); !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("zero id: err = %v, want ErrUnknownTenant", err)
	}
	if _, err := s.LookupTenantByInstallation(context.Background(), -1); !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("negative id: err = %v, want ErrUnknownTenant", err)
	}
}

// BOOP-22: LookupTenantBySlug resolves a tenant by its id
// (the same value the URL path /webhook/<slug> references).
// The handler uses this on every webhook that lands at
// /webhook/<slug> so the HMAC verify can decrypt the
// per-tenant secret before any cryptographic check.
func TestLookupTenantBySlug_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	got, err := s.LookupTenantBySlug(ctx, "acme")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if got.ID != "acme" {
		t.Errorf("id = %q, want acme", got.ID)
	}
	if got.DisplayName != "Acme" {
		t.Errorf("display_name = %q, want Acme", got.DisplayName)
	}
}

// BOOP-22: missing slug and empty slug both return
// ErrUnknownTenant. An empty slug should never match — the
// column is NOT NULL and a caller that forgets to populate
// it would otherwise accidentally hit the first row.
func TestLookupTenantBySlug_Unknown(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.LookupTenantBySlug(context.Background(), "missing"); !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("missing slug: err = %v, want ErrUnknownTenant", err)
	}
	if _, err := s.LookupTenantBySlug(context.Background(), ""); !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("empty slug: err = %v, want ErrUnknownTenant", err)
	}
}

// BOOP-12: re-opening the store keeps the schema at v8
// and preserves tenants + tenant_repos rows. This is the
// load-bearing idempotency check for the migration.
func TestOpen_IdempotentMigration_IncludesTenants(t *testing.T) {
	s1 := newTestStore(t)
	ctx := context.Background()
	if _, err := s1.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s1.UpsertTenantRepo(ctx, sampleTenantRepo("acme", "alpha", "boop")); err != nil {
		t.Fatalf("seed repo: %v", err)
	}

	// Reopen a second store against the same schema (the
	// Postgres analogue of reopening the same file).
	s2, err := Open(ctx, s1.dsn)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	got, err := s2.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if got.DisplayName != "Acme" || got.Plan != PlanTeam {
		t.Errorf("tenant lost on reopen: %+v", got)
	}
	repo, err := s2.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get repo: %v", err)
	}
	if repo.OnboardingState != OnboardingPending {
		t.Errorf("repo lost state on reopen: %+v", repo)
	}
}

// BOOP-21: CountTenantReviewsToday counts today's
// run rows for a tenant and ignores rows for other
// tenants. The cap is reset at 00:00:00 UTC, not in
// the PR author's local time.
func TestCountTenantReviewsToday(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	tenant := sampleTenant("acme", "Acme", PlanFree)
	tenant.PriorityClass = "boop-medium"
	if _, err := s.UpsertTenant(ctx, tenant); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	// Three runs today for `acme` and one for a
	// different tenant id. The cap counter must
	// count only the three matching rows.
	for i := 0; i < 3; i++ {
		r := Run{
			ID:        "boop-acme-alpha-1-deadbe" + string(rune('0'+i)),
			Owner:     "acme",
			Repo:      "alpha",
			PRNumber:  1,
			CommitSHA: "deadbe",
			Status:    StatusRunning,
			StartedAt: now.Add(time.Duration(i) * time.Minute),
			TenantID:  "acme",
		}
		if _, err := s.UpsertRun(ctx, r); err != nil {
			t.Fatalf("upsert run %d: %v", i, err)
		}
	}
	other := sampleTenant("beta", "Beta", PlanFree)
	if _, err := s.UpsertTenant(ctx, other); err != nil {
		t.Fatalf("upsert beta: %v", err)
	}
	if _, err := s.UpsertRun(ctx, Run{
		ID: "boop-beta-x-1-cafebabe", Owner: "beta", Repo: "x",
		PRNumber: 1, CommitSHA: "cafebab", Status: StatusRunning,
		StartedAt: now, TenantID: "beta",
	}); err != nil {
		t.Fatalf("upsert beta run: %v", err)
	}

	got, err := s.CountTenantReviewsToday(ctx, "acme", midnight)
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if got != 3 {
		t.Errorf("count acme today = %d, want 3", got)
	}
	gotBeta, err := s.CountTenantReviewsToday(ctx, "beta", midnight)
	if err != nil {
		t.Fatalf("count beta: %v", err)
	}
	if gotBeta != 1 {
		t.Errorf("count beta today = %d, want 1", gotBeta)
	}
	// Empty tenant id is rejected.
	if _, err := s.CountTenantReviewsToday(ctx, "", midnight); err == nil {
		t.Error("expected error for empty tenant id")
	}
}

// A resync, a re-delivered installation event, and the resume path all
// call UpsertTenantRepo to START an attempt. None of them has a
// completed sync to report, and none of them may erase the stamp of the
// last one that finished: the column is the history of the last
// successful sync, not of the last attempt. Writing the caller's nil
// straight through — the behaviour before the repo-onboarding fix —
// flipped a healthy repo from "synced an hour ago" to "never" on every
// click of Resync.
func TestUpsertTenantRepo_PreservesLastSyncedOnConflict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	syncedAt := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	first := sampleTenantRepo("acme", "alpha", "boop")
	first.OnboardingState = OnboardingReady
	first.LastSyncedAt = &syncedAt
	first.LastSyncedSHA = "abc1234"
	if _, err := s.UpsertTenantRepo(ctx, first); err != nil {
		t.Fatalf("first upsert: %v", err)
	}

	// The resync shape: state back to provisioning, no stamp.
	second := sampleTenantRepo("acme", "alpha", "boop")
	second.OnboardingState = OnboardingProvisioning
	got, err := s.UpsertTenantRepo(ctx, second)
	if err != nil {
		t.Fatalf("resync upsert: %v", err)
	}
	if got.LastSyncedAt == nil || !got.LastSyncedAt.Equal(syncedAt) {
		t.Errorf("last_synced_at = %v after resync, want %v", got.LastSyncedAt, syncedAt)
	}
	if got.LastSyncedSHA != "abc1234" {
		t.Errorf("last_synced_sha = %q after resync, want abc1234", got.LastSyncedSHA)
	}
	if got.OnboardingState != OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning", got.OnboardingState)
	}
}

// provisioning_since is the age of the attempt the state describes. The
// reconciler compares it against its grace, so it must be stamped on
// entry and cleared on every other state — a stale age on a "ready" row
// would make the NEXT attempt look 19 days old on its first tick.
func TestUpsertTenantRepo_ProvisioningSinceTracksState(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	provisioning := sampleTenantRepo("acme", "alpha", "boop")
	provisioning.OnboardingState = OnboardingProvisioning
	got, err := s.UpsertTenantRepo(ctx, provisioning)
	if err != nil {
		t.Fatalf("provisioning upsert: %v", err)
	}
	if got.ProvisioningSince == nil {
		t.Fatal("provisioning_since not stamped on entry")
	}

	ready := sampleTenantRepo("acme", "alpha", "boop")
	ready.OnboardingState = OnboardingReady
	got, err = s.UpsertTenantRepo(ctx, ready)
	if err != nil {
		t.Fatalf("ready upsert: %v", err)
	}
	if got.ProvisioningSince != nil {
		t.Errorf("provisioning_since = %v after ready, want nil", got.ProvisioningSince)
	}

	// MarkOnboardingState is the callback's path; it must clear the age
	// the same way.
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingProvisioning); err != nil {
		t.Fatalf("mark provisioning: %v", err)
	}
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingFailed); err != nil {
		t.Fatalf("mark failed: %v", err)
	}
	reread, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if reread.ProvisioningSince != nil {
		t.Errorf("provisioning_since = %v after failed, want nil", reread.ProvisioningSince)
	}

	// Re-entering provisioning through MarkOnboardingState must come
	// back with a clock: ListProvisioningTenantRepos filters on the
	// column, so a state without one is skipped by every tick forever —
	// the wedge the column exists to end.
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingProvisioning); err != nil {
		t.Fatalf("re-enter provisioning: %v", err)
	}
	reread, err = s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get after re-entry: %v", err)
	}
	if reread.ProvisioningSince == nil {
		t.Error("provisioning_since not stamped on re-entry; the reconciler would skip this row forever")
	}

	// Re-marking provisioning while the row never left it starts a new
	// attempt, so the clock restarts. Keeping the old age would let the
	// reconciler believe a brand-new attempt had already run past its
	// grace and fail it on the first tick.
	first := *reread.ProvisioningSince
	time.Sleep(10 * time.Millisecond)
	if err := s.MarkOnboardingState(ctx, "acme", "alpha", "boop", OnboardingProvisioning); err != nil {
		t.Fatalf("re-mark provisioning: %v", err)
	}
	restamped, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get after re-mark: %v", err)
	}
	if restamped.ProvisioningSince == nil || !restamped.ProvisioningSince.After(first) {
		t.Errorf("provisioning_since = %v, want a clock later than %v", restamped.ProvisioningSince, first)
	}
}

// The reconciler's walk: only in-flight attempts, across tenants, and
// only those that carry an age to compare.
func TestListProvisioningTenantRepos(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"acme", "globex"} {
		if _, err := s.UpsertTenant(ctx, sampleTenant(id, id, PlanFree)); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	inFlight := sampleTenantRepo("acme", "alpha", "boop")
	inFlight.OnboardingState = OnboardingProvisioning
	if _, err := s.UpsertTenantRepo(ctx, inFlight); err != nil {
		t.Fatalf("upsert in-flight: %v", err)
	}
	done := sampleTenantRepo("globex", "beta", "site")
	done.OnboardingState = OnboardingReady
	if _, err := s.UpsertTenantRepo(ctx, done); err != nil {
		t.Fatalf("upsert ready: %v", err)
	}

	got, err := s.ListProvisioningTenantRepos(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 1 || got[0].TenantID != "acme" || got[0].Name != "boop" {
		t.Errorf("rows = %+v, want only acme/alpha/boop", got)
	}
}

// ListTenantRepos must project the same fields as GetTenantRepo. It
// used to select the keys and re-read each row (an N+1); the single
// query is the one that has to stay complete.
func TestListTenantRepos_ProjectsEveryColumn(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	syncedAt := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	in := sampleTenantRepo("acme", "alpha", "boop")
	in.PVCName = "boop-acme-alpha-boop"
	in.LeaseName = "boop-acme-alpha-boop-lock"
	in.LFSEnabled = true
	in.OnboardingState = OnboardingReady
	in.LastSyncedAt = &syncedAt
	in.LastSyncedSHA = "abc1234"
	if _, err := s.UpsertTenantRepo(ctx, in); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	rows, err := s.ListTenantRepos(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	got := rows[0]
	if got.PVCName != in.PVCName || got.LeaseName != in.LeaseName || !got.LFSEnabled {
		t.Errorf("row = %+v, want pvc/lease/lfs from %+v", got, in)
	}
	if got.LastSyncedAt == nil || !got.LastSyncedAt.Equal(syncedAt) {
		t.Errorf("last_synced_at = %v, want %v", got.LastSyncedAt, syncedAt)
	}
	if got.LastSyncedSHA != "abc1234" {
		t.Errorf("last_synced_sha = %q", got.LastSyncedSHA)
	}
}

// The reconciler decides from a snapshot its List handed it. Between
// that List and this write the completion callback can flip the row
// "ready" and a resync can restamp the clock; a verdict reached before
// either of those happened must not overwrite them.
func TestMarkOnboardingFailedIfProvisioning_CasOnSnapshot(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	snapshot := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)

	t.Run("matches the snapshot", func(t *testing.T) {
		in := sampleTenantRepo("acme", "alpha", "boop")
		in.OnboardingState = OnboardingProvisioning
		in.ProvisioningSince = &snapshot
		if _, err := s.UpsertTenantRepo(ctx, in); err != nil {
			t.Fatalf("seed: %v", err)
		}
		marked, err := s.MarkOnboardingFailedIfProvisioning(ctx, "acme", "alpha", "boop", snapshot)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if !marked {
			t.Fatal("mark = false, want the snapshot to match")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingFailed || got.ProvisioningSince != nil {
			t.Errorf("row = (%q, %v), want failed with no clock", got.OnboardingState, got.ProvisioningSince)
		}
	})

	t.Run("callback moved the row to ready", func(t *testing.T) {
		in := sampleTenantRepo("acme", "beta", "site")
		in.OnboardingState = OnboardingProvisioning
		in.ProvisioningSince = &snapshot
		if _, err := s.UpsertTenantRepo(ctx, in); err != nil {
			t.Fatalf("seed: %v", err)
		}
		if err := s.MarkOnboardingState(ctx, "acme", "beta", "site", OnboardingReady); err != nil {
			t.Fatalf("callback: %v", err)
		}
		marked, err := s.MarkOnboardingFailedIfProvisioning(ctx, "acme", "beta", "site", snapshot)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if marked {
			t.Error("marked a row the completion callback had already made ready")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "beta", "site")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingReady {
			t.Errorf("state = %q, want ready kept", got.OnboardingState)
		}
	})

	t.Run("resync restamped the clock", func(t *testing.T) {
		in := sampleTenantRepo("acme", "gamma", "api")
		in.OnboardingState = OnboardingProvisioning
		in.ProvisioningSince = &snapshot
		if _, err := s.UpsertTenantRepo(ctx, in); err != nil {
			t.Fatalf("seed: %v", err)
		}
		// The resync shape: state back to provisioning with a fresh
		// clock, which is what UpsertTenantRepo stamps on entry.
		resync := sampleTenantRepo("acme", "gamma", "api")
		resync.OnboardingState = OnboardingProvisioning
		if _, err := s.UpsertTenantRepo(ctx, resync); err != nil {
			t.Fatalf("resync: %v", err)
		}
		fresh, err := s.GetTenantRepo(ctx, "acme", "gamma", "api")
		if err != nil {
			t.Fatalf("get after resync: %v", err)
		}
		if fresh.ProvisioningSince == nil || fresh.ProvisioningSince.Equal(snapshot) {
			t.Fatalf("resync did not restamp the clock: %v", fresh.ProvisioningSince)
		}
		marked, err := s.MarkOnboardingFailedIfProvisioning(ctx, "acme", "gamma", "api", snapshot)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if marked {
			t.Error("marked a fresh attempt using the stale snapshot's age")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "gamma", "api")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingProvisioning || !got.ProvisioningSince.Equal(*fresh.ProvisioningSince) {
			t.Errorf("row = (%q, %v), want provisioning with the resync's clock", got.OnboardingState, got.ProvisioningSince)
		}
	})

	t.Run("missing row", func(t *testing.T) {
		marked, err := s.MarkOnboardingFailedIfProvisioning(ctx, "acme", "nope", "gone", snapshot)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if marked {
			t.Error("marked a row that does not exist")
		}
	})
}

// The admin resume pass re-reads the current row and CASes on both
// state and clock: a failure before the row upsert leaves "pending"
// with no clock, one after it leaves "provisioning" with a fresh
// clock, and a completion callback landing mid-pass moves the row to
// "ready" and must win.
func TestMarkOnboardingFailedIfUnchanged_CasOnCurrentState(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanTeam)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	t.Run("pending row with no clock", func(t *testing.T) {
		if _, err := s.UpsertTenantRepo(ctx, sampleTenantRepo("acme", "alpha", "boop")); err != nil {
			t.Fatalf("seed: %v", err)
		}
		current, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		marked, err := s.MarkOnboardingFailedIfUnchanged(ctx, "acme", "alpha", "boop", current.OnboardingState, current.ProvisioningSince)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if !marked {
			t.Fatal("mark = false, want the pending row marked failed")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "alpha", "boop")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingFailed || got.ProvisioningSince != nil {
			t.Errorf("row = (%q, %v), want failed with no clock", got.OnboardingState, got.ProvisioningSince)
		}
	})

	t.Run("callback moved the row to ready", func(t *testing.T) {
		if _, err := s.UpsertTenantRepo(ctx, sampleTenantRepo("acme", "beta", "site")); err != nil {
			t.Fatalf("seed: %v", err)
		}
		if err := s.MarkOnboardingState(ctx, "acme", "beta", "site", OnboardingReady); err != nil {
			t.Fatalf("callback: %v", err)
		}
		marked, err := s.MarkOnboardingFailedIfUnchanged(ctx, "acme", "beta", "site", OnboardingPending, nil)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if marked {
			t.Error("marked a ready row from a stale pending snapshot")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "beta", "site")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingReady {
			t.Errorf("state = %q, want ready kept", got.OnboardingState)
		}
	})

	t.Run("upsert restamped the clock", func(t *testing.T) {
		stale := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
		in := sampleTenantRepo("acme", "gamma", "api")
		in.OnboardingState = OnboardingProvisioning
		in.ProvisioningSince = &stale
		if _, err := s.UpsertTenantRepo(ctx, in); err != nil {
			t.Fatalf("seed: %v", err)
		}
		freshIn := sampleTenantRepo("acme", "gamma", "api")
		freshIn.OnboardingState = OnboardingProvisioning
		if _, err := s.UpsertTenantRepo(ctx, freshIn); err != nil {
			t.Fatalf("resync: %v", err)
		}
		marked, err := s.MarkOnboardingFailedIfUnchanged(ctx, "acme", "gamma", "api", OnboardingProvisioning, &stale)
		if err != nil {
			t.Fatalf("mark: %v", err)
		}
		if marked {
			t.Error("marked a fresh attempt using the stale clock")
		}
		got, err := s.GetTenantRepo(ctx, "acme", "gamma", "api")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.OnboardingState != OnboardingProvisioning || got.ProvisioningSince == nil || got.ProvisioningSince.Equal(stale) {
			t.Errorf("row = (%q, %v), want provisioning with the fresh clock", got.OnboardingState, got.ProvisioningSince)
		}
	})
}
