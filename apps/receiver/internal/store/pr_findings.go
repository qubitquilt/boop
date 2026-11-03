package store

// BOOP-120: the PR-scoped finding + summary store. One row per
// (PR, fingerprint) in pr_findings; one row per run that
// produced a structured summary in pr_summaries. Both tables
// are deliberately NOT cascaded from `runs` — `findings` is
// per-run with ON DELETE CASCADE, so the whole history of a
// long-lived PR evaporates at the 365-day sweep. These tables
// carry the PR's finding lifecycle and summaries past that
// sweep instead.
//
// The *_run_id columns are provenance, not integrity: they
// carry no FK for the same reason prior_findings.finding_id
// has none (store/prior_findings.go) — retention prunes runs,
// and an FK would turn a routine prune into a write failure.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// ErrUnknownPRFinding is the sentinel the single-finding
// helpers return when no row matches the
// (tenant, owner, repo, pr_number, fingerprint) key.
var ErrUnknownPRFinding = errors.New("store: unknown pr_finding")

// ErrUnknownPRSummary is the sentinel LatestPRSummary returns
// when the PR has no summary row yet.
var ErrUnknownPRSummary = errors.New("store: unknown pr_summary")

// PRFindingState is a PR finding's lifecycle. `open` is the
// default and means "reported and not yet accounted for";
// `resolved` means a later run classified the same fingerprint
// as fixed; `not-verifiable` means the finding can no longer
// be checked (file deleted, line gone). State is owned by
// BOOP-123's classifier and MarkPRFindingResolved — the upsert
// never writes it.
type PRFindingState string

const (
	PRFindingOpen          PRFindingState = "open"
	PRFindingResolved      PRFindingState = "resolved"
	PRFindingNotVerifiable PRFindingState = "not-verifiable"
)

// validPRFindingState reports whether the state is one of the
// three the schema allows.
func validPRFindingState(s PRFindingState) bool {
	switch s {
	case PRFindingOpen, PRFindingResolved, PRFindingNotVerifiable:
		return true
	}
	return false
}

// PRFindingSeverities is the canonical severity ladder — the
// runner's SEVERITY_ORDER (apps/runner/src/types.ts), most severe
// first. It is THE receiver-side list (review F2 on BOOP-481): the
// filtered reads validate against it, the fix-prompt handler parses
// its ?severity= filter against it, and the renderer orders by its
// index. A rename lands here and reaches every consumer; the
// generated OpenAPI enum is the one copy this package cannot reach
// (the spec owns that one, and a rename there regenerates it).
var PRFindingSeverities = []string{"blocking", "follow-up", "optional", "info"}

// PRFindingIdentity chooses the stable identity for a row: the
// line-independent BOOP-301 key when the runner supplied one, the v1
// fingerprint otherwise. The open-set wire and the thread mapping both
// read this one decision instead of restating it.
func PRFindingIdentity(fingerprint, findingKey string) string {
	if findingKey != "" {
		return findingKey
	}
	return fingerprint
}

// prFindingIdentityMatch is the one SQL spelling of "address this row by
// either identity". Every read/write site concatenates it with its own
// placeholder number, so a future statement cannot accidentally match
// only one column and still compile.
func prFindingIdentityMatch(arg int) string {
	return fmt.Sprintf("(fingerprint = $%d OR finding_key = $%d)", arg, arg)
}

// runPRCoordinate is the run → (tenant, owner, repo, PR) lookup shared
// by the PR-scoped readers and the findings seed. One query, one error
// shape; the callers wrap the sentinel with their own context.
type runPRCoordinate struct {
	TenantID string
	Owner    string
	Repo     string
	PRNumber int64
}

func (s *Store) runPRCoordinate(ctx context.Context, runID string) (runPRCoordinate, error) {
	if runID == "" {
		return runPRCoordinate{}, ErrUnknownRun
	}
	var c runPRCoordinate
	if err := s.db.QueryRowContext(ctx,
		`SELECT COALESCE(tenant_id, ''), owner, repo, pr_number FROM runs WHERE id = $1`,
		runID,
	).Scan(&c.TenantID, &c.Owner, &c.Repo, &c.PRNumber); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return runPRCoordinate{}, ErrUnknownRun
		}
		return runPRCoordinate{}, err
	}
	return c, nil
}

// PRFinding is one row of pr_findings. The finding facts
// (lens/severity/path/line/headline/rationale) are what the
// most recent run to report this fingerprint said; first_seen
// anchors the original report and survives every conflict.
//
// GitHubThreadNodeID / PostedCommentID / ResolveAttempts /
// GitHubResolvedAt are the GraphQL thread-resolution
// bookkeeping consumed by BOOP-125.
type PRFinding struct {
	TenantID string `json:"tenant_id"`
	Owner    string `json:"owner"`
	Repo     string `json:"repo"`
	PRNumber int    `json:"pr_number"`
	// Fingerprint is the v1 identity: lens | path | line | headline.
	// It stays the primary key so landed rows keep working.
	Fingerprint string `json:"fingerprint"`
	// FindingKey is the BOOP-301 identity: lens | path | normalized
	// snippet, prefixed `k2:`. Empty on rows that predate the runner
	// sending a snippet; a live report that matches the row's v1
	// fingerprint backfills it in place.
	FindingKey string         `json:"finding_key,omitempty"`
	Snippet    string         `json:"snippet,omitempty"`
	Lens       string         `json:"lens"`
	Severity   string         `json:"severity"`
	Path       string         `json:"path"`
	Line       int64          `json:"line"`
	Headline   string         `json:"headline"`
	Rationale  string         `json:"rationale"`
	State      PRFindingState `json:"state"`

	FirstSeenRunID string    `json:"first_seen_run_id,omitempty"`
	FirstSeenAt    time.Time `json:"first_seen_at"`
	LastSeenRunID  string    `json:"last_seen_run_id,omitempty"`
	LastSeenAt     time.Time `json:"last_seen_at"`
	ResolvedRunID  string    `json:"resolved_run_id,omitempty"`
	ResolvedAt     time.Time `json:"resolved_at,omitempty"`

	GitHubThreadNodeID string    `json:"github_thread_node_id,omitempty"`
	GitHubResolvedAt   time.Time `json:"github_resolved_at,omitempty"`
	ResolveAttempts    int64     `json:"resolve_attempts"`
	PostedCommentID    int64     `json:"posted_comment_id,omitempty"`

	// BOOP-318: addressed-detection counters. A classification that
	// resolves the finding bumps addressed_count; still-open bumps
	// ignored_count. HardCategory is stamped at seed time and keeps
	// security / crash / data-loss findings out of the suppression
	// aggregate even when a team leaves them alone repeatedly.
	AddressedCount int64 `json:"addressed_count"`
	IgnoredCount   int64 `json:"ignored_count"`
	HardCategory   bool  `json:"hard_category"`
}

