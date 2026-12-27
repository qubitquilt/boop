package webhook

// BOOP-318: the addressed-signal endpoint. The runner reads one
// tenant's repeatedly-ignored lenses; the tenant comes from the run row
// and the endpoint is job-token gated.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func seedAddressedSignalTenant(t *testing.T, h *Handler, tenant string) store.Run {
	t.Helper()
	ctx := context.Background()
	installID := int64(12345)
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID: tenant, DisplayName: tenant, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID: &installID, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", tenant, err)
	}
	run := store.Run{
		ID:             reviewJobName("acme", "acme", "boop", 7, "aaaaaaa", 0) + "-" + tenant,
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      "aaaaaaa111111111111111111111111111111111",
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       tenant,
		Status:         store.StatusRunning,
	}
	if _, err := h.store.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return run
}

func seedIgnoredLens(t *testing.T, h *Handler, run store.Run, lens string, ignored int) {
	t.Helper()
	ctx := context.Background()
	row, err := h.store.UpsertPRFinding(ctx, store.PRFinding{
		TenantID:    run.TenantID,
		Owner:       run.Owner,
		Repo:        run.Repo,
		PRNumber:    run.PRNumber,
		Fingerprint: store.PRFindingFingerprint(lens, "a.ts", 4, lens),
		Lens:        lens,
		Severity:    "optional",
		Path:        "a.ts",
		Line:        4,
		Headline:    lens,
		Rationale:   "x",
	})
	if err != nil {
		t.Fatalf("seed finding: %v", err)
	}
	for i := 0; i < ignored; i++ {
		fid := lens + "-" + string(rune('a'+i))
		if err := h.store.RecordPriorFindingsWithTransitions(ctx, run.ID,
			[]store.PriorFinding{{RunID: run.ID, FindingID: fid, Status: store.PriorStatusStillOpen}},
			[]store.PriorFindingTransition{{FindingID: fid, Fingerprint: row.Fingerprint, Status: store.PriorStatusStillOpen}},
		); err != nil {
			t.Fatalf("record ignored %d: %v", i, err)
		}
	}
}

func addressedSignalRequest(t *testing.T, h *Handler, runID string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/runs/"+runID+"/addressed-signal", nil)
	req.SetPathValue("id", runID)
	req.Header.Set("X-BOOP-Runner-Token", runnerTokenFor(t, h, runID))
	rec := httptest.NewRecorder()
	h.AddressedSignal(rec, req)
	return rec
}

func TestBOOP318_AddressedSignalIsTenantScoped(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	acme := seedAddressedSignalTenant(t, h, "acme")
	other := seedAddressedSignalTenant(t, h, "other")
	seedIgnoredLens(t, h, acme, "naming-clarity", 3)
	seedIgnoredLens(t, h, other, "magic-values", 4)

	rec := addressedSignalRequest(t, h, acme.ID)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var body struct {
		Suppressed []store.FindingTypeSignal `json:"suppressed"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Suppressed) != 1 || body.Suppressed[0].Lens != "naming-clarity" {
		t.Fatalf("acme suppressed = %+v, want only naming-clarity", body.Suppressed)
	}
	otherRec := addressedSignalRequest(t, h, other.ID)
	if otherRec.Code != http.StatusOK {
		t.Fatalf("other status = %d", otherRec.Code)
	}
	var otherBody struct {
		Suppressed []store.FindingTypeSignal `json:"suppressed"`
	}
	if err := json.Unmarshal(otherRec.Body.Bytes(), &otherBody); err != nil {
		t.Fatalf("decode other: %v", err)
	}
	if len(otherBody.Suppressed) != 1 || otherBody.Suppressed[0].Lens != "magic-values" {
		t.Fatalf("other suppressed = %+v, want only magic-values", otherBody.Suppressed)
	}
}

func TestBOOP318_AddressedSignalRequiresTheJobToken(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	run := seedAddressedSignalTenant(t, h, "acme")
	req := httptest.NewRequest(http.MethodGet, "/api/runs/"+run.ID+"/addressed-signal", nil)
	req.SetPathValue("id", run.ID)
	rec := httptest.NewRecorder()
	h.AddressedSignal(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}
