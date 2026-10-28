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
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// newBackupTestStore builds a Store whose db handle is lazy (sql.Open
// never connects until first use) and whose dsn is what the fake
// pg_dump receives. Backup only reads s.dsn and checks s.db for nil,
// so the invocation is exercisable without a database.
func newBackupTestStore(t *testing.T, dsn string) *Store {
	t.Helper()
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open lazy handle: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return &Store{db: db, dsn: dsn}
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
	putFakePgDump(t, bin, `printf 'dump-of:%s' "$4" > "$3"`)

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

	// The dump the fake wrote: proves the store's DSN traveled to
	// pg_dump as the last argument — the plumbing the real connect
	// depends on.
	out, readErr := os.ReadFile(res.Path)
	if readErr != nil {
		t.Fatalf("read dump %s: %v", res.Path, readErr)
	}
	if !strings.Contains(string(out), dsn) {
		t.Errorf("dump content = %q, want the store DSN passed to pg_dump", out)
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
