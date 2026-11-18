package webhook

// BOOP-132: the cross-tenant admin runs surface, end to end
// through the same middleware composition main.go wires —
// RequireSession outermost, RequirePlatformAdmin inside. A
// member session gets 403; a platform admin gets the page.
// The tenant filter excludes legacy runs (tenant_id NULL),
// the stage list comes back ordered by started_at with
// durations on ended stages, empty sections are [] never
// null, and the keyset cursor round-trips.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newAdminRunsFixture seeds two tenants, a staged acme run
// with telemetry + lens rows + artifacts + lineage, a bare
// "other" run, and one legacy run with no tenant_id.
func newAdminRunsFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	now := time.Now().UTC()
	base := clampToToday(now.Add(-2 * time.Hour))

	parent := store.Run{
		ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
		Status: store.StatusFailed, StartedAt: base, TenantID: "acme",
	}
	if _, err := st.UpsertRun(ctx, parent); err != nil {
		t.Fatalf("seed parent run: %v", err)
	}
	run := store.Run{
		ID: "boop-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
		CommitSHA: "bbbbbbb", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
		Status: store.StatusSucceeded, StartedAt: base.Add(time.Hour), TenantID: "acme",
		ParentRunID: parent.ID, DurationMS: int64ptr(90_000),
	}
	if _, err := st.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{ // superseded_by points back
		ID: "boop-other-boop-3-ccccccc", Owner: "other", Repo: "canon", PRNumber: 3,
		CommitSHA: "ccccccc", BaseRef: "main", ReviewNumber: 1, InstallationID: 2,
		Status: store.StatusRunning, StartedAt: base.Add(2 * time.Hour), TenantID: "other",
	}); err != nil {
		t.Fatalf("seed other run: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{ // legacy: no tenant
		ID: "boop-acme-boop-4-ddddddd", Owner: "acme", Repo: "boop", PRNumber: 4,
		CommitSHA: "ddddddd", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
		Status: store.StatusSucceeded, StartedAt: base.Add(3 * time.Hour),
	}); err != nil {
		t.Fatalf("seed legacy run: %v", err)
	}

	for _, stg := range []store.RunStage{
		{RunID: run.ID, Stage: "clone", StartedAt: base.Add(time.Hour), EndedAt: timePtr(base.Add(time.Hour + 30*time.Second)), DurationMS: int64ptr(30_000)},
		{RunID: run.ID, Stage: "classify", StartedAt: base.Add(time.Hour + time.Minute)},
	} {
		if _, err := st.UpsertRunStage(ctx, stg); err != nil {
			t.Fatalf("seed stage %s: %v", stg.Stage, err)
		}
	}
	if err := st.RecordTelemetry(ctx, store.Telemetry{
		RunID: run.ID, Model: "test-model", InputTokens: 100, OutputTokens: 50,
		TotalTokens: 150, CostUSD: 0.01, StepCount: 3, RecordedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	if err := st.ReplaceLensTelemetry(ctx, run.ID, []store.LensTelemetry{
		{RunID: run.ID, Lens: "deep", InputTokens: 60, OutputTokens: 30, CostUSD: 0.007, RecordedAt: time.Now().UTC()},
		{RunID: run.ID, Lens: "security", InputTokens: 40, OutputTokens: 20, CostUSD: 0.003, RecordedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("seed lens telemetry: %v", err)
	}
	if err := st.RecordArtifact(ctx, store.Artifact{
		RunID: run.ID, Kind: "diff", S3Key: run.ID + "/diff.txt", SizeBytes: 2048, SHA256: "abc", Uploaded: true,
	}); err != nil {
		t.Fatalf("seed artifact: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/runs", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunsList)))
	mux.HandleFunc("GET /api/admin/runs/{id}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunGet)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func adminRunsFixtureToken(t *testing.T) string {
	t.Helper()
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	claims := auth.SessionClaims{}
	claims.Subject = "9090"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return tok
}

func memberRunsFixtureToken(t *testing.T) string {
	t.Helper()
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	claims := auth.SessionClaims{}
	claims.Subject = "4242"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return tok
}

func timePtr(t time.Time) *time.Time { return &t }
func int64ptr(v int64) *int64        { return &v }

func TestAdminRuns_GateAndList(t *testing.T) {
	srv, _ := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)

	// Non-admin session → 403 on both routes; anonymous → 401.
	code, _ := tenantAPIGet(t, srv, memberRunsFixtureToken(t), "/api/admin/runs")
	if code != http.StatusForbidden {
		t.Errorf("member list status = %d, want 403", code)
	}
	code, _ = tenantAPIGet(t, srv, memberRunsFixtureToken(t), "/api/admin/runs/boop-acme-boop-2-bbbbbbb")
	if code != http.StatusForbidden {
		t.Errorf("member detail status = %d, want 403", code)
	}
	code, _ = tenantAPIGet(t, srv, "", "/api/admin/runs")
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous list status = %d, want 401", code)
	}

	// Admin → 200 with every run (acme + other + legacy).
	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs")
	if code != http.StatusOK {
		t.Fatalf("admin list status = %d, want 200; body=%s", code, body)
	}
	var got AdminRunsResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Runs) != 4 {
		t.Fatalf("runs = %d, want 4 (two tenants + legacy); body=%s", len(got.Runs), body)
	}
	if got.Runs[0].ID != "boop-acme-boop-4-ddddddd" {
		t.Errorf("newest-first ordering broken: first = %s", got.Runs[0].ID)
	}

	// ?tenant=acme excludes both the other tenant and the
	// legacy run (tenant_id NULL matches no tenant filter).
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/runs?tenant=acme")
	if code != http.StatusOK {
		t.Fatalf("tenant-filtered status = %d, want 200; body=%s", code, body)
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Runs) != 2 {
		t.Fatalf("acme runs = %d, want 2; body=%s", len(got.Runs), body)
	}
	for _, r := range got.Runs {
		if r.TenantID != "acme" {
			t.Errorf("row %s tenant = %q, want acme", r.ID, r.TenantID)
		}
	}
}

