package webhook

// Tests the path-shaped credential detector opened in BOOP-496.
//
// The projection at apps/receiver/internal/webhook/tenant_run_summary.go
// used the prose `withholdSummaryText` for `files_touched` until three
// files in the BOOP-895 review (`packages/ui/scripts/check-focus-contrast.ts`
// and three siblings) tripped the 40-char alphanum run. The run-view
// 500ed because the strict projection failed closed. This file pins
// the corrected path detector and the regression.

import (
	"encoding/json"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TestPathTextSensitive_PinBOOP895 takes the four real paths that 500ed
// the tenant page for `boop-qubitquilt-boop-895-ea28771` and asserts
// the new detector now reports them as non-sensitive. Each path was
// pulled from the production pr_summaries row on 2026-11-05.
func TestPathTextSensitive_PinBOOP895(t *testing.T) {
	for _, p := range []string{
		"packages/ui/scripts/check-avatar-contrast.ts",
		"packages/ui/scripts/check-focus-contrast.ts",
		"packages/ui/scripts/check-state-contrast.ts",
		"packages/ui/scripts/contrast-negative-control.html",
		"e2e-codecept/state-contrast.test.mjs",
		"packages/ui/scripts/contrast-math.ts",
	} {
		t.Run(p, func(t *testing.T) {
			if sensitive, withheld := tenantPathTextSensitive(p), withholdPathText(p) != p; sensitive || withheld {
				t.Fatalf("path wrongly flagged: sensitive=%v withheld=%v", sensitive, withheld)
			}
		})
	}
}

// TestPathTextSensitive_StillFlagsCredentials regresses the named-vendor
// patterns: a path whose basename or directory carries an actual
// credential-shaped fragment must STILL trip. The 40-char prose net is
// dropped, not the named ones. Each fixture is a path a reviewer might
// plausibly put into a `files_touched` list, including the token fragment
// they tripped to catch.
func TestPathTextSensitive_StillFlagsCredentials(t *testing.T) {
	cases := []struct {
		name string
		path string
		want bool
	}{
		{"github PAT in path", "internal/ghp_abcdefghijklmnopqrstuvwxyzthing/auth.go", true},
		{"openai key in path", "scripts/sk-or-v1-abcdefghijklmnopqrstuvwxyz/run.ts", true},
		{"AWS access key id", "deploy/AKIA1234567890123456.tf", true},
		{"JWT in path", "edge/jwt/eyJabc.tok.sign_part_only_longer_than_50_chars", true},
		{"private key block", "aux/-----BEGIN RSA PRIVATE KEY-----dump.txt", true},
		{"credential URL", "scripts/https_user_password_example_com", false},
		{"token = in path", "build/?token=verysecretvalue/file.ts", true},
		{"plain long absolute path", "/usr/local/share/some/very/very/long/path-name/no-cred/file.txt", false},
		{"empty path", "", false},
		{"normal 5-letter file", "apps/foo/main.go", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tenantPathTextSensitive(tc.path)
			if got != tc.want {
				t.Fatalf("tenantPathTextSensitive(%q) = %v, want %v", tc.path, got, tc.want)
			}
		})
	}
}

// TestWithholdSummaryText_ProseKeeps40CharRun pins that the prose
// detector (used for Narrative, CoverageGaps, and lens/classification
// strings) retains the 40-char alphanum run. Removing it would weaken
// a secrets safety net for user-generated prose; this test commits to
// keeping it.
func TestWithholdSummaryText_ProseKeeps40CharRun(t *testing.T) {
	for _, v := range []string{
		"sk-or-v1-abcdefghijklmnopqrstuvwxyz",
		"ghp_abcdefghijklmnopqrstuvwxyz",
		"github_pat_abcdefghijklmnopqrstuvwxyz",
		"AKIA1234567890123456",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature_part_long_enough",
		"a-very-long-random-looking-string-with-60-chars-or-so-1234567890",
	} {
		if !tenantTextSensitive(v) {
			t.Errorf("prose detector missed %q", v)
		}
	}
}

// TestTenantRunSummary_LiveRow_BOOP895 drives the projection with the
// exact pr_summaries column values for `boop-qubitquilt-boop-895-ea28771`
// and asserts the projection now succeeds. Before this fix, the
// projection returned errInvalidTenantSummary because files_touched[1..5]
// matched the 40-char alphanum run.
func TestTenantRunSummary_LiveRow_BOOP895(t *testing.T) {
	su := store.PRSummary{
		RunID:              "boop-qubitquilt-boop-895-ea28771",
		TenantID:           "qubitquilt",
		HeadSHA:            "ea28771f57ed7d3cd4bf4c1e667a6f5de80c6a79",
		Verdict:            "medium",
		Classification:     json.RawMessage(`{"type":"feature","confidence":"medium"}`),
		Lenses:             `{"run": ["api-surface", "unhandled-failures", "test-gap-taxonomy", "assertion-intent", "clarity-patterns"], "failed": [], "skipped": []}`,
		FindingsBySeverity: `{"info": 3, "blocking": 1, "optional": 6, "follow-up": 6}`,
		FilesTouched:       `["e2e-codecept/state-contrast.test.mjs", "packages/ui/scripts/check-avatar-contrast.ts", "packages/ui/scripts/check-focus-contrast.ts", "packages/ui/scripts/check-state-contrast.ts", "packages/ui/scripts/contrast-math.ts", "packages/ui/scripts/contrast-negative-control.html"]`,
		CoverageGaps:       `[]`,
		FailedExperts:      `[]`,
		Narrative:          "Ruh-roh. The exit-code split is the right shape.",
	}
	out, err := tenantRunSummaryProjection(su)
	if err != nil {
		t.Fatalf("projection failed for the BOOP-895 row: %v", err)
	}
	if out.Verdict != "medium" || len(out.Lenses.Run) != 5 ||
		out.FindingsBySeverity["follow-up"] != 6 || out.FindingsBySeverity["blocking"] != 1 {
		t.Fatalf("projection lost structured fields: %s", mustMarshal(t, out))
	}
	if out.FilesTouched == nil || len(*out.FilesTouched) != 6 {
		t.Fatalf("projected files length: %s", mustMarshal(t, out))
	}
	for _, f := range *out.FilesTouched {
		if f == "[withheld]" {
			t.Fatalf("path wrongly withheld: %v", *out.FilesTouched)
		}
	}
}

func mustMarshal(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}
