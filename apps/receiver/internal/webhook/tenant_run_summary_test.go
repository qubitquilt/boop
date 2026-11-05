package webhook

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func summaryProjectionFixture() store.PRSummary {
	return store.PRSummary{
		RunID: "run-acme", TenantID: "acme", HeadSHA: "aaaaaaa", Verdict: "high",
		Narrative:          "The change fixes the request boundary.",
		Classification:     json.RawMessage(`{"type":"bug_fix","confidence":"high","degraded":true,"prompt":"private-prompt"}`),
		Lenses:             `{"run":["security"],"failed":[],"skipped":["style"],"prompt":"private-prompt"}`,
		FindingsBySeverity: `{"blocking":1,"info":0}`,
		FilesTouched:       `["apps/receiver/main.go"]`, CoverageGaps: `["Tests were not run."]`,
		FailedExperts: `[]`, S3Key: "private-bucket-key",
	}
}

func TestTenantSummaryProjection(t *testing.T) {
	out, err := tenantRunSummaryProjection(summaryProjectionFixture())
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"s3_key", "private-bucket-key", "private-prompt", "tenant_id", "prompt"} {
		if strings.Contains(string(body), forbidden) {
			t.Errorf("projection contains %q", forbidden)
		}
	}
	if out.RunId != "run-acme" || out.Classification == nil || out.Classification.Type != "bug_fix" ||
		out.Classification.Degraded == nil || !*out.Classification.Degraded ||
		len(out.Lenses.Run) != 1 || out.FindingsBySeverity["blocking"] != 1 ||
		out.FilesTouched == nil || len(*out.FilesTouched) != 1 || len(out.CoverageGaps) != 1 {
		t.Fatalf("structured fields lost: %s", body)
	}
	if strings.Contains(string(body), `"classification":"`) || strings.Contains(string(body), `"lenses":"`) {
		t.Fatal("JSON columns were double-encoded")
	}
}

func TestTenantSummaryProjection_AbsentFilesStayUnknown(t *testing.T) {
	for _, raw := range []string{"", "null", "[]"} {
		su := store.PRSummary{RunID: "r1", FilesTouched: raw}
		out, err := tenantRunSummaryProjection(su)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(out)
		if (out.FilesTouched != nil) != (raw == "[]") {
			t.Fatalf("files %q lost absent/empty distinction: %s", raw, body)
		}
		for _, empty := range []string{`"run":[]`, `"failed":[]`, `"skipped":[]`, `"coverage_gaps":[]`, `"failed_experts":[]`, `"findings_by_severity":{}`} {
			if !strings.Contains(string(body), empty) {
				t.Errorf("missing empty collection %s: %s", empty, body)
			}
		}
	}
}