// prFindingSelect is the shared projection for the one-row and
// list reads. The COALESCEs turn nullable columns into the
// struct's zero-value conventions: ” for unknown path, 0 for
// no line anchor and no posted comment, NULL timestamps for
// "never".
const prFindingSelect = `
		SELECT tenant_id, owner, repo, pr_number, fingerprint,
			COALESCE(finding_key, ''), COALESCE(snippet, ''),
			lens, severity, COALESCE(path, ''), COALESCE(line, 0),
			headline, rationale, state,
			COALESCE(first_seen_run_id, ''), first_seen_at,
			COALESCE(last_seen_run_id, ''), last_seen_at,
			COALESCE(resolved_run_id, ''), resolved_at,
			COALESCE(github_thread_node_id, ''), github_resolved_at,
			resolve_attempts, COALESCE(posted_comment_id, 0),
			addressed_count, ignored_count, hard_category
		FROM pr_findings`

// PRFindingFingerprint is the v1 candidate match key: a sha256
// over (lens, path, line, headline), truncated to 32 hex
// chars. It is deliberately NOT the final algorithm —
// BOOP-123 owns the fingerprint decision and may widen it
// (a fingerprint miss leaves a finding open rather than
// closing the wrong one). What v1 buys is stability: the same
// finding re-reported by a later run with unchanged
// lens/path/line/headline lands on the same row, which is all
// the backfill and the round-trip need.
func PRFindingFingerprint(lens, path string, line int64, headline string) string {
	h := sha256.New()
	h.Write([]byte(lens))
	h.Write([]byte{0x1f})
	h.Write([]byte(path))
	h.Write([]byte{0x1f})
	h.Write([]byte(strconv.FormatInt(line, 10)))
	h.Write([]byte{0x1f})
	h.Write([]byte(headline))
	return hex.EncodeToString(h.Sum(nil))[:32]
}

// NormalizeFindingSnippet is the snippet half of the BOOP-301 key.
// Whitespace-insensitive on purpose: indentation drift and a copied
// diff marker do not change identity, but the code itself does.
// Blank lines are dropped, one leading `+` / `-` marker is stripped,
// internal whitespace runs collapse, and CRLF is normalised.
func NormalizeFindingSnippet(snippet string) string {
	var out []string
	for _, raw := range strings.Split(strings.ReplaceAll(snippet, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "+") || strings.HasPrefix(line, "-") {
			line = strings.TrimSpace(line[1:])
		}
		if line == "" {
			continue
		}
		out = append(out, strings.Join(strings.Fields(line), " "))
	}
	return strings.Join(out, "\n")
}

// PRFindingKey is the BOOP-301 line-independent identity:
// sha256 over (lens | path | normalized snippet), prefixed `k2:` so a
// v1 fingerprint can never collide with it. An empty snippet returns
// "" — the caller then keeps the v1 fingerprint. The prefix is not
// cosmetic: it makes "this row carries the new key" readable in the
// database and in a log line.
func PRFindingKey(lens, path, snippet string) string {
	normalized := NormalizeFindingSnippet(snippet)
	if normalized == "" || path == "" {
		return ""
	}
	h := sha256.New()
	h.Write([]byte(lens))
	h.Write([]byte{0x1f})
	h.Write([]byte(path))
	h.Write([]byte{0x1f})
	h.Write([]byte(normalized))
	return "k2:" + hex.EncodeToString(h.Sum(nil))[:32]
}

