package webhook

// BOOP-19: the runner flushes one end-of-run artifact
// index bundle through the same presign→PUT→index path, so
// the kind whitelist carries `index` alongside the five
// artifact kinds BOOP-18 defined. A run index wearing the
// `telemetry` label would be indistinguishable from real
// telemetry in the dashboard's artifact list (BOOP-38).
//
// BOOP-136: the persisted run log lands as kind `logs` —
// the whitelist covers it on the presign / index / tenant
// download paths alike (one map, one validateArtifactKind).
//
// Pinned at the validation level: the whitelist covers both
// presign and index endpoints.

import "testing"

func TestArtifactKind_IndexAccepted(t *testing.T) {
	if err := validateArtifactKind("index"); err != nil {
		t.Fatalf("kind \"index\": %v", err)
	}
	if err := validateArtifactKind("logs"); err != nil {
		t.Fatalf("kind \"logs\" (BOOP-136): %v", err)
	}
	if err := validateArtifactKind("expert_failure"); err != nil {
		t.Fatalf("kind \"expert_failure\" (BOOP-433): %v", err)
	}
	if err := validateArtifactKind("manifest"); err != nil {
		t.Fatalf("kind \"manifest\" (#1003): %v", err)
	}
	for _, k := range []string{"prompt", "response", "diff", "tool_invocation", "telemetry"} {
		if err := validateArtifactKind(k); err != nil {
			t.Errorf("kind %q: %v", k, err)
		}
	}
}

func TestArtifactKind_UnknownRejected(t *testing.T) {
	for _, k := range []string{"", "indexx", "INDEX", "manifests"} {
		if err := validateArtifactKind(k); err == nil {
			t.Errorf("kind %q: accepted, want rejected", k)
		}
	}
}