func TestTenantSummaryProjection_RejectsMalformedAndOversized(t *testing.T) {
	cases := []struct {
		name   string
		change func(*store.PRSummary)
	}{
		{"classification malformed", func(s *store.PRSummary) { s.Classification = json.RawMessage(`{"type":`) }},
		{"classification double encoded", func(s *store.PRSummary) { s.Classification = json.RawMessage(`"{}"`) }},
		{"classification missing fields", func(s *store.PRSummary) { s.Classification = json.RawMessage(`{}`) }},
		{"lenses array", func(s *store.PRSummary) { s.Lenses = `[]` }},
		{"lenses missing arrays", func(s *store.PRSummary) { s.Lenses = `{"run":null}` }},
		{"lenses wrong element", func(s *store.PRSummary) { s.Lenses = `{"run":[null],"failed":[],"skipped":[]}` }},
		{"lenses oversized", func(s *store.PRSummary) {
			s.Lenses = `{"run":["` + strings.Repeat("x", 129) + `"],"failed":[],"skipped":[]}`
		}},
		{"severity malformed", func(s *store.PRSummary) { s.FindingsBySeverity = `{` }},
		{"severity fractional", func(s *store.PRSummary) { s.FindingsBySeverity = `{"info":0.5}` }},
		{"severity null", func(s *store.PRSummary) { s.FindingsBySeverity = `{"info":null}` }},
		{"severity negative", func(s *store.PRSummary) { s.FindingsBySeverity = `{"info":-1}` }},
		{"severity oversized", func(s *store.PRSummary) { s.FindingsBySeverity = `{"info":1000001}` }},
		{"severity unknown", func(s *store.PRSummary) { s.FindingsBySeverity = `{"private-secret":1}` }},
		{"files wrong type", func(s *store.PRSummary) { s.FilesTouched = `"[]"` }},
		{"files null element", func(s *store.PRSummary) { s.FilesTouched = `[null]` }},
		{"file oversized", func(s *store.PRSummary) { s.FilesTouched = `["` + strings.Repeat("x", 513) + `"]` }},
		{"coverage wrong type", func(s *store.PRSummary) { s.CoverageGaps = `{}` }},
		{"coverage null element", func(s *store.PRSummary) { s.CoverageGaps = `[null]` }},
		{"experts wrong type", func(s *store.PRSummary) { s.FailedExperts = `["security"]` }},
		{"experts missing name", func(s *store.PRSummary) { s.FailedExperts = `[{"err":"private-error"}]` }},
		{"narrative oversized", func(s *store.PRSummary) { s.Narrative = strings.Repeat("x", 65537) }},
		{"total input oversized", func(s *store.PRSummary) { s.FilesTouched = strings.Repeat(" ", tenantSummaryInputLimit) }},
		{"invalid UTF8", func(s *store.PRSummary) { s.Narrative = string([]byte{0xff}) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			su := summaryProjectionFixture()
			tc.change(&su)
			if _, err := tenantRunSummaryProjection(su); err == nil || strings.Contains(err.Error(), "private") {
				t.Fatalf("invalid data did not fail with a generic error: %v", err)
			}
		})
	}
}

func TestTenantSummaryProjection_WithholdsDiagnostics(t *testing.T) {
	su := summaryProjectionFixture()
	su.FailedExperts = `[{"name":"security","err":"private-error","prompt":"private-prompt"}]`
	su.CoverageGaps = `["expert security skipped: private-error"]`
	su.Narrative = "**Narrator error**: private-error"
	out, err := tenantRunSummaryProjection(su)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(out)
	if strings.Contains(string(body), "private-") || strings.Contains(string(body), `"err"`) || len(out.FailedExperts) != 1 || out.FailedExperts[0].Name != "security" {
		t.Fatalf("diagnostics leaked or failure signal lost: %s", body)
	}
	// Narrator failure may happen without a failed expert.
	su.FailedExperts = `[]`
	out, err = tenantRunSummaryProjection(su)
	if err != nil || strings.Contains(out.Narrative, "private-error") {
		t.Fatalf("narrator diagnostics leaked: %+v, %v", out, err)
	}
}

func TestTenantSummaryProjection_RedactsCredentials(t *testing.T) {
	for _, value := range []string{
		"sk-or-v1-abcdefghijklmnopqrstuvwxyz", "ghp_abcdefghijklmnopqrstuvwxyz",
		"github_pat_abcdefghijklmnopqrstuvwxyz", "AKIA1234567890123456",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature",
		"Authorization: Bearer private-token", "api_key=private-token", "password=private-token",
		"https://user:password@private.example/database",
		"https://private.example/key?X-Amz-Signature=private-signature",
		"-----BEGIN RSA PRIVATE KEY-----\nprivate-key\n-----END RSA PRIVATE KEY-----",
	} {
		su := summaryProjectionFixture()
		su.Narrative = "Prose with " + value
		out, err := tenantRunSummaryProjection(su)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.Narrative, value) || out.Narrative != "[withheld]" {
			t.Errorf("credential-shaped text not redacted")
		}
	}
}

func TestTenantRunSummary_DataLayerDisabled(t *testing.T) {
	rr := httptest.NewRecorder()
	(&Handler{}).TenantRunSummary(rr, httptest.NewRequest(http.MethodGet, "/", nil))
	if rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rr.Code)
	}
}