// UpsertPRFinding writes the row keyed by (tenant, owner, repo,
// pr_number, fingerprint). When FindingKey is set it is the identity
// the upsert matches FIRST: a finding that moved down the file has a
// new line (and therefore a new v1 fingerprint) but the same
// line-independent key, and matching on the key keeps it on one row.
//
// The finding facts and last_seen anchors are overwritten (the newest
// report wins); first_seen, state, and the resolution/thread
// bookkeeping are deliberately NOT touched — a re-seen finding must
// not reopen itself or lose its resolution.
//
// The snippet follows the row's identity instead of the newest report:
// on the keyed fast path the incoming key IS the row's key, so a fresh
// anchor refreshes in place and an absent one preserves what is stored;
// on a v1-fingerprint conflict a stored key keeps its own snippet (a
// reworded re-report is a different k2 identity colliding on the same
// line + headline) while a keyless row adopts the incoming key and
// snippet together — the lazy backfill half of the additive migration.
// A snippet that normalizes to empty is absent, the same rule
// PRFindingKey applies, so a whitespace-only report can neither create
// nor erase an anchor.
//
// An empty State inserts as `open` (the schema default's shape); an
// empty FirstSeenAt/LastSeenAt stamps now. The backfill
// (BackfillPRFindings) passes explicit values so the seeded rows carry
// their real history.
func (s *Store) UpsertPRFinding(ctx context.Context, f PRFinding) (PRFinding, error) {
	if f.TenantID == "" || f.Owner == "" || f.Repo == "" {
		return PRFinding{}, errors.New("store: UpsertPRFinding: empty key")
	}
	if f.PRNumber <= 0 {
		return PRFinding{}, fmt.Errorf("store: UpsertPRFinding: invalid pr_number %d", f.PRNumber)
	}
	if f.Fingerprint == "" {
		return PRFinding{}, errors.New("store: UpsertPRFinding: empty fingerprint")
	}
	if f.State == "" {
		f.State = PRFindingOpen
	}
	if !validPRFindingState(f.State) {
		return PRFinding{}, fmt.Errorf("store: UpsertPRFinding: invalid state %q", f.State)
	}
	// BOOP-431 (review F3): a snippet that normalizes to empty is absent —
	// the same rule PRFindingKey applies when deriving the key. Storing a
	// whitespace-only anchor would let a filler report erase a real one.
	if f.Snippet != "" && NormalizeFindingSnippet(f.Snippet) == "" {
		f.Snippet = ""
	}
	now := time.Now().UTC()
	firstSeen := f.FirstSeenAt
	if firstSeen.IsZero() {
		firstSeen = now
	}
	lastSeen := f.LastSeenAt
	if lastSeen.IsZero() {
		lastSeen = firstSeen
	}
	lastSeenText := lastSeen.UTC().Format(time.RFC3339Nano)

	// BOOP-301 fast path: match the line-independent key before the v1
	// fingerprint. A keyed row keeps its original fingerprint (the PK)
	// and takes the newest facts; the snippet refreshes only when the
	// report carries one (a key match is the same identity, so its
	// anchor is the row's own).
	if f.FindingKey != "" {
		res, err := s.db.ExecContext(ctx, `
			UPDATE pr_findings SET
				lens             = $6,
				severity         = $7,
				path             = $8,
				line             = $9,
				headline         = $10,
				rationale        = $11,
				last_seen_run_id = $12,
				last_seen_at     = $13,
				hard_category    = pr_findings.hard_category OR $14,
				snippet          = COALESCE($15, pr_findings.snippet)
			WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
			  AND finding_key = $5
		`,
			f.TenantID, f.Owner, f.Repo, f.PRNumber, f.FindingKey,
			f.Lens, f.Severity, nullString(f.Path), nullInt64Ptr(zeroToNilInt64(f.Line)),
			f.Headline, f.Rationale, nullString(f.LastSeenRunID), lastSeenText,
			IsHardFindingCategory(f.Lens, f.Severity, f.Headline, f.Rationale),
			nullString(f.Snippet),
		)
		if err != nil {
			return PRFinding{}, fmt.Errorf("store: upsert pr_finding by key: %w", err)
		}
		if n, err := res.RowsAffected(); err == nil && n > 0 {
			return s.GetPRFinding(ctx, f.TenantID, f.Owner, f.Repo, f.PRNumber, f.FindingKey)
		}
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO pr_findings (
			tenant_id, owner, repo, pr_number, fingerprint, finding_key,
			lens, severity, path, line, headline, rationale, state,
			first_seen_run_id, first_seen_at, last_seen_run_id, last_seen_at,
			hard_category, snippet
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
		ON CONFLICT (tenant_id, owner, repo, pr_number, fingerprint) DO UPDATE SET
			finding_key      = COALESCE(pr_findings.finding_key, excluded.finding_key),
			-- The anchor follows the row's identity (BOOP-431 review F1):
			-- a stored key keeps its own snippet even when a reworded
			-- re-report — a different k2 identity — collides on the v1
			-- fingerprint, so the stored (key, snippet) pair stays
			-- self-consistent. A keyless row adopts the incoming pair
			-- together, which is the lazy-backfill half of BOOP-301, and
			-- a snippet-less report preserves whatever is stored.
			snippet          = CASE
				WHEN pr_findings.finding_key IS NULL
					THEN COALESCE(excluded.snippet, pr_findings.snippet)
				ELSE pr_findings.snippet
			END,
			lens             = excluded.lens,
			severity         = excluded.severity,
			path             = excluded.path,
			line             = excluded.line,
			headline         = excluded.headline,
			rationale        = excluded.rationale,
			last_seen_run_id = excluded.last_seen_run_id,
			last_seen_at     = excluded.last_seen_at,
			-- A reworded re-report must not rescind protection. Once a
			-- row is hard, it stays hard.
			hard_category    = pr_findings.hard_category OR excluded.hard_category
	`,
		f.TenantID, f.Owner, f.Repo, f.PRNumber, f.Fingerprint, nullString(f.FindingKey),
		f.Lens, f.Severity, nullString(f.Path), nullInt64Ptr(zeroToNilInt64(f.Line)),
		f.Headline, f.Rationale, string(f.State),
		nullString(f.FirstSeenRunID), firstSeen.UTC().Format(time.RFC3339Nano),
		nullString(f.LastSeenRunID), lastSeenText,
		IsHardFindingCategory(f.Lens, f.Severity, f.Headline, f.Rationale),
		nullString(f.Snippet),
	)
	if err != nil {
		return PRFinding{}, fmt.Errorf("store: upsert pr_finding: %w", err)
	}
	// The conflict clause above preserves a stored finding_key over an
	// incoming one (a reworded re-report is a different k2 identity
	// colliding on the v1 fingerprint), so the effective identity of the
	// just-written row can be the stored key rather than the caller's.
	// The fingerprint always names the row in that case; fall back to it
	// before reporting the row unknown.
	identity := PRFindingIdentity(f.Fingerprint, f.FindingKey)
	row, err := s.GetPRFinding(ctx, f.TenantID, f.Owner, f.Repo, f.PRNumber, identity)
	if errors.Is(err, ErrUnknownPRFinding) && identity != f.Fingerprint {
		return s.GetPRFinding(ctx, f.TenantID, f.Owner, f.Repo, f.PRNumber, f.Fingerprint)
	}
	return row, err
}

// SeedPRFindingsForRun writes the live half of BOOP-301: every posted
// finding with a path becomes a pr_findings row, keyed by the
// line-independent key when the runner sent a snippet and by the v1
// fingerprint otherwise. This is what makes the open set (and therefore
// the re-review classification) exist without an operator backfill.
//
// Best-effort by caller contract: a missing tenant (legacy run) is a
// no-op, and an individual upsert error is returned so the handler can
// log it without failing the findings POST the runner already relies
// on. Rejected findings never seed — they were never posted.
func (s *Store) SeedPRFindingsForRun(ctx context.Context, runID string, rows []Finding) (int, error) {
	if runID == "" || len(rows) == 0 {
		return 0, nil
	}
	coord, err := s.runPRCoordinate(ctx, runID)
	if err != nil {
		if errors.Is(err, ErrUnknownRun) {
			return 0, fmt.Errorf("store: seed pr_findings: %w", ErrUnknownRun)
		}
		return 0, fmt.Errorf("store: seed pr_findings run lookup: %w", err)
	}
	if coord.TenantID == "" {
		// Legacy runs predate tenants; there is no install-scoped PR row
		// to key against. The backfill skips these for the same reason.
		return 0, nil
	}
	now := time.Now().UTC()
	seeded := 0
	for _, f := range rows {
		if !f.Posted || f.Kind == "non-issue" || f.Path == nil || *f.Path == "" {
			continue
		}
		line := int64(0)
		if f.Line != nil {
			line = int64(*f.Line)
		}
		key, snippet := "", ""
		if f.Snippet != nil {
			snippet = *f.Snippet
			key = PRFindingKey(f.Lens, *f.Path, snippet)
		}
		if _, err := s.UpsertPRFinding(ctx, PRFinding{
			TenantID:       coord.TenantID,
			Owner:          coord.Owner,
			Repo:           coord.Repo,
			PRNumber:       int(coord.PRNumber),
			Fingerprint:    PRFindingFingerprint(f.Lens, *f.Path, line, f.Headline),
			FindingKey:     key,
			Snippet:        snippet,
			Lens:           f.Lens,
			Severity:       f.Severity,
			Path:           *f.Path,
			Line:           line,
			Headline:       f.Headline,
			Rationale:      f.Rationale,
			State:          PRFindingOpen,
			FirstSeenRunID: runID,
			FirstSeenAt:    now,
			LastSeenRunID:  runID,
			LastSeenAt:     now,
		}); err != nil {
			return seeded, err
		}
		seeded++
	}
	return seeded, nil
}

// zeroToNilInt64 maps a no-line finding (0) to a nil pointer
// so the column stores NULL rather than a bogus 0 — line 0 is
// "no anchor", not "line zero".
func zeroToNilInt64(n int64) *int64 {
	if n == 0 {
		return nil
	}
	return &n
}

// GetPRFinding returns the row, or ErrUnknownPRFinding.
func (s *Store) GetPRFinding(ctx context.Context, tenantID, owner, repo string, prNumber int, identity string) (PRFinding, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 || identity == "" {
		return PRFinding{}, ErrUnknownPRFinding
	}
	row := s.db.QueryRowContext(ctx, prFindingSelect+`
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
		  AND `+prFindingIdentityMatch(5)+`
	`, tenantID, owner, repo, prNumber, identity)
	return scanPRFinding(row)
}

// scanPRFinding reads one row from a positioned scanner.
func scanPRFinding(row rowScanner) (PRFinding, error) {
	var (
		f           PRFinding
		firstAt     sql.NullTime
		lastAt      sql.NullTime
		resAt       sql.NullTime
		ghResAt     sql.NullTime
		attempts    int64
		postedCmtID int64
	)
	if err := row.Scan(
		&f.TenantID, &f.Owner, &f.Repo, &f.PRNumber, &f.Fingerprint,
		&f.FindingKey, &f.Snippet,
		&f.Lens, &f.Severity, &f.Path, &f.Line,
		&f.Headline, &f.Rationale, &f.State,
		&f.FirstSeenRunID, &firstAt,
		&f.LastSeenRunID, &lastAt,
		&f.ResolvedRunID, &resAt,
		&f.GitHubThreadNodeID, &ghResAt,
		&attempts, &postedCmtID,
		&f.AddressedCount, &f.IgnoredCount, &f.HardCategory,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PRFinding{}, ErrUnknownPRFinding
		}
		return PRFinding{}, fmt.Errorf("store: scan pr_finding: %w", err)
	}
	f.FirstSeenAt = firstAt.Time
	f.LastSeenAt = lastAt.Time
	if resAt.Valid {
		f.ResolvedAt = resAt.Time
	}
	if ghResAt.Valid {
		f.GitHubResolvedAt = ghResAt.Time
	}
	f.ResolveAttempts = attempts
	f.PostedCommentID = postedCmtID
	if !validPRFindingState(f.State) {
		return PRFinding{}, fmt.Errorf("store: scan pr_finding: unknown state %q", f.State)
	}
	return f, nil
}

// listPRFindings is the shared body of the two list entry
// points. state filters when non-empty; orderClause is a
// trusted literal (both callers are in this file).
func (s *Store) listPRFindings(ctx context.Context, tenantID, owner, repo string, prNumber int, state PRFindingState, orderClause string, limit int) ([]PRFinding, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return nil, errors.New("store: ListPRFindings: empty key")
	}
	if state != "" && !validPRFindingState(state) {
		return nil, fmt.Errorf("store: ListPRFindings: invalid state %q", state)
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	q := prFindingSelect + `
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4`
	args := []any{tenantID, owner, repo, prNumber}
	if state != "" {
		args = append(args, string(state))
		q += fmt.Sprintf(` AND state = $%d`, len(args))
	}
	q += fmt.Sprintf(` %s LIMIT %d`, orderClause, limit)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list pr_findings: %w", err)
	}
	defer rows.Close()
	var out []PRFinding
	for rows.Next() {
		f, err := scanPRFinding(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list pr_findings rows: %w", err)
	}
	return out, nil
}

// ListPRFindings returns a PR's findings, newest-seen first.
// An empty state filter returns every row. limit clamps to
// 1..200 (default 50) — a PR-scoped list is small by
// construction, so there is no cursor.
func (s *Store) ListPRFindings(ctx context.Context, tenantID, owner, repo string, prNumber int, state PRFindingState, limit int) ([]PRFinding, error) {
	return s.listPRFindings(ctx, tenantID, owner, repo, prNumber, state,
		`ORDER BY last_seen_at DESC, fingerprint ASC`, limit)
}

// prFindingsFilteredWhere builds the WHERE clause the filtered
// list and count share: the tenant key, then the lifecycle state
// when set, then the severity subset when given. The severities
// arrive from the handler's whitelist, but the store re-validates
// — the same boundary discipline validPRFindingState applies —
// and the clause is built from placeholders, never string
// interpolation of caller values.
func prFindingsFilteredWhere(tenantID, owner, repo string, prNumber int, state PRFindingState, severities []string) (string, []any, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return "", nil, errors.New("store: pr findings filter: empty key")
	}
	if state != "" && !validPRFindingState(state) {
		return "", nil, fmt.Errorf("store: pr findings filter: invalid state %q", state)
	}
	for _, sev := range severities {
		if !slices.Contains(PRFindingSeverities, sev) {
			return "", nil, fmt.Errorf("store: pr findings filter: invalid severity %q", sev)
		}
	}
	q := ` WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4`
	args := []any{tenantID, owner, repo, prNumber}
	if state != "" {
		args = append(args, string(state))
		q += fmt.Sprintf(` AND state = $%d`, len(args))
	}
	if len(severities) > 0 {
		placeholders := make([]string, 0, len(severities))
		for _, sev := range severities {
			args = append(args, sev)
			placeholders = append(placeholders, fmt.Sprintf("$%d", len(args)))
		}
		q += ` AND severity IN (` + strings.Join(placeholders, ", ") + `)`
	}
	return q, args, nil
}

// ListPRFindingsFiltered returns a PR's findings matching the
// lifecycle state and severity subset, newest-seen first — the
// fix-prompt fetch (BOOP-481). The filters run IN the query so a
// row cap lands on the matching set, never on a pre-filter
// superset the caller would have to trim (and mis-count). An
// empty state or nil severities means no constraint of that kind.
// limit clamps to 1..200 (default 50), like ListPRFindings.
func (s *Store) ListPRFindingsFiltered(ctx context.Context, tenantID, owner, repo string, prNumber int, state PRFindingState, severities []string, limit int) ([]PRFinding, error) {
	where, args, err := prFindingsFilteredWhere(tenantID, owner, repo, prNumber, state, severities)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, prFindingSelect+where+
		` ORDER BY last_seen_at DESC, fingerprint ASC`+
		fmt.Sprintf(` LIMIT %d`, limit), args...)
	if err != nil {
		return nil, fmt.Errorf("store: list pr_findings filtered: %w", err)
	}
	defer rows.Close()
	var out []PRFinding
	for rows.Next() {
		f, err := scanPRFinding(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list pr_findings filtered rows: %w", err)
	}
	return out, nil
}

// CountPRFindingsFiltered counts the rows the same filters match —
// the exact denominator for the fix prompt's truncation check when
// the fetch caps at 200.
func (s *Store) CountPRFindingsFiltered(ctx context.Context, tenantID, owner, repo string, prNumber int, state PRFindingState, severities []string) (int, error) {
	where, args, err := prFindingsFilteredWhere(tenantID, owner, repo, prNumber, state, severities)
	if err != nil {
		return 0, err
	}
	var n int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM pr_findings`+where, args...).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: count pr_findings filtered: %w", err)
	}
	return n, nil
}

