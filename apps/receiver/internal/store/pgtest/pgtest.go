// Package pgtest gives each test its own Postgres database,
// cloned from a template that is migrated once per test
// process.
//
// Before this package, every store-backed test created a
// schema and re-ran the whole migration chain inside it, so
// each test paid for 53 migrations plus a database-wide
// advisory lock shared by every package running at the same
// time. The suite's cost therefore grew with every landed
// migration, and it was the slowest check in the repo.
//
// The template costs one full migration run per process; each
// test then pays a CREATE DATABASE ... TEMPLATE copy (tens of
// milliseconds on an empty schema) and a DROP on cleanup.
// Isolation is stronger than the schema approach: a test can
// no longer see another test's tables at all, so a crashed
// cleanup cannot leak rows into the next run.
//
// This package deliberately imports nothing from
// internal/store. The store's own tests cannot import
// storetest (that package imports store, so the dependency
// would cycle), but they can import this one and pass
// store.Open as the Migrate callback. storetest is a thin
// wrapper over it.
package pgtest

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// EnvTestDatabaseURL is the database instance the per-test
// databases are created in. CI provides a postgres:16-alpine
// sidecar (build-receiver.yaml); locally `make dev-db` or a
// disposable container on a non-dev port.
//
// The role in the DSN needs CREATEDB: the postgres image's
// POSTGRES_USER is a superuser, so the CI and README
// containers already satisfy this.
const EnvTestDatabaseURL = "BOOP_TEST_DATABASE_URL"

// Migrate brings the database at dsn to the current schema
// and closes it before returning. It runs once per test
// process, against the template.
//
// It must not leave a connection open: Postgres refuses to
// copy a template that any session is using, so a leaked pool
// would fail every clone.
type Migrate func(ctx context.Context, dsn string) error

// namePrefix marks every database this package owns, so a
// stale one is identifiable and the janitor can find it.
const namePrefix = "booptest_"

// staleAfter is how long a database this package created may
// survive before the janitor drops it. A crashed run cannot
// clean up after itself, and a local instance would otherwise
// accumulate a database per test forever. The window is far
// longer than any suite run (CI's test job times out at 10
// minutes), so a live run is never touched.
const staleAfter = 2 * time.Hour

// maxIdentifier is Postgres' limit for an unquoted
// identifier; longer names are silently truncated by the
// server, which would make the drop target ambiguous.
const maxIdentifier = 63

var (
	// once guards the template: the first test in the process
	// creates it, every later test reuses it.
	once     sync.Once
	tmplName string
	tmplErr  error

	nameSanitizer = regexp.MustCompile(`[^a-zA-Z0-9]+`)
)

// Fresh returns a DSN for a database cloned from this
// process's migrated template. The database is dropped when
// the test finishes.
//
// Every test that needs an empty, current schema calls this
// once and opens the store against the returned DSN.
func Fresh(t *testing.T, migrate Migrate) string {
	t.Helper()
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		t.Fatalf("pgtest: %s is required (per-test clone database)", EnvTestDatabaseURL)
	}
	if migrate == nil {
		t.Fatal("pgtest: Fresh needs a Migrate callback")
	}

	once.Do(func() {
		tmplName, tmplErr = createTemplate(base, migrate)
	})
	if tmplErr != nil {
		t.Fatalf("pgtest: template: %v", tmplErr)
	}

	name := nameFor(t)
	if err := createDatabase(base, name, tmplName); err != nil {
		t.Fatalf("pgtest: clone %s: %v", name, err)
	}
	t.Cleanup(func() {
		if err := dropDatabase(base, name); err != nil {
			// A leaked database is not a test failure: the
			// next run's janitor collects it. Say so, because
			// a leak on every run is a defect worth seeing.
			t.Logf("pgtest: drop %s: %v (the janitor will collect it)", name, err)
		}
	})
	return replaceDatabase(base, name)
}

// createTemplate builds the migrated template database and
// prunes anything this package left behind on an earlier
// run.
func createTemplate(base string, migrate Migrate) (string, error) {
	// Housekeeping: a stale database that cannot be dropped
	// right now (another run still finishing it) must not fail
	// this run. The next process retries.
	_ = pruneStale(base)
	name := newName("tmpl")
	if err := createDatabase(base, name, ""); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := migrate(ctx, replaceDatabase(base, name)); err != nil {
		_ = dropDatabase(base, name)
		return "", fmt.Errorf("migrate template: %w", err)
	}
	return name, nil
}

