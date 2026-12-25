package store

import (
	"strings"
	"testing"
)

// TestBOOP1562_RedactedDSNNeverLeaksCredentials pins the log
// redaction contract (#1562): a password-bearing DSN must
// never appear in the rendered identifier — no userinfo, no
// password, no query parameters — while scheme, host (with
// port), and database name survive so an operator can still
// tell which database the receiver connected to.
func TestBOOP1562_RedactedDSNNeverLeaksCredentials(t *testing.T) {
	cases := []struct {
		name string
		dsn  string
		want string
		// forbidden substrings that must not appear anywhere
		// in the output, beyond the exact-match check.
		forbidden []string
	}{
		{
			name:      "password with port and query",
			dsn:       "postgres://boop:s3cret@db.internal:5432/boop?sslmode=disable",
			want:      "postgres://db.internal:5432/boop",
			forbidden: []string{"s3cret", "boop:", "@", "sslmode"},
		},
		{
			name:      "password without port",
			dsn:       "postgres://boop:s3cret@dbhost/boop",
			want:      "postgres://dbhost/boop",
			forbidden: []string{"s3cret", "@"},
		},
		{
			name:      "password in query parameters",
			dsn:       "postgres://boop:s3cret@dbhost/boop?sslmode=disable&password=hunter2",
			want:      "postgres://dbhost/boop",
			forbidden: []string{"s3cret", "hunter2", "password", "sslmode"},
		},
		{
			name:      "postgresql scheme preserved",
			dsn:       "postgresql://boop:s3cret@db.internal:5432/boop",
			want:      "postgresql://db.internal:5432/boop",
			forbidden: []string{"s3cret", "@"},
		},
		{
			name:      "percent-encoded password",
			dsn:       "postgres://boop:s3%40cret%3Aword@db.internal/boop",
			want:      "postgres://db.internal/boop",
			forbidden: []string{"s3%40cret", "s3@cret:word", "@"},
		},
		{
			// F1 (#1562 review): u.Path is percent-decoded,
			// so rendering it would re-emit a literal ? —
			// a query delimiter — from an encoded database
			// name. EscapedPath keeps %3F escaped.
			name:      "encoded question mark in database name stays escaped",
			dsn:       "postgres://boop:s3cret@db.internal:5432/boo%3Fp",
			want:      "postgres://db.internal:5432/boo%3Fp",
			forbidden: []string{"s3cret", "@", "?"},
		},
		{
			name:      "encoded hash in database name stays escaped",
			dsn:       "postgres://boop:s3cret@db.internal/boo%23p",
			want:      "postgres://db.internal/boo%23p",
			forbidden: []string{"s3cret", "@", "#"},
		},
		{
			name:      "unencoded at-sign in password",
			dsn:       "postgres://boop:s3@cret@db.internal/boop",
			want:      "postgres://db.internal/boop",
			forbidden: []string{"s3@cret", "@"},
		},
		{
			name:      "user without password still stripped",
			dsn:       "postgres://boop@db.internal/boop",
			want:      "postgres://db.internal/boop",
			forbidden: []string{"boop@", "@"},
		},
		{
			name:      "no database path",
			dsn:       "postgres://boop:s3cret@db.internal:5432",
			want:      "postgres://db.internal:5432",
			forbidden: []string{"s3cret", "@"},
		},
		{
			name:      "empty host unix socket form",
			dsn:       "postgres:///boop",
			want:      "postgres:///boop",
			forbidden: []string{"@"},
		},
		{
			name:      "malformed URL collapses to fixed label",
			dsn:       "postgres://boop:s3cret@db.internal:badport/boop",
			want:      "<redacted-dsn>",
			forbidden: []string{"s3cret", "db.internal", "@"},
		},
		{
			name:      "keyword value DSN collapses to fixed label",
			dsn:       "host=db.internal user=boop password=hunter2 dbname=boop",
			want:      "<redacted-dsn>",
			forbidden: []string{"hunter2", "password", "db.internal"},
		},
		{
			name: "empty value",
			dsn:  "",
			want: "",
		},
		{
			name:      "plain file path reduces to base name",
			dsn:       "/var/lib/boop/boop.db",
			want:      "boop.db",
			forbidden: []string{"/var/lib/boop/"},
		},
		{
			name: "sqlite memory path",
			dsn:  ":memory:",
			want: ":memory:",
		},
		{
			// A file: URI query carries no credentials, but
			// its '=' makes it indistinguishable from keyword
			// form at a glance, so it takes the same safe
			// fixed-label degradation.
			name:      "file URI with query collapses to fixed label",
			dsn:       "file:/var/lib/boop/boop.db?cache=shared",
			want:      "<redacted-dsn>",
			forbidden: []string{"cache=shared", "/var/lib/boop/", "boop.db"},
		},
		{
			name:      "surrounding whitespace trimmed",
			dsn:       "  postgres://boop:s3cret@db.internal/boop  ",
			want:      "postgres://db.internal/boop",
			forbidden: []string{"s3cret", "@"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := RedactedDSN(tc.dsn)
			if got != tc.want {
				t.Errorf("RedactedDSN(%q) = %q, want %q", tc.dsn, got, tc.want)
			}
			for _, bad := range tc.forbidden {
				if strings.Contains(got, bad) {
					t.Errorf("RedactedDSN(%q) = %q leaks %q", tc.dsn, got, bad)
				}
			}
		})
	}
}
