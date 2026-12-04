package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// Open returns a Store backed by Postgres at dsn (BOOP-47).
// The DSN is the standard
// postgres://user:pass@host:port/dbname?sslmode=disable form.
//
// The driver is pgx/v5 via its database/sql bridge (stdlib):
// the whole store layer keeps speaking database/sql, and the
// pool below is the pgx-equivalent of the old SQLite pool
// caps. The session timezone is pinned to UTC in the DSN so
// TIMESTAMPTZ reads render RFC3339-compatible text — the
// store layer persists UTC end to end.
//
// Pool sizing mirrors the ticket (290b): MaxConns 10,
// MinConns 2, lifetime 30m. The receiver is one process; ten
// connections is plenty for the dashboard + webhook + admin
// workloads.
func Open(ctx context.Context, dsn string) (*Store, error) {
	if dsn == "" {
		return nil, fmt.Errorf("store: empty dsn")
	}
	// TimeZone=UTC pins the wire text format for timestamptz
	// columns (the store's RFC3339 contract); the rest of
	// the DSN is the caller's.
	if !containsParam(dsn, "TimeZone") {
		sep := "?"
		if hasQuery(dsn) {
			sep = "&"
		}
		dsn += sep + "TimeZone=UTC"
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open: %w", err)
	}
	db.SetMaxOpenConns(10)
	db.SetMaxIdleConns(2)
	db.SetConnMaxLifetime(30 * time.Minute)

	pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := db.PingContext(pingCtx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: ping: %w", err)
	}
	if err := applyMigrations(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: migrate: %w", err)
	}
	s := &Store{db: db, dsn: dsn}
	if err := s.logStartupInfo(ctx); err != nil {
		// A failure to log the version info is not fatal —
		// the database is open and migrated. Log and move on.
		slog.Warn("store: startup info partial", "err", err)
	}
	return s, nil
}

// OpenFromEnv opens the store from BOOP_DATABASE_URL (290b).
// main.go calls this at boot; an unset or empty env var is an
// error — a receiver without a database has no data layer.
func OpenFromEnv(ctx context.Context) (*Store, error) {
	dsn := DatabaseURLFromEnv()
	if dsn == "" {
		return nil, fmt.Errorf("store: BOOP_DATABASE_URL is required (Postgres DSN)")
	}
	return Open(ctx, dsn)
}

// EnvDatabaseURL is the environment variable carrying the
// Postgres DSN (BOOP-47).
const EnvDatabaseURL = "BOOP_DATABASE_URL"

// DatabaseURLFromEnv reads the DSN env var.
func DatabaseURLFromEnv() string { return envOrEmpty(EnvDatabaseURL) }

func envOrEmpty(k string) string { return os.Getenv(k) }

func hasQuery(dsn string) bool {
	// Skip scheme:// — the first '?' after "://" is the
	// query start.
	for i := 0; i < len(dsn); i++ {
		switch dsn[i] {
		case '?':
			return true
		case '/':
			if i+2 < len(dsn) && dsn[i+1] == '/' {
				i += 2
			}
		}
	}
	return false
}

func containsParam(dsn, key string) bool {
	i := hasQueryIdx(dsn)
	if i < 0 {
		return false
	}
	for _, kv := range splitQuery(dsn[i+1:]) {
		if len(kv) >= len(key) && kv[:len(key)] == key &&
			(len(kv) == len(key) || kv[len(key)] == '=') {
			return true
		}
	}
	return false
}

func hasQueryIdx(dsn string) int {
	for i := 0; i < len(dsn); i++ {
		switch dsn[i] {
		case '?':
			return i
		case '/':
			if i+2 < len(dsn) && dsn[i+1] == '/' {
				i += 2
			}
		}
	}
	return -1
}

func splitQuery(q string) []string {
	var out []string
	start := 0
	for i := 0; i < len(q); i++ {
		if q[i] == '&' {
			out = append(out, q[start:i])
			start = i + 1
		}
	}
	return append(out, q[start:])
}

// OpenAdmin returns a raw *sql.DB against the base DSN
// WITHOUT the migration runner — the storetest package uses
// it to create/drop per-test schemas. Production code should
// not need it.
func OpenAdmin(ctx context.Context, dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

// Store is the receiver's persistent record of runs and
// telemetry. All exported methods are safe for concurrent use.
// Internally it holds a *sql.DB; the per-method lock story is
// the database's, not ours (database/sql manages the connection
// pool, and Postgres handles cross-connection consistency —
// the SQLite single-writer caveat is gone).
//
// dsn is kept on the struct for diagnostics; production code
// should not branch on it.
type Store struct {
	db  *sql.DB
	dsn string

	// bundleCatalog is the concern-bundle catalog the store was
	// seeded with (BOOP-1369).
	//
	// The seed file is read once, at boot, and the parsed entries
	// are handed to the store: the store never parses the file, so a
	// seed shape change fails at boot instead of inside a request.
	// The resolved set still has to know the catalog at request
	// time — a row the catalog dropped must not resolve — so the
	// store keeps what it was seeded with and reads it from here.
	//
	// Written once at boot, read on every resolve, so the lock is a
	// read lock almost always.
	bundleMu      sync.RWMutex
	bundleCatalog []ConcernBundleSeedEntry
}

// DB exposes the underlying *sql.DB. Tests use it to run
// hand-written SQL against the same database the package is
// operating on; production code should not need it.
func (s *Store) DB() *sql.DB { return s.db }

// Path is a legacy name kept for the /health?deep=1 handler
// and diagnostic logging; on Postgres it reports the
// database name, not a file path.
func (s *Store) Path() string { return s.databaseName() }

// Close releases the connection pool. Safe to call multiple times.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// databaseName extracts the current_database() name from the
// DSN path component. Best-effort: a DSN without a path
// yields "(unknown)".
func (s *Store) databaseName() string {
	if s == nil {
		return ""
	}
	rest := s.dsn
	if i := indexOf(rest, "://"); i >= 0 {
		rest = rest[i+3:]
	}
	if i := indexOf(rest, "/"); i >= 0 {
		rest = rest[i+1:]
	} else {
		return "(unknown)"
	}
	if i := indexOf(rest, "?"); i >= 0 {
		rest = rest[:i]
	}
	if rest == "" {
		return "(unknown)"
	}
	return rest
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

// logStartupInfo prints the schema version, the database
// name, and the row counts. The point is to make a
// misconfigured database obvious in the receiver's first log
// line: a half-applied migration set (schema_migrations
// behind currentSchemaVersion) or an unexpectedly empty
// runs table after a re-point shows up here before the
// dashboard ever asks for data.
func (s *Store) logStartupInfo(ctx context.Context) error {
	if s == nil || s.db == nil {
		return fmt.Errorf("store: nil")
	}
	lctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	var version int
	if err := s.db.QueryRowContext(lctx,
		`SELECT COALESCE(MAX(version), 0) FROM `+migrationHistoryTable).Scan(&version); err != nil {
		return err
	}
	stats, _ := s.Stats(lctx)
	slog.Info("store: opened",
		"database", s.databaseName(),
		"schema_version", version,
		"current", currentSchemaVersion,
		"runs", stats.Runs,
		"telemetry", stats.Telemetry,
	)
	return nil
}
