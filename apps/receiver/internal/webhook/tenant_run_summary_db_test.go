package webhook

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// Requires the shared Postgres wrapper. Do not include in non-DB test commands.
func TestTenantRunSummary_DB(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatal(err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	stranger := sessionToken(t, sessions, "acme", 999, store.RoleMember)
	const runID = "boop-acme-boop-1-aaaaaaa"
	const path = "/api/tenants/acme/runs/" + runID + "/summary"

	for _, tc := range []struct {
		name, token, path string
		want              int
	}{
		{"anonymous", "", path, http.StatusUnauthorized},
		{"claims do not grant membership", stranger, path, http.StatusForbidden},
		{"summary absent", member, path, http.StatusNotFound},
		{"unknown run", member, "/api/tenants/acme/runs/missing/summary", http.StatusNotFound},
		{"other tenant run", member, "/api/tenants/acme/runs/boop-other-repo-1-ccccccc/summary", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := tenantAPIGet(t, srv, tc.token, tc.path)
			if code != tc.want {
				t.Fatalf("status = %d, want %d; body=%s", code, tc.want, body)
			}
		})
	}

	su := summaryProjectionFixture()
	su.RunID, su.Owner, su.Repo, su.PRNumber = runID, "acme", "boop", 1
	if _, err := st.UpsertPRSummary(context.Background(), su); err != nil {
		t.Fatal(err)
	}
	// A newer summary for the same PR must not replace this run's answer.
	newer := su
	newer.RunID, newer.Verdict, newer.CreatedAt = "newer-review", "low", time.Now().UTC().Add(time.Hour)
	if _, err := st.UpsertPRSummary(context.Background(), newer); err != nil {
		t.Fatal(err)
	}
	t.Run("success reads exact run", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, path)
		if code != http.StatusOK {
			t.Fatalf("status = %d; body=%s", code, body)
		}
		var got struct {
			RunID   string `json:"run_id"`
			Verdict string `json:"verdict"`
			Lenses  struct {
				Run []string `json:"run"`
			} `json:"lenses"`
		}
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatal(err)
		}
		if got.RunID != runID || got.Verdict != "high" || len(got.Lenses.Run) != 1 || strings.Contains(body, "private-") || strings.Contains(body, "s3_key") {
			t.Fatalf("wrong projection: %s", body)
		}
	})

	t.Run("summary row ownership checked too", func(t *testing.T) {
		const mismatchRunID = "mismatched-summary-run"
		if _, err := st.UpsertRun(context.Background(), store.Run{
			ID: mismatchRunID, TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 1,
			CommitSHA: "aaaaaaa", Status: store.StatusSucceeded, StartedAt: time.Now().UTC(),
		}); err != nil {
			t.Fatal(err)
		}
		mismatched := su
		mismatched.RunID, mismatched.TenantID, mismatched.Owner, mismatched.Repo = mismatchRunID, "other", "other", "repo"
		if _, err := st.UpsertPRSummary(context.Background(), mismatched); err != nil {
			t.Fatal(err)
		}
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs/"+mismatchRunID+"/summary")
		if code != http.StatusNotFound {
			t.Fatalf("mismatched summary status = %d; body=%s", code, body)
		}
	})

	t.Run("invalid persisted shape is not empty success", func(t *testing.T) {
		su.Classification = json.RawMessage(`{"type":`)
		if _, err := st.UpsertPRSummary(context.Background(), su); err != nil {
			t.Fatal(err)
		}
		code, body := tenantAPIGet(t, srv, member, path)
		if code != http.StatusInternalServerError || strings.Contains(body, "bug_fix") {
			t.Fatalf("invalid summary status = %d; body=%s", code, body)
		}
	})

	t.Run("store failure is not summary absent", func(t *testing.T) {
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}
		code, body := tenantAPIGet(t, srv, member, path)
		if code != http.StatusInternalServerError || strings.Contains(body, "database") {
			t.Fatalf("store failure status = %d; body=%s", code, body)
		}
	})
}