func TestAdminRuns_QueuedParkedFilters(t *testing.T) {
	srv, st := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)
	ctx := context.Background()

	at := time.Now().UTC().Add(-time.Minute)
	for _, run := range []store.Run{
		{ID: "boop-acme-boop-queued-1111111", Owner: "acme", Repo: "boop", PRNumber: 11, CommitSHA: "1111111", BaseRef: "main", ReviewNumber: 1, InstallationID: 1, Status: store.StatusQueued, EnqueuedAt: &at, TenantID: "acme"},
		{ID: "boop-other-boop-parked-2222222", Owner: "other", Repo: "canon", PRNumber: 12, CommitSHA: "2222222", BaseRef: "main", ReviewNumber: 1, InstallationID: 2, Status: store.StatusParked, EnqueuedAt: &at, TenantID: "other"},
	} {
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed %s: %v", run.ID, err)
		}
	}

	for _, tc := range []struct{ status, want string }{
		{"queued", "boop-acme-boop-queued-1111111"},
		{"parked", "boop-other-boop-parked-2222222"},
	} {
		code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs?status="+tc.status)
		if code != http.StatusOK {
			t.Fatalf("%s: status = %d, want 200; body=%s", tc.status, code, body)
		}
		var got AdminRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("%s: decode: %v; body=%s", tc.status, err, body)
		}
		if len(got.Runs) != 1 || got.Runs[0].ID != tc.want {
			t.Errorf("%s: runs = %+v, want only %s", tc.status, got.Runs, tc.want)
		}
	}
}