// ListOpenPRFindings is the re-review flow's read: everything
// still unaccounted for on the PR, oldest first (the first
// thing reported is the first thing a fresh expert set should
// re-check).
func (s *Store) ListOpenPRFindings(ctx context.Context, tenantID, owner, repo string, prNumber int, limit int) ([]PRFinding, error) {
	return s.listPRFindings(ctx, tenantID, owner, repo, prNumber, PRFindingOpen,
		`ORDER BY first_seen_at ASC, fingerprint ASC`, limit)
}

// MarkPRFindingResolved moves a finding to `resolved` and
// stamps the run that resolved it. A later run re-resolving
// the same fingerprint overwrites the anchors with the newest
// resolution. A missing row is ErrUnknownPRFinding.
func (s *Store) MarkPRFindingResolved(ctx context.Context, tenantID, owner, repo string, prNumber int, identity, runID string) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE pr_findings
		SET state = $1, resolved_run_id = $2, resolved_at = $3
		WHERE tenant_id = $4 AND owner = $5 AND repo = $6 AND pr_number = $7
		  AND `+prFindingIdentityMatch(8)+`
	`, string(PRFindingResolved), nullString(runID), time.Now().UTC().Format(time.RFC3339Nano),
		tenantID, owner, repo, prNumber, identity)
	if err != nil {
		return fmt.Errorf("store: mark pr_finding resolved: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: mark pr_finding resolved rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPRFinding
	}
	return nil
}

// SetPRFindingThreadNode records the GitHub side of a finding:
// the review-thread node id the finding was posted as and the
// inline comment id, so BOOP-125's resolver can find and
// resolve the thread without re-listing the PR's comments. An
// empty nodeID clears the column. A missing row is
// ErrUnknownPRFinding.
func (s *Store) SetPRFindingThreadNode(ctx context.Context, tenantID, owner, repo string, prNumber int, identity, threadNodeID string, postedCommentID int64) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE pr_findings
		SET github_thread_node_id = $1, posted_comment_id = $2
		WHERE tenant_id = $3 AND owner = $4 AND repo = $5 AND pr_number = $6
		  AND `+prFindingIdentityMatch(7)+`
	`, nullString(threadNodeID), nullInt64Ptr(zeroToNilInt64(postedCommentID)),
		tenantID, owner, repo, prNumber, identity)
	if err != nil {
		return fmt.Errorf("store: set pr_finding thread node: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: set pr_finding thread node rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPRFinding
	}
	return nil
}

