package main

import (
	"os"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// TestBOOP1562_DataLayerEnabledLogIsRedacted pins the emission
// site itself (#1562): logDataLayerEnabled is the function
// main calls for the "data layer enabled" boot line, and for
// a Config built the way main builds it — DBPath from a
// password-bearing BOOP_DATABASE_URL — the captured log's
// database attribute is the redacted identifier, with no
// credential substrings anywhere in the emitted output.
// Reverting the emission to the raw DBPath fails this test.
// The redactor contract itself is pinned in internal/store.
func TestBOOP1562_DataLayerEnabledLogIsRedacted(t *testing.T) {
	t.Setenv("BOOP_DATABASE_URL", "postgres://boop:s3cret@db.internal:5432/boop?sslmode=disable")

	cfg := webhook.Config{DBPath: os.Getenv("BOOP_DATABASE_URL")}
	logger, buf := captureLogger()
	logDataLayerEnabled(logger, cfg)

	var row map[string]any
	for _, r := range logRows(t, buf) {
		if r["msg"] == "data layer enabled" {
			row = r
		}
	}
	if row == nil {
		t.Fatalf("no data layer enabled line in captured log: %q", buf.String())
	}

	got := stringField(t, row, "database")
	want := "postgres://db.internal:5432/boop"
	if got != want {
		t.Errorf("data layer enabled database attribute = %q, want %q", got, want)
	}
	for _, bad := range []string{"s3cret", "boop:", "@", "sslmode"} {
		if strings.Contains(buf.String(), bad) {
			t.Errorf("captured log leaks %q: %s", bad, buf.String())
		}
	}
}
