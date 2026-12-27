package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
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
	dsn = withTimeZoneUTC(dsn)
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

func isPostgresURI(dsn string) bool {
	return strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://")
}

func splitURIQuery(dsn string) (prefix, query, suffix string, hasQuery bool) {
	start := 0
	if idx := strings.Index(dsn, "://"); idx >= 0 {
		start = idx + 3
	}
	end := len(dsn)
	if fragIdx := strings.IndexByte(dsn[start:], '#'); fragIdx >= 0 {
		end = start + fragIdx
		suffix = dsn[end:]
	}
	qIdx := strings.IndexByte(dsn[start:end], '?')
	if qIdx < 0 {
		return dsn[:end], "", suffix, false
	}
	qPos := start + qIdx
	return dsn[:qPos], dsn[qPos+1 : end], suffix, true
}

func uriQueryKey(seg string) string {
	rawKey := seg
	if eq := strings.IndexByte(seg, '='); eq >= 0 {
		rawKey = seg[:eq]
	}
	if unescaped, err := url.PathUnescape(rawKey); err == nil {
		return unescaped
	}
	return rawKey
}

type conninfoToken struct {
	key string
	raw string
}

func isConninfoSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\v' || b == '\f'
}

// splitConninfoTokens splits a libpq keyword/value connection string
// into its individual tokens while preserving single-quoted values
// and backslash escapes verbatim.
func splitConninfoTokens(dsn string) []conninfoToken {
	var tokens []conninfoToken
	n := len(dsn)
	i := 0
	for i < n {
		for i < n && isConninfoSpace(dsn[i]) {
			i++
		}
		if i >= n {
			break
		}
		start := i
		keyStart := i
		for i < n && !isConninfoSpace(dsn[i]) && dsn[i] != '=' {
			i++
		}
		key := dsn[keyStart:i]
		for i < n && isConninfoSpace(dsn[i]) {
			i++
		}
		if i < n && dsn[i] == '=' {
			i++
			for i < n && isConninfoSpace(dsn[i]) {
				i++
			}
			if i < n && dsn[i] == '\'' {
				i++
				for i < n {
					if dsn[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if dsn[i] == '\'' {
						i++
						break
					}
					i++
				}
			} else {
				for i < n && !isConninfoSpace(dsn[i]) {
					if dsn[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					i++
				}
			}
		}
		tokens = append(tokens, conninfoToken{key: key, raw: dsn[start:i]})
	}
	return tokens
}

// pgxTimeZoneParam is the pgx runtime parameter Store.Open appends so
// timestamptz scans match RFC3339. pgxOnlyDSNParams is the single
// source of truth for pgx-only runtime parameters that pgDumpDSN
// strips before invoking libpq's pg_dump.
const pgxTimeZoneParam = "TimeZone"

var pgxOnlyDSNParams = []string{pgxTimeZoneParam}

func isPgxOnlyDSNParam(key string) bool {
	for _, p := range pgxOnlyDSNParams {
		if strings.EqualFold(key, p) {
			return true
		}
	}
	return false
}

// withTimeZoneUTC appends TimeZone=UTC to dsn for pgx when no
// timezone parameter is already present, supporting both URI and
// keyword/value DSNs.
func withTimeZoneUTC(dsn string) string {
	param := pgxTimeZoneParam + "=UTC"
	if isPostgresURI(dsn) {
		prefix, query, suffix, hasQuery := splitURIQuery(dsn)
		if hasQuery {
			for _, seg := range strings.Split(query, "&") {
				if seg != "" && strings.EqualFold(uriQueryKey(seg), pgxTimeZoneParam) {
					return dsn
				}
			}
			if query == "" {
				return prefix + "?" + param + suffix
			}
			return prefix + "?" + query + "&" + param + suffix
		}
		return prefix + "?" + param + suffix
	}
	for _, tok := range splitConninfoTokens(dsn) {
		if strings.EqualFold(tok.key, pgxTimeZoneParam) {
			return dsn
		}
	}
	trimmed := strings.TrimRight(dsn, " \t\n\r\v\f")
	if trimmed == "" {
		return param
	}
	return trimmed + " " + param
}

// pgDumpDSN strips the pgx-only runtime parameters listed in
// pgxOnlyDSNParams (notably TimeZone, which withTimeZoneUTC appends
// for pgx) from dsn before handing it to libpq's pg_dump.
func pgDumpDSN(dsn string) string {
	if isPostgresURI(dsn) {
		prefix, query, suffix, hasQuery := splitURIQuery(dsn)
		if !hasQuery {
			return dsn
		}
		parts := strings.Split(query, "&")
		kept := make([]string, 0, len(parts))
		for _, seg := range parts {
			if seg == "" {
				continue
			}
			if isPgxOnlyDSNParam(uriQueryKey(seg)) {
				continue
			}
			kept = append(kept, seg)
		}
		if len(kept) == 0 {
			return prefix + suffix
		}
		return prefix + "?" + strings.Join(kept, "&") + suffix
	}
	tokens := splitConninfoTokens(dsn)
	kept := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		if isPgxOnlyDSNParam(tok.key) {
			continue
		}
		kept = append(kept, tok.raw)
	}
	return strings.Join(kept, " ")
}

// RedactedDSN renders a data source name for a log line: the
// scheme, host (with port), and database path only. Userinfo,
// passwords, query parameters, and fragments never appear in
// the output, so a value produced here is safe to log even
// when the DSN carries credentials (BOOP-1562: the receiver's
// startup line used to print BOOP_DATABASE_URL verbatim).
//
// A value that is not a URL degrades without echoing the raw
// input, which could be a keyword/value DSN carrying a
// password: keyword form collapses to a fixed label, and a
// plain path (the SQLite-era DBPath) reduces to its base
// name with any query suffix dropped.
func RedactedDSN(dsn string) string {
	dsn = strings.TrimSpace(dsn)
	if dsn == "" {
		return ""
	}
	if strings.Contains(dsn, "://") {
		u, err := url.Parse(dsn)
		if err != nil || u.Scheme == "" {
			return "<redacted-dsn>"
		}
		// u.Host excludes userinfo; query and fragment are
		// dropped by construction. EscapedPath keeps an
		// encoded ? or # in the database name escaped, so
		// no literal delimiter re-emerges in the output.
		return u.Scheme + "://" + u.Host + u.EscapedPath()
	}
	if strings.Contains(dsn, "=") {
		// Keyword/value DSN (host=... password=...): the raw
		// form can carry a password, so nothing of it is logged.
		return "<redacted-dsn>"
	}
	path := dsn
	if idx := strings.IndexAny(path, "?#"); idx >= 0 {
		path = path[:idx]
	}
	return filepath.Base(path)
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