// MarkPRFindingGitHubResolved stamps github_resolved_at the first
// time the thread actually resolved on GitHub (BOOP-125). The
// stamp is idempotent — a retry that finds the thread already
// resolved re-stamps nothing — and it deliberately does not touch
// resolve_attempts, which the state transition already bumped.
// A missing row is ErrUnknownPRFinding.
func (s *Store) MarkPRFindingGitHubResolved(ctx context.Context, tenantID, owner, repo string, prNumber int, identity string) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE pr_findings
		SET github_resolved_at = CASE WHEN github_resolved_at IS NULL
			THEN now() ELSE github_resolved_at END
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
		  AND `+prFindingIdentityMatch(5)+`
	`, tenantID, owner, repo, prNumber, identity)
	if err != nil {
		return fmt.Errorf("store: mark pr_finding github resolved: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: mark pr_finding github resolved rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPRFinding
	}
	return nil
}

// PRSummary is one row of pr_summaries: the structured summary
// a run produced, kept after the run itself is pruned. The
// JSONB columns carry the artifact's parsed shape (what
// BOOP-124 defines) as marshaled JSON; s3_key points at the
// full artifact in object storage.
//
// Classification keeps the TEXT column's raw JSON as a
// json.RawMessage, so the field marshals back out as an object:
// the runner's SummaryArtifact.classification is an object, and
// a string here would round-trip double-encoded, which the
// runner cannot read as fields.
type PRSummary struct {
	RunID          string          `json:"run_id"`
	TenantID       string          `json:"tenant_id"`
	Owner          string          `json:"owner"`
	Repo           string          `json:"repo"`
	PRNumber       int             `json:"pr_number"`
	HeadSHA        string          `json:"head_sha,omitempty"`
	Verdict        string          `json:"verdict,omitempty"`
	Classification json.RawMessage `json:"classification,omitempty"`
	Narrative      string          `json:"narrative,omitempty"`

	// These five hold raw JSON in their TEXT/JSONB columns but are
	// typed string, so — unlike Classification above — they serve
	// double-encoded off the summary read. Nothing reads them
	// today; a future consumer must read them as objects (or
	// re-type them like Classification) before trusting fields.
	Lenses             string `json:"lenses,omitempty"`
	FindingsBySeverity string `json:"findings_by_severity,omitempty"`
	FilesTouched       string `json:"files_touched,omitempty"`
	CoverageGaps       string `json:"coverage_gaps,omitempty"`
	FailedExperts      string `json:"failed_experts,omitempty"`

	S3Key     string    `json:"s3_key,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

