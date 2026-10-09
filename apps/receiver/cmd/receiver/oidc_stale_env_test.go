package main

// O2: the retired BOOP_ADMIN_OIDC_* env vars.
//
// BOOP-337 dropped the OIDC admin login. An operator upgrading
// with those variables still set in their Secret gets no signal
// from anywhere else — the receiver ignores them, the admin login
// route 503s, and the boot log says only that admin SSO is
// disabled. The warning is the only thing that points at the
// actual cause.

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
)

// captureLogs runs f with a logger writing into buf and returns
// what it logged.
func captureLogs(t *testing.T, f func(*slog.Logger)) string {
	t.Helper()
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	f(logger)
	return buf.String()
}

// A clean environment says nothing — the warning must not fire on
// every boot of a correctly configured receiver.
func TestWarnStaleAdminOIDCEnv_QuietWhenClean(t *testing.T) {
	// t.Setenv restores the previous value on cleanup, so these
	// tests never leak into each other or the developer's shell.
	for _, k := range retiredOIDCEnvKeys {
		t.Setenv(k, "")
	}
	out := captureLogs(t, warnStaleAdminOIDCEnv)
	if strings.Contains(out, "BOOP_ADMIN_OIDC") {
		t.Errorf("warning fired with no stale vars set: %s", out)
	}
}

// A migrated deployment that still carries one retired variable
// gets told exactly which ones to delete.
func TestWarnStaleAdminOIDCEnv_NamesTheStaleVars(t *testing.T) {
	for _, k := range retiredOIDCEnvKeys {
		t.Setenv(k, "")
	}
	t.Setenv("BOOP_ADMIN_OIDC_ISSUER", "https://dex.example.com")
	t.Setenv("BOOP_ADMIN_OIDC_CLIENT_SECRET", "leftover")

	out := captureLogs(t, warnStaleAdminOIDCEnv)

	if !strings.Contains(out, "\"level\":\"WARN\"") {
		t.Errorf("expected a WARN, got: %s", out)
	}
	for _, want := range []string{"BOOP_ADMIN_OIDC_ISSUER", "BOOP_ADMIN_OIDC_CLIENT_SECRET"} {
		if !strings.Contains(out, want) {
			t.Errorf("warning does not name %s: %s", want, out)
		}
	}
	// Only the set ones — naming an unset var sends the operator
	// looking for something that was never there.
	for _, absent := range []string{"BOOP_ADMIN_OIDC_CLIENT_ID", "BOOP_ADMIN_OIDC_REDIRECT_URL"} {
		if strings.Contains(out, absent) {
			t.Errorf("warning names %s, which is not set: %s", absent, out)
		}
	}
	// The message must point at the cause, not just complain.
	if !strings.Contains(out, "GitHub OAuth") {
		t.Errorf("warning does not say what replaced the IdP: %s", out)
	}
}