package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestBOOP439_FindingsPostAndPriorWire(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5}); err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Add(-time.Hour)
	for i, id := range []string{"run-1", "run-2", "run-3", "run-4"} {
		if _, err := st.UpsertRun(ctx, store.Run{ID: id, TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: id, Status: store.StatusSucceeded, StartedAt: base.Add(time.Duration(i) * time.Minute)}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "other", DisplayName: "other", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{ID: "foreign", TenantID: "other", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "foreign", Status: store.StatusSucceeded, StartedAt: base.Add(30 * time.Second)}); err != nil {
		t.Fatal(err)
	}
	h := &Handler{cfg: Config{JobTokenSecret: "test-job-token-secret"}, store: st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	post := func(run string, rows []map[string]any) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"findings": rows})
		req := httptest.NewRequest(http.MethodPost, "/api/runs/"+run+"/findings", bytes.NewReader(body))
		req.SetPathValue("id", run)
		req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, run))
		res := httptest.NewRecorder()
		h.RecordFindings(res, req)
		if res.Code != http.StatusNoContent {
			t.Fatalf("POST %s: %d %s", run, res.Code, res.Body.String())
		}
	}
	get := func(run string) struct {
		Findings  []map[string]any `json:"findings"`
		NonIssues []map[string]any `json:"non_issues"`
	} {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/runs/"+run+"/prior-findings", nil)
		req.SetPathValue("id", run)
		req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, run))
		res := httptest.NewRecorder()
		h.PriorFindings(res, req)
		if res.Code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", run, res.Code, res.Body.String())
		}
		var body struct {
			Findings  []map[string]any `json:"findings"`
			NonIssues []map[string]any `json:"non_issues"`
		}
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	post("foreign", []map[string]any{{"id": "foreign-N", "lens": "api", "severity": "info", "headline": "foreign", "rationale": "verified", "kind": "non-issue", "posted": true}})
	post("run-1", []map[string]any{
		{"id": "F1", "lens": "correctness", "severity": "high", "path": "a.go", "line": 10, "headline": "defect", "rationale": "wrong", "posted": true},
		{"id": "N1", "lens": "api", "severity": "info", "headline": "checked", "rationale": "verified", "kind": "non-issue", "posted": true},
		{"id": "N2", "lens": "api", "severity": "info", "path": "b.go", "line": 8, "headline": "anchored check", "rationale": "verified", "kind": "non-issue", "posted": true},
		{"id": "N3", "lens": "api", "severity": "info", "headline": "rejected", "rationale": "not kept", "kind": "non-issue", "posted": false},
	})
	stored, err := st.ListFindings(ctx, "run-1")
	if err != nil || len(stored) != 4 {
		t.Fatalf("stored: %+v, %v", stored, err)
	}
	body := get("run-2")
	if len(body.Findings) != 1 || body.Findings[0]["identity"] == "" || body.Findings[0]["headline"] != "defect" {
		t.Fatalf("defect lifecycle changed: %+v", body.Findings)
	}
	if len(body.NonIssues) != 2 || body.NonIssues[0]["id"] != "N1" || body.NonIssues[0]["kind"] != "non-issue" || body.NonIssues[0]["rationale"] != "verified" {
		t.Fatalf("non-issues: %+v", body.NonIssues)
	}
	if _, hasPath := body.NonIssues[0]["path"]; hasPath {
		t.Fatalf("path-less row gained a path: %+v", body.NonIssues[0])
	}
	// A later run re-flags the old non-issue. Older non-issues must not
	// reappear, while the open defect and its identity remain available.
	post("run-2", []map[string]any{{"id": "F2", "lens": "api", "severity": "high", "path": "c.go", "line": 4, "headline": "checked", "rationale": "actually wrong", "posted": true}})
	body = get("run-3")
	if len(body.NonIssues) != 0 || len(body.Findings) != 2 {
		t.Fatalf("newest run / open set: %+v", body)
	}
	// A newest run with no findings is still authoritative; do not fall
	// back to an older run merely because this run posted no batch.
	body = get("run-4")
	if len(body.NonIssues) != 0 || len(body.Findings) != 2 {
		t.Fatalf("empty newest run / open set: %+v", body)
	}
	// Legacy runs without PR-scoped rows use the whole-history defect
	// fallback, but a kind-stamped row belongs only in non_issues.
	for i, id := range []string{"legacy-1", "legacy-2"} {
		if _, err := st.UpsertRun(ctx, store.Run{ID: id, Owner: "legacy", Repo: "repo", PRNumber: 1,
			CommitSHA: id, Status: store.StatusSucceeded, StartedAt: base.Add(time.Duration(i) * time.Minute)}); err != nil {
			t.Fatal(err)
		}
	}
	post("legacy-1", []map[string]any{{"id": "N-legacy", "lens": "api", "severity": "info", "headline": "verified", "rationale": "checked", "kind": "non-issue", "posted": true}})
	body = get("legacy-2")
	if len(body.Findings) != 0 || len(body.NonIssues) != 1 || body.NonIssues[0]["id"] != "N-legacy" {
		t.Fatalf("legacy fallback: %+v", body)
	}
}