func TestAdminRuns_DetailSections(t *testing.T) {
	srv, _ := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-boop-2-bbbbbbb")
	if code != http.StatusOK {
		t.Fatalf("detail status = %d, want 200; body=%s", code, body)
	}
	var got AdminRunWithDiagnostics
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.ID != "boop-acme-boop-2-bbbbbbb" || got.TenantID != "acme" {
		t.Errorf("run identity wrong: id=%s tenant=%s", got.ID, got.TenantID)
	}
	if got.Telemetry.Model != "test-model" || got.Telemetry.CostUSD != 0.01 {
		t.Errorf("telemetry missing: %+v", got.Telemetry)
	}
	// Stages ordered by started_at; the ended stage carries
	// duration_ms, the open one does not.
	if len(got.Stages) != 2 {
		t.Fatalf("stages = %d, want 2", len(got.Stages))
	}
	if got.Stages[0].Stage != "clone" || got.Stages[0].DurationMS == nil || *got.Stages[0].DurationMS != 30_000 {
		t.Errorf("clone stage wrong: %+v", got.Stages[0])
	}
	if got.Stages[1].Stage != "classify" || got.Stages[1].EndedAt != nil {
		t.Errorf("classify stage should be open: %+v", got.Stages[1])
	}
	// One row per lens, cost-desc; artifacts carried; lineage
	// resolved one hop each way.
	if len(got.LensTelemetry) != 2 || got.LensTelemetry[0].Lens != "deep" {
		t.Errorf("lens rows wrong: %+v", got.LensTelemetry)
	}
	if len(got.Artifacts) != 1 || got.Artifacts[0].Kind != "diff" {
		t.Errorf("artifacts wrong: %+v", got.Artifacts)
	}
	if got.ParentRun == nil || got.ParentRun.ID != "boop-acme-boop-1-aaaaaaa" {
		t.Errorf("parent_run missing: %+v", got.ParentRun)
	}

	// The "other" run has none of the diagnostics — every
	// section renders [] , never null.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-other-boop-3-ccccccc")
	if code != http.StatusOK {
		t.Fatalf("bare detail status = %d, want 200; body=%s", code, body)
	}
	var bare AdminRunWithDiagnostics
	if err := json.Unmarshal([]byte(body), &bare); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if bare.Stages == nil || bare.LensTelemetry == nil || bare.Artifacts == nil {
		t.Errorf("empty sections must be [], not null: %s", body)
	}
	if len(bare.Stages) != 0 || len(bare.LensTelemetry) != 0 || len(bare.Artifacts) != 0 {
		t.Errorf("bare run should have empty sections: %s", body)
	}

	// Unknown run → 404, not 403.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-nope-boop-9-zzzzzzz")
	if code != http.StatusNotFound {
		t.Errorf("unknown run status = %d, want 404", code)
	}
}

