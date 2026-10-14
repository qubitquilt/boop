package store

// BOOP-122: the reads behind GET /api/tenants/{id}/prs/{owner}/{repo}/{number},
// the one endpoint that answers the whole PR view so the page is
// one fetch instead of four. Runs come off the BOOP-121 idx_runs_pr
// index; telemetry and findings roll up across every run on the PR;
// the GitHub facts stamp through the BOOP-119 columns.

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// PRGitHubFacts is the fetch-derived slice of a PR row: exactly
// the BOOP-119 columns a live GitHub fetch populates. The webhook
// upsert deliberately does not write these — a payload that lacks
// them must not clobber facts a previous fetch observed — so this
// is the only writer, and every field is "what GitHub just said".
type PRGitHubFacts struct {
	Body               string
	Draft              *bool
	Mergeable          *bool
	MergeableState     string
	Additions          *int
	Deletions          *int
	ChangedFiles       *int
	Commits            *int
	ReviewComments     *int
	Labels             []string
	RequestedReviewers []string
	AuthorAssociation  string
	MergedAt           *time.Time
	ClosedAt           *time.Time
	GitHubUpdatedAt    *time.Time
}

// StampPRGitHubFacts writes the fetch-derived fact columns onto
// the PR row and nothing else — not last_seen_at (the feed's sort
// key must not move because someone opened the page), not state,
// not the webhook-owned attribution. A missing row is
// ErrUnknownPR.
func (s *Store) StampPRGitHubFacts(ctx context.Context, tenantID, owner, repo string, prNumber int, f PRGitHubFacts) error {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return ErrUnknownPR
	}
	labels, err := marshalStringArray(f.Labels)
	if err != nil {
		return fmt.Errorf("store: stamp pr facts labels: %w", err)
	}
	reviewers, err := marshalStringArray(f.RequestedReviewers)
	if err != nil {
		return fmt.Errorf("store: stamp pr facts reviewers: %w", err)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE prs SET
			body                = $1,
			draft               = $2,
			mergeable           = $3,
			mergeable_state     = $4,
			additions           = $5,
			deletions           = $6,
			changed_files       = $7,
			commits             = $8,
			review_comments     = $9,
			labels              = $10::jsonb,
			requested_reviewers = $11::jsonb,
			author_association  = $12,
			merged_at           = $13,
			closed_at           = $14,
			github_updated_at   = $15
		WHERE tenant_id = $16 AND owner = $17 AND repo = $18 AND pr_number = $19
	`,
		nullString(f.Body), nullBoolText(f.Draft), nullBoolText(f.Mergeable), nullString(f.MergeableState),
		nullIntPtr(f.Additions), nullIntPtr(f.Deletions), nullIntPtr(f.ChangedFiles),
		nullIntPtr(f.Commits), nullIntPtr(f.ReviewComments),
		labels, reviewers, nullString(f.AuthorAssociation),
		nullTimePtr(f.MergedAt), nullTimePtr(f.ClosedAt), nullTimePtr(f.GitHubUpdatedAt),
		tenantID, owner, repo, prNumber,
	)
	if err != nil {
		return fmt.Errorf("store: stamp pr facts: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: stamp pr facts rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPR
	}
	return nil
}

// nullBoolText renders a tri-state bool as the string literal
// Postgres assigns into a boolean column ('true'/'false'/NULL).
// The pgx stdlib driver cannot infer the boolean OID for a bare
// Go bool in this statement shape — it plans a text encoding and
// fails — and the repo's other boolean-ish writes go through
// integers for the same reason. Text is the shape the server
// casts implicitly.
func nullBoolText(p *bool) any {
	if p == nil {
		return nil
	}
	if *p {
		return "true"
	}
	return "false"
}

// marshalStringArray encodes a jsonb string array as a driver
// arg. A nil slice encodes as SQL NULL (never fetched); an empty
// slice encodes as [] (fetched, and there were none) — the same
// distinction decodeStringArray reads back. The empty string is
// NOT valid JSON, so NULL must reach the driver as nil, not as "".
func marshalStringArray(v []string) (any, error) {
	if v == nil {
		return nil, nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return string(b), nil
}

// ListRunsForPR returns the PR's runs, newest first, joined with
// their telemetry — the PR detail page's runs table and the input
// to its per-run breakdown. Limit clamps to 1..200 (default 50);
// a PR's run count is bounded in practice (BOOP-122 non-goal: no
// pagination inside the aggregate), so there is no cursor.
func (s *Store) ListRunsForPR(ctx context.Context, tenantID, owner, repo string, prNumber, limit int) ([]RunWithTelemetry, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return nil, fmt.Errorf("store: ListRunsForPR: empty key")
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	page, err := s.ListRunsWithTelemetry(ctx, ListRunsFilter{
		TenantID: tenantID,
		Owner:    owner,
		Repo:     repo,
		PRNumber: prNumber,
		Limit:    limit,
	})
	if err != nil {
		return nil, err
	}
	return page.Runs, nil
}

// PRTelemetryRollup aggregates the PR's telemetry across every run:
// summed tokens and cost, run + success counts, and the wall-clock
// shape of the PR's review history. Per-run duration is derived
// from ended_at - started_at, not runs.duration_ms — the runs
// write path deliberately leaves that column unstamped
// (runs_post.go, QUB-113 / EH-003) and the UI derives it too.
type PRTelemetryRollup struct {
	RunCount       int64      `json:"run_count"`
	SuccessCount   int64      `json:"success_count"`
	CostUSD        float64    `json:"cost_usd"`
	InputTokens    int64      `json:"input_tokens"`
	OutputTokens   int64      `json:"output_tokens"`
	TotalTokens    int64      `json:"total_tokens"`
	WallClockMS    int64      `json:"wall_clock_ms"`
	FirstStartedAt *time.Time `json:"first_started_at,omitempty"`
	LastEndedAt    *time.Time `json:"last_ended_at,omitempty"`
}

// PRTelemetryRollup aggregates over the runs on one PR. The
// telemetry join is LEFT so a run with no telemetry row yet (a
// queued review) still counts toward RunCount.
func (s *Store) PRTelemetryRollup(ctx context.Context, tenantID, owner, repo string, prNumber int) (PRTelemetryRollup, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return PRTelemetryRollup{}, fmt.Errorf("store: PRTelemetryRollup: empty key")
	}
	var out PRTelemetryRollup
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*)::bigint,
			COALESCE(SUM(CASE WHEN r.status = 'succeeded' THEN 1 ELSE 0 END), 0)::bigint,
			COALESCE(SUM(t.cost_usd), 0),
			COALESCE(SUM(t.input_tokens), 0)::bigint,
			COALESCE(SUM(t.output_tokens), 0)::bigint,
			COALESCE(SUM(t.total_tokens), 0)::bigint,
			COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (COALESCE(r.ended_at, r.started_at) - r.started_at)) * 1000)), 0)::bigint,
			MIN(r.started_at),
			MAX(r.ended_at)
		FROM runs r
		LEFT JOIN telemetry t ON t.run_id = r.id
		WHERE r.tenant_id = $1 AND r.owner = $2 AND r.repo = $3 AND r.pr_number = $4
	`, tenantID, owner, repo, prNumber).Scan(
		&out.RunCount, &out.SuccessCount, &out.CostUSD,
		&out.InputTokens, &out.OutputTokens, &out.TotalTokens,
		&out.WallClockMS, &out.FirstStartedAt, &out.LastEndedAt,
	)
	if err != nil {
		return PRTelemetryRollup{}, fmt.Errorf("store: pr telemetry rollup: %w", err)
	}
	return out, nil
}