// createDatabase runs CREATE DATABASE, optionally cloning
// template.
func createDatabase(base, name, template string) error {
	stmt := "CREATE DATABASE " + quoteIdent(name)
	if template != "" {
		stmt += " TEMPLATE " + quoteIdent(template)
	}
	return execAdmin(base, stmt)
}

// dropDatabase removes a database. FORCE disconnects any
// session still attached, which is what makes cleanup
// reliable when a test's own pool has not finished closing.
//
// FORCE needs Postgres 13+; CI and the documented local
// container are both 16.
func dropDatabase(base, name string) error {
	return execAdmin(base, "DROP DATABASE IF EXISTS "+quoteIdent(name)+" WITH (FORCE)")
}

// Cleanup drops this process's template database. TestMain
// calls it after m.Run, so a normal run leaves nothing
// behind; a crashed process leaves one template, which the
// next run's janitor collects.
//
// Every test package that reaches Fresh (directly or through
// storetest) carries a TestMain for this. Clones are dropped
// per test, so only the template needs the process hook.
func Cleanup() {
	if tmplName == "" {
		return
	}
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		return
	}
	if err := dropDatabase(base, tmplName); err != nil {
		// TestMain has no *testing.T to report through, and a
		// stuck template must not change the suite's exit code.
		fmt.Fprintf(os.Stderr, "pgtest: drop template %s: %v\n", tmplName, err)
	}
	tmplName = ""
}

// pruneStale drops databases this package created more than
// staleAfter ago. Timestamps come out of the name, so no
// extra bookkeeping table is needed.
func pruneStale(base string) error {
	db, err := sql.Open("pgx", base)
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	rows, err := db.QueryContext(ctx,
		`SELECT datname FROM pg_database WHERE datname LIKE $1`, namePrefix+"%")
	if err != nil {
		return err
	}
	var stale []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			_ = rows.Close()
			return err
		}
		if created, ok := createdFromName(name); ok && time.Since(created) > staleAfter {
			stale = append(stale, name)
		}
	}
	err = rows.Err()
	_ = rows.Close()
	if err != nil {
		return err
	}
	for _, name := range stale {
		_ = dropDatabase(base, name)
	}
	return nil
}

// execAdmin runs one statement against the base database,
// which is where CREATE/DROP DATABASE must be issued from.
func execAdmin(base, stmt string) error {
	db, err := sql.Open("pgx", base)
	if err != nil {
		return err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err = db.ExecContext(ctx, stmt)
	return err
}

// nameFor derives the per-test database name:
// booptest_<ts36>_<rand>_<testname>. The random suffix keeps
// subtests and parallel packages apart; the test name keeps a
// leaked database attributable to the test that made it.
func nameFor(t *testing.T) string {
	name := nameSanitizer.ReplaceAllString(t.Name(), "_")
	name = strings.Trim(strings.ToLower(name), "_")
	if name == "" {
		name = "test"
	}
	head := namePrefix + timestamp() + "_" + randomHex(3) + "_"
	room := maxIdentifier - len(head)
	if len(name) > room {
		name = name[:room]
	}
	return head + name
}

// newName builds a name for a database this package owns
// that is not tied to a test (the template).
func newName(kind string) string {
	return namePrefix + timestamp() + "_" + kind + "_" + randomHex(3)
}

// timestamp is the current unix time in base 36. Seven
// characters cover every second until the year 5138.
func timestamp() string {
	return strconv.FormatInt(time.Now().Unix(), 36)
}

// createdFromName recovers the creation time encoded in a
// name this package produced. A name that does not parse was
// not made here, so it is left alone.
func createdFromName(name string) (time.Time, bool) {
	rest := strings.TrimPrefix(name, namePrefix)
	ts, _, ok := strings.Cut(rest, "_")
	if !ok || ts == "" {
		return time.Time{}, false
	}
	secs, err := strconv.ParseInt(ts, 36, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(secs, 0), true
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// quoteIdent quotes a Postgres identifier.
func quoteIdent(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

// replaceDatabase points dsn at another database, keeping
// every other parameter. Both the URL form the docs and CI
// use and the keyword/value form pgx also accepts are
// handled.
func replaceDatabase(dsn, name string) string {
	if strings.Contains(dsn, "://") {
		u, err := url.Parse(dsn)
		if err == nil {
			u.Path = "/" + name
			u.RawPath = ""
			return u.String()
		}
	}
	fields := strings.Fields(dsn)
	replaced := false
	for i, f := range fields {
		if strings.HasPrefix(f, "dbname=") {
			fields[i] = "dbname=" + name
			replaced = true
		}
	}
	if !replaced {
		fields = append(fields, "dbname="+name)
	}
	return strings.Join(fields, " ")
}
