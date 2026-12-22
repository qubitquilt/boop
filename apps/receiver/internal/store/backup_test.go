package store

// BOOP-436 F1: the backup invocation is automated here with a fake
// pg_dump on PATH — the same seam the runtime uses, since
// exec.CommandContext resolves pg_dump through PATH lookup. The fake
// pins Backup's observable contract without a live Postgres: the
// store's DSN travels to the child as the last argument, the dump
// lands as boop-YYYY-MM-DD.dump in the target dir, keep prunes the
// oldest snapshots, and the loader failure that shipped in production
// (exit 127, libpq unresolved) comes back wrapped with the child's
// own stderr. The real pg_dump against the CI postgres sidecar stays
// an operator check until the runner image ships a postgres client.

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// libpqAllowedParams is PostgreSQL libpq's accepted connection
// parameter keyword set (PQconninfoOptions). Any URI query parameter
// or conninfo key outside this set — notably pgx's TimeZone — causes
// pg_dump to fail before connecting.
var libpqAllowedParams = map[string]struct{}{
	"host":                      {},
	"hostaddr":                  {},
	"port":                      {},
	"dbname":                    {},
	"user":                      {},
	"password":                  {},
	"passfile":                  {},
	"require_auth":              {},
	"channel_binding":           {},
	"connect_timeout":           {},
	"client_encoding":           {},
	"options":                   {},
	"application_name":          {},
	"fallback_application_name": {},
	"keepalives":                {},
	"keepalives_idle":           {},
	"keepalives_interval":       {},
	"keepalives_count":          {},
	"tcp_user_timeout":          {},
	"replication":               {},
	"gssencmode":                {},
	"sslmode":                   {},
	"requiressl":                {},
	"sslnegotiation":            {},
	"sslcompression":            {},
	"sslcert":                   {},
	"sslkey":                    {},
	"sslpassword":               {},
	"sslrootcert":               {},
	"sslcrl":                    {},
	"sslcrldir":                 {},
	"sslsni":                    {},
	"requirepeer":               {},
	"ssl_min_protocol_version":  {},
	"ssl_max_protocol_version":  {},
	"krbsrvname":                {},
	"gsslib":                    {},
	"gssdelegation":             {},
	"service":                   {},
	"target_session_attrs":      {},
	"load_balance_hosts":        {},
}

func assertLibpqDSNValid(t *testing.T, got string) {
	t.Helper()
	if got == "" {
		t.Fatal("pg_dump received empty DSN")
	}
	if isPostgresURI(got) {
		u, err := url.Parse(got)
		if err != nil {
			t.Fatalf("pg_dump DSN is not a valid URI: %v", err)
		}
		for k := range u.Query() {
			if strings.EqualFold(k, "timezone") {
				t.Errorf("pg_dump URI contains disallowed timezone query param %q", k)
				continue
			}
			if _, ok := libpqAllowedParams[k]; !ok {
				t.Errorf("pg_dump URI query param %q is not in libpq allowlist", k)
			}
		}
		return
	}
	for _, tok := range splitConninfoTokens(got) {
		if strings.EqualFold(tok.key, "timezone") {
			t.Errorf("pg_dump conninfo contains disallowed timezone option %q", tok.key)
			continue
		}
		if _, ok := libpqAllowedParams[tok.key]; !ok {
			t.Errorf("pg_dump conninfo key %q is not in libpq allowlist", tok.key)
		}
	}
}