// PRFindingsRollup counts the PR's pr_findings by state and by
// severity. Both maps always render (an absent key is an absent
// count, not an absent dimension).
type PRFindingsRollup struct {
	ByState    map[string]int64 `json:"by_state"`
	BySeverity map[string]int64 `json:"by_severity"`
}

func (s *Store) PRFindingsRollup(ctx context.Context, tenantID, owner, repo string, prNumber int) (PRFindingsRollup, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return PRFindingsRollup{}, fmt.Errorf("store: PRFindingsRollup: empty key")
	}
	out := PRFindingsRollup{ByState: map[string]int64{}, BySeverity: map[string]int64{}}
	rows, err := s.db.QueryContext(ctx, `
		SELECT state, COALESCE(severity, ''), COUNT(*)::bigint
		FROM pr_findings
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
		GROUP BY state, severity
	`, tenantID, owner, repo, prNumber)
	if err != nil {
		return PRFindingsRollup{}, fmt.Errorf("store: pr findings rollup: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var state, severity string
		var n int64
		if err := rows.Scan(&state, &severity, &n); err != nil {
			return PRFindingsRollup{}, fmt.Errorf("store: pr findings rollup scan: %w", err)
		}
		out.ByState[state] += n
		out.BySeverity[severity] += n
	}
	if err := rows.Err(); err != nil {
		return PRFindingsRollup{}, fmt.Errorf("store: pr findings rollup rows: %w", err)
	}
	return out, nil
}
