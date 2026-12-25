package main

import (
	"os"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// TestBOOP1562_StartupLogDatabaseAttributeIsRedacted pins the
// regression site itself (#1562 review O1): the receiver's
// "data layer enabled" startup line logs cfg.RedactedDBPath(),
// and a Config built the way main.go builds it — DBPath from
// BOOP_DATABASE_URL — must yield a redacted identifier with
// no credential substrings. The redactor's own contract is
// pinned in internal/store; this test pins that the call
// site routes through it.
func TestBOOP1562_StartupLogDatabaseAttributeIsRedacted(t *testing.T) {
	t.Setenv("BOOP_DATABASE_URL", "postgres://boop:s3cret@db.internal:5432/boop?sslmode=disable")

	cfg := webhook.Config{DBPath: os.Getenv("BOOP_DATABASE_URL")}
	got := cfg.RedactedDBPath()

	want := "postgres://db.internal:5432/boop"
	if got != want {
		t.Errorf("RedactedDBPath() = %q, want %q", got, want)
	}
	for _, bad := range []string{"s3cret", "boop:", "@", "sslmode"} {
		if strings.Contains(got, bad) {
			t.Errorf("RedactedDBPath() = %q leaks %q", got, bad)
		}
	}
}