// prSummarySelect is the shared projection. The JSONB columns
// read back as ::text (the marshaled-JSON convention
// encodeFindingPKs writes; decodeFindingPKs reads).
const prSummarySelect = `
		SELECT run_id, tenant_id, owner, repo, pr_number,
			COALESCE(head_sha, ''), COALESCE(verdict, ''), COALESCE(classification, ''), COALESCE(narrative, ''),
			COALESCE(lenses::text, ''), COALESCE(findings_by_severity::text, ''),
			COALESCE(files_touched::text, ''), COALESCE(coverage_gaps::text, ''), COALESCE(failed_experts::text, ''),
			COALESCE(s3_key, ''), created_at
		FROM pr_summaries`

// UpsertPRSummary writes the row keyed by run_id. On conflict
// every content column is overwritten — a retried runner POST
// with a fuller payload should win, and the summary has no
// state another writer owns (unlike pr_findings.state).
// created_at is caller-supplied (zero = now) and overwritten
// on conflict, matching "the newest write is the newest fact".
func (s *Store) UpsertPRSummary(ctx context.Context, su PRSummary) (PRSummary, error) {
	if su.RunID == "" {
		return PRSummary{}, errors.New("store: UpsertPRSummary: empty run id")
	}
	if su.TenantID == "" || su.Owner == "" || su.Repo == "" || su.PRNumber <= 0 {
		return PRSummary{}, errors.New("store: UpsertPRSummary: empty pr key")
	}
	created := su.CreatedAt
	if created.IsZero() {
		created = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO pr_summaries (
			run_id, tenant_id, owner, repo, pr_number,
			head_sha, verdict, classification, narrative,
			lenses, findings_by_severity, files_touched, coverage_gaps, failed_experts,
			s3_key, created_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
		ON CONFLICT (run_id) DO UPDATE SET
			head_sha             = excluded.head_sha,
			verdict              = excluded.verdict,
			classification       = excluded.classification,
			narrative            = excluded.narrative,
			lenses               = excluded.lenses,
			findings_by_severity = excluded.findings_by_severity,
			files_touched        = excluded.files_touched,
			coverage_gaps        = excluded.coverage_gaps,
			failed_experts       = excluded.failed_experts,
			s3_key               = excluded.s3_key,
			created_at           = excluded.created_at
	`,
		su.RunID, su.TenantID, su.Owner, su.Repo, su.PRNumber,
		nullString(su.HeadSHA), nullString(su.Verdict), nullString(string(su.Classification)), nullString(su.Narrative),
		nullString(su.Lenses), nullString(su.FindingsBySeverity), nullString(su.FilesTouched),
		nullString(su.CoverageGaps), nullString(su.FailedExperts),
		nullString(su.S3Key), created.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return PRSummary{}, fmt.Errorf("store: upsert pr_summary: %w", err)
	}
	return s.GetPRSummary(ctx, su.RunID)
}

// GetPRSummary returns one run's summary row, or
// ErrUnknownPRSummary.
func (s *Store) GetPRSummary(ctx context.Context, runID string) (PRSummary, error) {
	if runID == "" {
		return PRSummary{}, ErrUnknownPRSummary
	}
	row := s.db.QueryRowContext(ctx, prSummarySelect+`
		WHERE run_id = $1
	`, runID)
	return scanPRSummary(row)
}

// LatestPRSummary returns the PR's newest summary, or
// ErrUnknownPRSummary when no run has produced one yet. The
// run_id tiebreak keeps the answer deterministic when two
// runs stamped the same created_at.
func (s *Store) LatestPRSummary(ctx context.Context, tenantID, owner, repo string, prNumber int) (PRSummary, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return PRSummary{}, ErrUnknownPRSummary
	}
	row := s.db.QueryRowContext(ctx, prSummarySelect+`
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
		ORDER BY created_at DESC, run_id DESC
		LIMIT 1
	`, tenantID, owner, repo, prNumber)
	return scanPRSummary(row)
}

// scanPRSummary reads one row from a positioned scanner.
func scanPRSummary(row rowScanner) (PRSummary, error) {
	var (
		su      PRSummary
		created string
		cls     string
	)
	if err := row.Scan(
		&su.RunID, &su.TenantID, &su.Owner, &su.Repo, &su.PRNumber,
		&su.HeadSHA, &su.Verdict, &cls, &su.Narrative,
		&su.Lenses, &su.FindingsBySeverity, &su.FilesTouched,
		&su.CoverageGaps, &su.FailedExperts,
		&su.S3Key, &created,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PRSummary{}, ErrUnknownPRSummary
		}
		return PRSummary{}, fmt.Errorf("store: scan pr_summary: %w", err)
	}
	// classification is a TEXT column read into a string and
	// re-typed as RawMessage: database/sql cannot scan a driver
	// string into a named []byte (the RawMessage field would fail
	// with "unsupported Scan").
	su.Classification = json.RawMessage(cls)
	if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
		su.CreatedAt = t
	} else {
		return PRSummary{}, fmt.Errorf("store: scan pr_summary: parse created_at: %w", err)
	}
	return su, nil
}

// LatestPRSummaryForRun returns the newest pr_summaries row for
// the given run's PR, excluding the run itself (BOOP-124: the
// narrate stage's prior context — the current run's own summary
// does not exist yet at read time, but a resumed run's might).
// ErrUnknownPRSummary when the PR has none.
func (s *Store) LatestPRSummaryForRun(ctx context.Context, runID string) (PRSummary, error) {
	if runID == "" {
		return PRSummary{}, ErrUnknownPRSummary
	}
	coord, err := s.runPRCoordinate(ctx, runID)
	if err != nil {
		if errors.Is(err, ErrUnknownRun) {
			return PRSummary{}, fmt.Errorf("store: prior summary for run %q: %w", runID, ErrUnknownRun)
		}
		return PRSummary{}, fmt.Errorf("store: prior summary run lookup: %w", err)
	}
	var su PRSummary
	var created string
	var cls string
	err = s.db.QueryRowContext(ctx, `
		SELECT run_id, tenant_id, owner, repo, pr_number,
			COALESCE(head_sha, ''), COALESCE(verdict, ''), COALESCE(classification, ''), COALESCE(narrative, ''),
			COALESCE(lenses::text, ''), COALESCE(findings_by_severity::text, ''),
			COALESCE(files_touched::text, ''), COALESCE(coverage_gaps::text, ''), COALESCE(failed_experts::text, ''),
			COALESCE(s3_key, ''), created_at
		FROM pr_summaries
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4 AND run_id <> $5
		ORDER BY created_at DESC, run_id DESC
		LIMIT 1
	`, coord.TenantID, coord.Owner, coord.Repo, coord.PRNumber, runID).Scan(
		&su.RunID, &su.TenantID, &su.Owner, &su.Repo, &su.PRNumber,
		&su.HeadSHA, &su.Verdict, &cls, &su.Narrative,
		&su.Lenses, &su.FindingsBySeverity, &su.FilesTouched,
		&su.CoverageGaps, &su.FailedExperts,
		&su.S3Key, &created,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PRSummary{}, ErrUnknownPRSummary
		}
		return PRSummary{}, fmt.Errorf("store: prior summary: %w", err)
	}
	// classification is a TEXT column read into a string and
	// re-typed as RawMessage (see scanPRSummary): database/sql
	// cannot scan a driver string into a named []byte.
	su.Classification = json.RawMessage(cls)
	if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
		su.CreatedAt = t
	} else {
		return PRSummary{}, fmt.Errorf("store: prior summary: parse created_at: %w", err)
	}
	return su, nil
}

// OpenPRFindingsForRun returns the open pr_findings rows for the
// given run's PR (BOOP-123: the classification input is the open
// set, so it shrinks as findings resolve instead of re-walking
// the whole history every run). The second return says whether
// the PR has pr_findings rows at all: false means the PR was
// never seeded (a fresh database after the upgrade, or no
// backfill run yet), and the caller falls back to the legacy
// per-run history read.
func (s *Store) OpenPRFindingsForRun(ctx context.Context, runID string) ([]PRFinding, bool, error) {
	if runID == "" {
		return nil, false, fmt.Errorf("store: OpenPRFindingsForRun: empty run id")
	}
	coord, err := s.runPRCoordinate(ctx, runID)
	if err != nil {
		if errors.Is(err, ErrUnknownRun) {
			return nil, false, fmt.Errorf("store: prior findings for run %q: %w", runID, ErrUnknownRun)
		}
		return nil, false, fmt.Errorf("store: open pr findings run lookup: %w", err)
	}
	var seeded int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM pr_findings
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
	`, coord.TenantID, coord.Owner, coord.Repo, coord.PRNumber).Scan(&seeded); err != nil {
		return nil, false, fmt.Errorf("store: open pr findings count: %w", err)
	}
	if seeded == 0 {
		return nil, false, nil
	}
	rows, err := s.ListOpenPRFindings(ctx, coord.TenantID, coord.Owner, coord.Repo, int(coord.PRNumber), 200)
	if err != nil {
		return nil, true, err
	}
	return rows, true, nil
}

// BackfillPRFindings seeds pr_findings from the per-run
// findings table (BOOP-120's operational backfill; the
// cmd/receiver BOOP_BACKFILL_PR_FINDINGS=1 subcommand calls
// this). Every finding on a PR that has a prs row lands as
// state = 'open' under the v1 fingerprint; findings whose PR
// has no prs row yet (the legacy tail — a PR reviewed without
// a webhook PR event) are skipped, and the retention repair
// pass plus a re-run pick them up once the row exists.
//
// Idempotent by construction: the upsert's conflict clause
// overwrites the same rows it created, so a second run changes
// no row count. Runs row-by-row through UpsertPRFinding rather
// than one bulk INSERT..SELECT — the command runs outside the
// migration framework's transaction, so it may take its time,
// and the per-row path reuses the exact write semantics the
// live pipeline will use.
//
// Returns the number of findings considered (each one an
// upsert, insert or conflict).
func (s *Store) BackfillPRFindings(ctx context.Context) (int64, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT r.tenant_id, r.owner, r.repo, r.pr_number,
			f.lens, f.severity, COALESCE(f.path, ''), COALESCE(f.line, 0),
			f.headline, f.rationale, f.run_id, f.recorded_at
		FROM findings f
		JOIN runs r ON r.id = f.run_id
		JOIN prs p ON p.tenant_id = r.tenant_id AND p.owner = r.owner
			AND p.repo = r.repo AND p.pr_number = r.pr_number
		WHERE r.tenant_id IS NOT NULL AND r.tenant_id <> ''
			AND (f.kind IS NULL OR f.kind <> 'non-issue')
		ORDER BY f.recorded_at ASC, f.pk ASC
	`)
	if err != nil {
		return 0, fmt.Errorf("store: backfill pr_findings query: %w", err)
	}
	defer rows.Close()

	var n int64
	for rows.Next() {
		var (
			tenantID, owner, repo      string
			prNumber                   int64
			lens, severity, path       string
			line                       int64
			headline, rationale, runID string
			recorded                   string
		)
		if err := rows.Scan(&tenantID, &owner, &repo, &prNumber,
			&lens, &severity, &path, &line, &headline, &rationale, &runID, &recorded); err != nil {
			return n, fmt.Errorf("store: backfill pr_findings scan: %w", err)
		}
		seen, err := time.Parse(time.RFC3339Nano, recorded)
		if err != nil {
			return n, fmt.Errorf("store: backfill pr_findings parse recorded_at: %w", err)
		}
		_, err = s.UpsertPRFinding(ctx, PRFinding{
			TenantID:       tenantID,
			Owner:          owner,
			Repo:           repo,
			PRNumber:       int(prNumber),
			Fingerprint:    PRFindingFingerprint(lens, path, line, headline),
			Lens:           lens,
			Severity:       severity,
			Path:           path,
			Line:           line,
			Headline:       headline,
			Rationale:      rationale,
			State:          PRFindingOpen,
			FirstSeenRunID: runID,
			FirstSeenAt:    seen,
			LastSeenRunID:  runID,
			LastSeenAt:     seen,
		})
		if err != nil {
			return n, fmt.Errorf("store: backfill pr_findings upsert (run %s): %w", runID, err)
		}
		n++
	}
	if err := rows.Err(); err != nil {
		return n, fmt.Errorf("store: backfill pr_findings rows: %w", err)
	}
	return n, nil
}