func TestAdminRuns_ListParamValidationAndCursor(t *testing.T) {
	srv, _ := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)

	for _, tc := range []struct {
		query string
		field string
	}{
		{query: "?status=bogus", field: "status"},
		{query: "?limit=abc", field: "limit"},
		{query: "?limit=201", field: "limit"},
		{query: "?from=notatime", field: "from"},
	} {
		code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs"+tc.query)
		if code != http.StatusBadRequest {
			t.Errorf("%s status = %d, want 400; body=%s", tc.query, code, body)
			continue
		}
		var pe struct {
			Field   string `json:"field"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal([]byte(body), &pe); err != nil || pe.Field != tc.field {
			t.Errorf("%s body = %s, want field %s", tc.query, body, tc.field)
		}
	}

	// Cursor round-trip: page 2 resumes exactly after page
	// 1's last row (keyset on started_at DESC, id DESC).
	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs?limit=2")
	if code != http.StatusOK {
		t.Fatalf("page 1 status = %d; body=%s", code, body)
	}
	var page1 AdminRunsResponse
	if err := json.Unmarshal([]byte(body), &page1); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page1.Runs) != 2 || page1.NextCursor == "" {
		t.Fatalf("page 1 = %d rows, cursor %q; want 2 + a cursor", len(page1.Runs), page1.NextCursor)
	}
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/runs?limit=2&cursor="+page1.NextCursor)
	if code != http.StatusOK {
		t.Fatalf("page 2 status = %d; body=%s", code, body)
	}
	var page2 AdminRunsResponse
	if err := json.Unmarshal([]byte(body), &page2); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page2.Runs) == 0 {
		t.Fatalf("page 2 empty: %s", body)
	}
	// No overlap, no gap: the union of the pages is every run.
	seen := map[string]bool{}
	for _, r := range page1.Runs {
		seen[r.ID] = true
	}
	for _, r := range page2.Runs {
		if seen[r.ID] {
			t.Errorf("row %s appears on both pages", r.ID)
		}
		seen[r.ID] = true
	}
	if len(seen) != 4 {
		t.Errorf("pages covered %d distinct runs, want 4", len(seen))
	}
}

func TestAdminRuns_AttemptLineageAndTypedReport(t *testing.T) {
	srv, st := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-2-bbbbbbb"
	input := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	configA := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	configB := "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

	if _, _, err := st.AcquireRunAttempt(ctx, runID, store.AttemptDigests{
		InputDigest: input, ConfigurationDigest: configA, CodeDigest: "bbbbbbb",
		Model: "vendor/old", Provider: "openrouter",
	}); err != nil {
		t.Fatalf("attempt 1: %v", err)
	}
	if err := st.FinishLatestRunAttempt(ctx, runID, store.RunAttemptPassed); err != nil {
		t.Fatalf("finish attempt 1: %v", err)
	}
	if _, _, err := st.AcquireRunAttempt(ctx, runID, store.AttemptDigests{
		InputDigest: input, ConfigurationDigest: configB, CodeDigest: "bbbbbbb",
		Model: "vendor/new", Provider: "opencode",
	}); err != nil {
		t.Fatalf("attempt 2: %v", err)
	}
	report := `{"version":1,"kind":"attempt-comparison","run_id":"` + runID + `",` +
		`"source_run_id":"` + runID + `","source_attempt":1,"target_attempt":2,` +
		`"input_digest":"` + input + `","configuration_digest":"` + configB + `","code_digest":"bbbbbbb",` +
		`"source_input_digest":"` + input + `","source_configuration_digest":"` + configA + `","source_code_digest":"bbbbbbb",` +
		`"inputs_match":true,"provider":"opencode","model":"vendor/new","source_provider":"openrouter","source_model":"vendor/old",` +
		`"findings":{"added":[],"removed":[],"changed":[],"unchanged":[],"unkeyed":{"source":[],"target":[]}},` +
		`"counts":{"source":0,"target":0,"added":0,"removed":0,"changed":0,"unchanged":0}}`
	if err := st.RecordAttemptComparison(ctx, store.AttemptComparison{
		RunID: runID, TargetAttempt: 2, SourceRunID: runID, SourceAttempt: 1,
		Report: json.RawMessage(report),
	}); err != nil {
		t.Fatalf("record comparison: %v", err)
	}

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/"+runID)
	if code != http.StatusOK {
		t.Fatalf("detail status = %d; body=%s", code, body)
	}
	var got AdminRunWithDiagnostics
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Attempts) != 2 {
		t.Fatalf("attempts = %d, want 2; body=%s", len(got.Attempts), body)
	}
	second := got.Attempts[1]
	if second.SourceRunId == nil || *second.SourceRunId != runID || second.SourceAttempt == nil || *second.SourceAttempt != 1 {
		t.Errorf("attempt 2 lineage = %+v", second)
	}
	if second.Model == nil || *second.Model != "vendor/new" || second.Provider == nil || *second.Provider != "opencode" {
		t.Errorf("attempt 2 provider/model = %+v", second)
	}
	if len(got.AttemptComparisons) != 1 {
		t.Fatalf("comparisons = %d, want 1; body=%s", len(got.AttemptComparisons), body)
	}
	comparison := got.AttemptComparisons[0]
	if !comparison.Report.InputsMatch || comparison.Report.SourceModel != "vendor/old" || comparison.Report.Model != "vendor/new" {
		t.Errorf("typed report = %+v", comparison.Report)
	}
	if comparison.Report.Counts.Source != 0 || comparison.Report.Findings.Added == nil {
		t.Errorf("typed report counts/findings = %+v", comparison.Report)
	}
}