// newBackupTestStore builds a Store whose db handle is lazy (sql.Open
// never connects until first use) and whose dsn carries Open's
// TimeZone=UTC augmentation, mirroring production. Backup only reads
// s.dsn and checks s.db for nil, so the invocation is exercisable
// without a database.
func newBackupTestStore(t *testing.T, dsn string) *Store {
	t.Helper()
	pgxDSN := withTimeZoneUTC(dsn)
	db, err := sql.Open("pgx", pgxDSN)
	if err != nil {
		t.Fatalf("open lazy handle: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return &Store{db: db, dsn: pgxDSN}
}

// putFakePgDump drops a scripted pg_dump into dir and puts dir first
// on PATH, so exec.CommandContext's lookup finds it before any real
// binary. The script runs under /bin/sh with pg_dump's argv: $3 is
// the --file destination, $4 the DSN.
func putFakePgDump(t *testing.T, dir, script string) {
	t.Helper()
	path := filepath.Join(dir, "pg_dump")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatalf("write fake pg_dump: %v", err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestBackupFakePgDumpDSNPlumbingAndPrune(t *testing.T) {
	dsn := "postgres://boop:boop@localhost:1/boop?sslmode=disable"
	bin := t.TempDir()
	putFakePgDump(t, bin, `printf '%s' "$4" > "$3"`)

	s := newBackupTestStore(t, dsn)
	dir := t.TempDir()
	// Two snapshots older than anything the loop would keep: with
	// keep=1 both must go and only today's dump survives. The year
	// 2000 names make the assertion independent of the clock.
	for _, old := range []string{"boop-2000-01-01.dump", "boop-2000-01-02.dump"} {
		if err := os.WriteFile(filepath.Join(dir, old), []byte("old"), 0o644); err != nil {
			t.Fatalf("seed old dump: %v", err)
		}
	}

	res, err := s.Backup(context.Background(), dir, 1)
	if err != nil {
		t.Fatalf("backup: %v", err)
	}

	// The dump the fake wrote: proves the sanitized DSN traveled to
	// pg_dump as the last argument and carries only libpq-valid
	// query parameters (no pgx TimeZone=UTC).
	out, readErr := os.ReadFile(res.Path)
	if readErr != nil {
		t.Fatalf("read dump %s: %v", res.Path, readErr)
	}
	gotDSN := string(out)
	assertLibpqDSNValid(t, gotDSN)
	if gotDSN != dsn {
		t.Errorf("pg_dump DSN = %q, want %q", gotDSN, dsn)
	}
	// The reported byte count is the dump's actual size — a positive
	// check would pass on any wrong number (BOOP-436 F1 on re-review
	// #2: a stat/read race or a stale size must fail here).
	if want := int64(len(out)); res.Bytes != want {
		t.Errorf("Bytes = %d, want %d (the dump's actual size)", res.Bytes, want)
	}
	if res.Pruned != 2 {
		t.Errorf("Pruned = %d, want 2 (both seeded snapshots beyond keep=1)", res.Pruned)
	}

	// Exactly one snapshot remains and it carries the daily name
	// shape. The date itself is not asserted: a run at
	// 23:59:59.999 UTC must not flake the test.
	entries, readErr := os.ReadDir(dir)
	if readErr != nil {
		t.Fatalf("read dir: %v", readErr)
	}
	if len(entries) != 1 {
		t.Fatalf("dir entries = %d, want 1 (today's dump; the rest pruned)", len(entries))
	}
	name := entries[0].Name()
	if matched, _ := regexp.MatchString(`^boop-\d{4}-\d{2}-\d{2}\.dump$`, name); !matched {
		t.Errorf("remaining file = %q, want the boop-YYYY-MM-DD.dump shape", name)
	}
}

func TestBackupPgDumpDSNStripsTimeZoneAndPinsPGTZ(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		wantDSN string
	}{
		{
			name:    "uri without query params",
			input:   "postgres://boop:boop@localhost:1/boop",
			wantDSN: "postgres://boop:boop@localhost:1/boop",
		},
		{
			name:    "uri with sslmode",
			input:   "postgres://boop:boop@localhost:1/boop?sslmode=disable",
			wantDSN: "postgres://boop:boop@localhost:1/boop?sslmode=disable",
		},
		{
			name:    "uri with trailing ampersand drops empty query segment",
			input:   "postgres://boop:boop@localhost:1/boop?sslmode=disable&",
			wantDSN: "postgres://boop:boop@localhost:1/boop?sslmode=disable",
		},
		{
			name:    "uri already carrying TimeZone=UTC",
			input:   "postgres://boop:boop@localhost:1/boop?sslmode=disable&TimeZone=UTC",
			wantDSN: "postgres://boop:boop@localhost:1/boop?sslmode=disable",
		},
		{
			name:    "uri carrying lowercase timezone first",
			input:   "postgres://boop:boop@localhost:1/boop?timezone=America/New_York&sslmode=disable",
			wantDSN: "postgres://boop:boop@localhost:1/boop?sslmode=disable",
		},
		{
			name:    "postgresql scheme preserves percent-encoded password and options",
			input:   "postgresql://boop:p%40ss@localhost:1/boop?sslmode=require&options=-c%20statement_timeout%3D5000&TimeZone=UTC",
			wantDSN: "postgresql://boop:p%40ss@localhost:1/boop?sslmode=require&options=-c%20statement_timeout%3D5000",
		},
		{
			name:    "keyword value without timezone",
			input:   "host=localhost port=5432 user=boop password=boop dbname=boop sslmode=disable",
			wantDSN: "host=localhost port=5432 user=boop password=boop dbname=boop sslmode=disable",
		},
		{
			name:    "keyword value with TimeZone=UTC",
			input:   "host=localhost port=5432 dbname=boop sslmode=disable TimeZone=UTC",
			wantDSN: "host=localhost port=5432 dbname=boop sslmode=disable",
		},
		{
			name:    "keyword value with quoted password and lowercase timezone",
			input:   `host=localhost dbname=boop password='a b\'c' timezone='America/New_York' sslmode=disable`,
			wantDSN: `host=localhost dbname=boop password='a b\'c' sslmode=disable`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			tzFile := filepath.Join(t.TempDir(), "pgtz")
			putFakePgDump(t, bin, `printf '%s' "$PGTZ" > "`+tzFile+`"; printf '%s' "$4" > "$3"`)

			s := newBackupTestStore(t, tc.input)
			dir := t.TempDir()
			res, err := s.Backup(context.Background(), dir, 1)
			if err != nil {
				t.Fatalf("backup: %v", err)
			}

			out, err := os.ReadFile(res.Path)
			if err != nil {
				t.Fatalf("read dump: %v", err)
			}
			gotDSN := string(out)
			assertLibpqDSNValid(t, gotDSN)
			if gotDSN != tc.wantDSN {
				t.Errorf("pg_dump DSN = %q, want %q", gotDSN, tc.wantDSN)
			}

			gotTZ, err := os.ReadFile(tzFile)
			if err != nil {
				t.Fatalf("read PGTZ: %v", err)
			}
			if string(gotTZ) != "UTC" {
				t.Errorf("PGTZ = %q, want %q", string(gotTZ), "UTC")
			}
		})
	}
}

func TestWithTimeZoneUTC(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  string
	}{
		{
			name:  "uri without query",
			input: "postgres://boop:boop@localhost:5432/boop",
			want:  "postgres://boop:boop@localhost:5432/boop?TimeZone=UTC",
		},
		{
			name:  "uri with existing query",
			input: "postgres://boop:boop@localhost:5432/boop?sslmode=disable",
			want:  "postgres://boop:boop@localhost:5432/boop?sslmode=disable&TimeZone=UTC",
		},
		{
			name:  "uri already has TimeZone",
			input: "postgres://boop:boop@localhost:5432/boop?sslmode=disable&TimeZone=UTC",
			want:  "postgres://boop:boop@localhost:5432/boop?sslmode=disable&TimeZone=UTC",
		},
		{
			name:  "uri already has lowercase timezone",
			input: "postgres://boop:boop@localhost:5432/boop?timezone=UTC",
			want:  "postgres://boop:boop@localhost:5432/boop?timezone=UTC",
		},
		{
			name:  "keyword value without timezone",
			input: "host=localhost dbname=boop sslmode=disable",
			want:  "host=localhost dbname=boop sslmode=disable TimeZone=UTC",
		},
		{
			name:  "keyword value already has timezone",
			input: "host=localhost dbname=boop timezone=UTC",
			want:  "host=localhost dbname=boop timezone=UTC",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := withTimeZoneUTC(tc.input); got != tc.want {
				t.Errorf("withTimeZoneUTC(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

func TestBackupFakePgDumpWrapsLoaderFailure(t *testing.T) {
	dsn := "postgres://boop:boop@localhost:1/boop?sslmode=disable"
	bin := t.TempDir()
	// The production failure this ticket shipped with: the loader
	// cannot resolve libpq, pg_dump exits 127 before parsing any
	// argument, and its stderr is the only diagnostic. The wrap must
	// fold that stderr in — it is what made the failure diagnosable
	// from the receiver logs.
	putFakePgDump(t, bin, `echo 'pg_dump: error while loading shared libraries: libpq.so.5: cannot open shared object file' >&2
exit 127`)

	s := newBackupTestStore(t, dsn)
	dir := t.TempDir()

	_, err := s.Backup(context.Background(), dir, 5)
	if err == nil {
		t.Fatal("backup: expected the broken pg_dump to fail the invocation")
	}
	if !strings.Contains(err.Error(), "store: pg_dump:") {
		t.Errorf("err = %v, want the store: pg_dump: wrap", err)
	}
	if !strings.Contains(err.Error(), "libpq.so.5") {
		t.Errorf("err = %v, want the child's loader error folded in", err)
	}

	// No half-written dump: a 127 exits before pg_dump touches the
	// destination, so the failed invocation leaves the dir empty.
	entries, readErr := os.ReadDir(dir)
	if readErr != nil {
		t.Fatalf("read dir: %v", readErr)
	}
	if len(entries) != 0 {
		t.Errorf("dir entries = %d, want 0 (a failed dump writes nothing)", len(entries))
	}
}

func TestBackupFakePgDumpCleansUpPartialTempFileOnFailure(t *testing.T) {
	dsn := "postgres://boop:boop@localhost:1/boop?sslmode=disable"
	bin := t.TempDir()
	// Simulate a mid-dump failure: pg_dump writes partial output to
	// --file ($3) and exits non-zero. Backup must remove the temp
	// file and leave neither a .dump nor a .tmp artifact behind.
	putFakePgDump(t, bin, `printf 'partial-bytes' > "$3"
echo 'pg_dump: error: connection lost mid-copy' >&2
exit 1`)

	s := newBackupTestStore(t, dsn)
	dir := t.TempDir()

	_, err := s.Backup(context.Background(), dir, 5)
	if err == nil {
		t.Fatal("backup: expected mid-dump failure to return an error")
	}
	if !strings.Contains(err.Error(), "connection lost mid-copy") {
		t.Errorf("err = %v, want stderr folded in", err)
	}

	entries, readErr := os.ReadDir(dir)
	if readErr != nil {
		t.Fatalf("read dir: %v", readErr)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Errorf("dir entries = %v, want empty (no partial .dump or .tmp left behind)", names)
	}
}

func TestBackupPgDumpIncludesAllSchemas(t *testing.T) {
	dsn := "postgres://boop:boop@localhost:1/boop?sslmode=disable"
	bin := t.TempDir()
	argsFile := filepath.Join(t.TempDir(), "argv")
	// Record every argument passed to pg_dump (one per line) and write
	// a non-empty payload to the --file destination ($3) so Backup
	// succeeds without a live Postgres.
	putFakePgDump(t, bin, `printf '%s\n' "$@" > "`+argsFile+`"; printf 'dump-bytes' > "$3"`)

	s := newBackupTestStore(t, dsn)
	dir := t.TempDir()
	if _, err := s.Backup(context.Background(), dir, 1); err != nil {
		t.Fatalf("backup: %v", err)
	}

	raw, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read recorded argv: %v", err)
	}
	args := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(args) == 0 {
		t.Fatal("pg_dump received no arguments")
	}

	// DBOS system tables live in the `dbos` schema of the receiver's
	// database (BOOP-530). Any schema-selection (-n/--schema) or
	// schema-exclusion (-N/--exclude-schema) flag on pg_dump would
	// silently omit the `dbos` schema from daily snapshots.
	for _, arg := range args {
		switch {
		case arg == "-n", strings.HasPrefix(arg, "-n"),
			arg == "--schema", strings.HasPrefix(arg, "--schema="),
			arg == "-N", strings.HasPrefix(arg, "-N"),
			arg == "--exclude-schema", strings.HasPrefix(arg, "--exclude-schema="):
			t.Errorf("pg_dump received schema filter/exclusion flag %q (all schemas including dbos must be dumped); full argv = %v", arg, args)
		}
	}
}
