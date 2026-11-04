package store

// Retrospective storage (BOOP-98).
//
// A retrospective per run is an anecdote. What makes the feature worth
// building is the aggregate: 41 retrospectives reporting 12 instances of
// `kill-filter.over-reject.no-anchor` is a trend that justifies a ticket;
// 41 individual prose reports are 41 reading tasks.
//
// The compounding primitive is `signature`, defined by BOOP-95's
// RetroObservation. This file gives it a row, a unique-ish index, and a
// count.
//
// Two design notes worth reading twice:
//
//   - CreateRetrospective returns the conflicting row on a UNIQUE (run_id)
//     conflict. The sampler runs on a 30s–1h ticker against a possibly
//     multi-replica deployment, so two samplers can pick the same run. The
//     constraint is the arbiter and this return value is how the loser
//     learns it lost, without a second query.
//   - RecomputeRetroThemes is a recompute, not an incremental counter bump.
//     A recompute over one run's observations is a handful of indexed rows
//     and a full rebuild is one GROUP BY. Counters that drift are worse than
//     counters that cost a query.
//
// Deliberately absent: no ORDER BY RAND() anywhere. A sampled set that
// cannot be recomputed cannot be explained after the fact.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// RetroStratum is the sampling bucket a run was picked into.
//
// Only RetroStratumBaseline supports a population claim. The other four
// exist because they are over-sampled relative to their population: a
// `run_failed` run is 5% of the sample and 100% failures, so an average
// across all strata is not a number, it is an invitation to a wrong
// decision. BOOP-103 enforces this at the API.
type RetroStratum string

const (
	RetroStratumBaseline         RetroStratum = "baseline"
	RetroStratumNegativeReaction RetroStratum = "negative_reaction"
	RetroStratumLowFeedback      RetroStratum = "low_feedback"
	RetroStratumPriorStillOpen   RetroStratum = "prior_still_open"
	RetroStratumRunFailed        RetroStratum = "run_failed"
)

// ValidRetroStratum reports whether s is one of the five.
func ValidRetroStratum(s RetroStratum) bool {
	switch s {
	case RetroStratumBaseline, RetroStratumNegativeReaction, RetroStratumLowFeedback,
		RetroStratumPriorStillOpen, RetroStratumRunFailed:
		return true
	}
	return false
}

// SupportsPopulationClaim reports whether this stratum's observations can be
// read as a statement about the whole. Only baseline is drawn at its
// population rate, so only baseline answers "how good are our reviews?".
//
// Every read surface should route through this rather than comparing
// against the baseline string, so the rule lives in one place.
func (s RetroStratum) SupportsPopulationClaim() bool {
	return s == RetroStratumBaseline
}

// RetroStatus is the lifecycle of one retrospective.
//
// The Job is the ONLY writer: a retro Job has no `runs` row and is excluded
// from reconciliation (BOOP-100), so nothing else transitions these. That
// also means a Job killed mid-run leaves its row at `running` forever —
// ListStuckRetrospectives exists to sweep those (BOOP-102).
type RetroStatus string

const (
	RetroStatusPending   RetroStatus = "pending"
	RetroStatusRunning   RetroStatus = "running"
	RetroStatusSucceeded RetroStatus = "succeeded"
	RetroStatusFailed    RetroStatus = "failed"
	RetroStatusSkipped   RetroStatus = "skipped"
)

// ValidRetroStatus reports whether s is one of the five.
func ValidRetroStatus(s RetroStatus) bool {
	switch s {
	case RetroStatusPending, RetroStatusRunning, RetroStatusSucceeded,
		RetroStatusFailed, RetroStatusSkipped:
		return true
	}
	return false
}

// RetroSubsystem is the pipeline area an observation names. Mirrors
// RetroSubsystem in apps/runner/src/lib/retro/analyze.ts.
type RetroSubsystem string

const (
	RetroSubsystemKillFilter RetroSubsystem = "kill_filter"
	RetroSubsystemValidate   RetroSubsystem = "validate"
	RetroSubsystemNarrate    RetroSubsystem = "narrate"
	RetroSubsystemExperts    RetroSubsystem = "experts"
	RetroSubsystemClassify   RetroSubsystem = "classify"
	RetroSubsystemPrompts    RetroSubsystem = "prompts"
	RetroSubsystemSkills     RetroSubsystem = "skills"
	RetroSubsystemArtifacts  RetroSubsystem = "artifacts"
	RetroSubsystemSTELint    RetroSubsystem = "ste_lint"
	RetroSubsystemScheduling RetroSubsystem = "scheduling"
)

// ValidRetroSubsystem reports whether s is one of the ten.
func ValidRetroSubsystem(s RetroSubsystem) bool {
	switch s {
	case RetroSubsystemKillFilter, RetroSubsystemValidate, RetroSubsystemNarrate,
		RetroSubsystemExperts, RetroSubsystemClassify, RetroSubsystemPrompts,
		RetroSubsystemSkills, RetroSubsystemArtifacts, RetroSubsystemSTELint,
		RetroSubsystemScheduling:
		return true
	}
	return false
}

// RetroSeverity is an observation's severity. One of three.
type RetroSeverity string

const (
	RetroSeverityLow    RetroSeverity = "low"
	RetroSeverityMedium RetroSeverity = "medium"
	RetroSeverityHigh   RetroSeverity = "high"
)

// ValidRetroSeverity reports whether s is one of the three.
func ValidRetroSeverity(s RetroSeverity) bool {
	switch s {
	case RetroSeverityLow, RetroSeverityMedium, RetroSeverityHigh:
		return true
	}
	return false
}

// Retrospective is one analysed review run.
type Retrospective struct {
	ID       string       `json:"id"`
	RunID    string       `json:"run_id"`
	TenantID string       `json:"tenant_id"`
	Stratum  RetroStratum `json:"stratum"`
	// WindowSeed makes a sampled set reproducible: the sampler derives it
	// from (window, run_id) rather than a random UUID.
	WindowSeed string      `json:"window_seed"`
	Status     RetroStatus `json:"status"`
	Error      *string     `json:"error,omitempty"`

	// SubmitAttempts is how many times the receiver has tried to create this
	// retrospective's Job. It is persisted BEFORE the K8s call: the row
	// insert counts the first attempt and each retry claim counts the next,
	// so a receiver crash mid-submit cannot hand the row a fresh budget
	// (BOOP-442). The same rule run_stage_state.attempts follows (BOOP-373).
	SubmitAttempts int `json:"submit_attempts"`
	// RetryAfter is non-nil only on a failure the receiver can retry, and only
	// while the attempt budget remains. NULL means the failure is terminal: a
	// run failure the stuck sweep recorded, or a submission that spent its
	// last attempt. It is the ONLY marker the retry pass selects on, which is
	// what keeps a Job that already ran out of the retry set.
	RetryAfter *time.Time `json:"retry_after,omitempty"`

	ReviewedOwner string `json:"reviewed_owner"`
	ReviewedRepo  string `json:"reviewed_repo"`
	ReviewedPR    int64  `json:"reviewed_pr"`
	ReviewedSHA   string `json:"reviewed_sha"`

	FindingsTotal     int64 `json:"findings_total"`
	TruePositives     int64 `json:"true_positives"`
	FalsePositives    int64 `json:"false_positives"`
	SeverityMismatch  int64 `json:"severity_mismatch"`
	ObservationsCount int64 `json:"observations_count"`

	RetroCostUSD      float64 `json:"retro_cost_usd"`
	RetroInputTokens  int64   `json:"retro_input_tokens"`
	RetroOutputTokens int64   `json:"retro_output_tokens"`
	RetroDurationMS   *int64  `json:"retro_duration_ms,omitempty"`
	Model             *string `json:"model,omitempty"`
	// Notes is the analyzer's free-form per-stage output (BOOP-105). JSONB
	// because the keys are open; stored rather than discarded because the
	// scope alarm and the admin detail view both read it.
	Notes     map[string]string `json:"notes"`
	StartedAt time.Time         `json:"started_at"`
	EndedAt   *time.Time        `json:"ended_at,omitempty"`
}

// RetroObservation is one analyzer observation. Evidence is a list of
// pointers (artifact filenames, row ids, telemetry values); BOOP-95's
// boundary enforcement guarantees it is never empty by the time it lands.
type RetroObservation struct {
	ID              int64          `json:"id"`
	RetrospectiveID string         `json:"retrospective_id"`
	RunID           string         `json:"run_id"`
	Subsystem       RetroSubsystem `json:"subsystem"`
	Signature       string         `json:"signature"`
	Severity        RetroSeverity  `json:"severity"`
	Claim           string         `json:"claim"`
	Evidence        []string       `json:"evidence"`
	SuggestedChange string         `json:"suggested_change"`
	FindingID       *string        `json:"finding_id,omitempty"`
}

// RetroTheme is one row of the rollup.
type RetroTheme struct {
	Signature        string         `json:"signature"`
	Subsystem        RetroSubsystem `json:"subsystem"`
	FirstSeenAt      time.Time      `json:"first_seen_at"`
	LastSeenAt       time.Time      `json:"last_seen_at"`
	Occurrences      int64          `json:"occurrences"`
	DistinctRuns     int64          `json:"distinct_runs"`
	RunsHigh         int64          `json:"runs_high"`
	RunsMedium       int64          `json:"runs_medium"`
	RunsLow          int64          `json:"runs_low"`
	SampleChangeLow  *string        `json:"sample_change_low,omitempty"`
	SampleChangeHigh *string        `json:"sample_change_high,omitempty"`
	SampleClaim      *string        `json:"sample_claim,omitempty"`
	SampleRunID      *string        `json:"sample_run_id,omitempty"`
}

const retroCols = `id, run_id, tenant_id, stratum, window_seed, status, error,
	reviewed_owner, reviewed_repo, reviewed_pr, reviewed_sha,
	findings_total, true_positives, false_positives, severity_mismatch,
	observations_count, retro_cost_usd, retro_input_tokens, retro_output_tokens,
	retro_duration_ms, model, notes, started_at, ended_at,
	submit_attempts, retry_after`

// CreateRetrospective inserts a pending retrospective for a run.
//
// It also writes SubmitAttempts, because the insert is immediately followed by
// the first Job submission: the sampler passes 1, so an attempt is spent
// before the K8s side effect (BOOP-442). Callers that seed a row without
// dispatching anything leave it at zero.
//
// Returns (created, existing, err). On a UNIQUE (run_id) conflict it
// returns created=false and the row that is already there, so a sampler can
// tell "I won the race" from "someone else sampled this run" without a
// second query. That is the only reason this signature exists.
func (s *Store) CreateRetrospective(ctx context.Context, r Retrospective) (Retrospective, bool, error) {
	if r.ID == "" {
		return Retrospective{}, false, fmt.Errorf("store: CreateRetrospective: empty id")
	}
	if r.RunID == "" {
		return Retrospective{}, false, fmt.Errorf("store: CreateRetrospective: empty run_id")
	}
	if !ValidRetroStratum(r.Stratum) {
		return Retrospective{}, false, fmt.Errorf("store: CreateRetrospective: invalid stratum %q", r.Stratum)
	}
	if !ValidRetroStatus(r.Status) {
		return Retrospective{}, false, fmt.Errorf("store: CreateRetrospective: invalid status %q", r.Status)
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO retrospectives (
			id, run_id, tenant_id, stratum, window_seed, status,
			reviewed_owner, reviewed_repo, reviewed_pr, reviewed_sha,
			submit_attempts
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
		ON CONFLICT (run_id) DO NOTHING
	`,
		r.ID, r.RunID, r.TenantID, string(r.Stratum), r.WindowSeed, string(r.Status),
		r.ReviewedOwner, r.ReviewedRepo, r.ReviewedPR, r.ReviewedSHA,
		r.SubmitAttempts,
	)
	if err != nil {
		return Retrospective{}, false, fmt.Errorf("store: create retrospective: %w", err)
	}
	existing, err := s.GetRetrospectiveForRun(ctx, r.RunID)
	if err != nil {
		return Retrospective{}, false, err
	}
	return existing, existing.ID == r.ID, nil
}

// GetRetrospectiveForRun is the sampler's dedup lookup: one indexed read.
func (s *Store) GetRetrospectiveForRun(ctx context.Context, runID string) (Retrospective, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+retroCols+` FROM retrospectives WHERE run_id = $1`, runID)
	r, err := scanRetrospective(row)
	if err != nil {
		if err == sql.ErrNoRows {
			return Retrospective{}, ErrUnknownRun
		}
		return Retrospective{}, fmt.Errorf("store: get retrospective: %w", err)
	}
	return r, nil
}

// GetRetrospective returns one row by its own id.
func (s *Store) GetRetrospective(ctx context.Context, id string) (Retrospective, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+retroCols+` FROM retrospectives WHERE id = $1`, id)
	r, err := scanRetrospective(row)
	if err != nil {
		if err == sql.ErrNoRows {
			return Retrospective{}, ErrUnknownRun
		}
		return Retrospective{}, fmt.Errorf("store: get retrospective: %w", err)
	}
	return r, nil
}

// UpdateRetrospectiveStatus COALESCE-merges, matching UpdateRunStatus, so an
// absent field keeps its existing value rather than blanking it. A sampler
// that only knows "it is running" must not erase a recorded error. A runtime
// transition clears the submission retry marker so the stuck sweep cannot
// make a Job that already ran eligible for submission again.
func (s *Store) UpdateRetrospectiveStatus(ctx context.Context, id string, status RetroStatus, errMsg string) (Retrospective, error) {
	if !ValidRetroStatus(status) {
		return Retrospective{}, fmt.Errorf("store: UpdateRetrospectiveStatus: invalid status %q", status)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE retrospectives SET
			status = $1,
			error  = COALESCE(NULLIF($2, ''), error),
			retry_after = NULL
		WHERE id = $3
	`, string(status), errMsg, id)
	if err != nil {
		return Retrospective{}, fmt.Errorf("store: update retrospective status: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Retrospective{}, ErrUnknownRun
	}
	return s.GetRetrospective(ctx, id)
}

// RetroCounters is the effectiveness + cost block written on completion.
type RetroCounters struct {
	FindingsTotal     int64
	TruePositives     int64
	FalsePositives    int64
	SeverityMismatch  int64
	ObservationsCount int64
	CostUSD           float64
	InputTokens       int64
	OutputTokens      int64
	DurationMS        *int64
	Model             string
	// Notes is the analyzer's free-form per-stage output (BOOP-105). It is
	// persisted rather than discarded: the admin detail view shows it, and
	// the scope alarm reads notes.scope_violations from it.
	Notes map[string]string
}

// FinishRetrospective writes the counters, cost, model, ended_at and status
// in one statement, so a reader never sees a succeeded row without its
// numbers.
func (s *Store) FinishRetrospective(ctx context.Context, id string, status RetroStatus, c RetroCounters) (Retrospective, error) {
	if !ValidRetroStatus(status) {
		return Retrospective{}, fmt.Errorf("store: FinishRetrospective: invalid status %q", status)
	}
	ended := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE retrospectives SET
			status = $1,
			findings_total = $2,
			true_positives = $3,
			false_positives = $4,
			severity_mismatch = $5,
			observations_count = $6,
			retro_cost_usd = $7,
			retro_input_tokens = $8,
			retro_output_tokens = $9,
			retro_duration_ms = $10,
			model = $11,
			ended_at = $12
		WHERE id = $13
	`,
		string(status), c.FindingsTotal, c.TruePositives, c.FalsePositives,
		c.SeverityMismatch, c.ObservationsCount, c.CostUSD, c.InputTokens,
		c.OutputTokens, nullInt64Ptr(c.DurationMS), nullString(c.Model), ended, id,
	)
	if err != nil {
		return Retrospective{}, fmt.Errorf("store: finish retrospective: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Retrospective{}, ErrUnknownRun
	}
	return s.GetRetrospective(ctx, id)
}

// ReplaceObservations swaps a retrospective's observation set in one
// transaction. Re-analysis REPLACES rather than appends: a corrected run
// must not leave two contradictory observation sets behind, and the
// recomputed theme counts would otherwise count both.
func (s *Store) ReplaceObservations(ctx context.Context, retroID string, runID string, rows []RetroObservation) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin observations tx: %w", err)
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM retrospective_observations WHERE retrospective_id = $1`, retroID); err != nil {
		return fmt.Errorf("store: clear observations: %w", err)
	}
	if len(rows) == 0 {
		return tx.Commit()
	}

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO retrospective_observations (
			retrospective_id, run_id, subsystem, signature, severity,
			claim, evidence, suggested_change, finding_id
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
	`)
	if err != nil {
		return fmt.Errorf("store: prepare observations: %w", err)
	}
	defer stmt.Close()

	for _, o := range rows {
		if !ValidRetroSubsystem(o.Subsystem) {
			return fmt.Errorf("store: insert observation: invalid subsystem %q", o.Subsystem)
		}
		if !ValidRetroSeverity(o.Severity) {
			return fmt.Errorf("store: insert observation: invalid severity %q", o.Severity)
		}
		if o.Signature == "" {
			return fmt.Errorf("store: insert observation: empty signature")
		}
		evidence := o.Evidence
		if evidence == nil {
			evidence = []string{}
		}
		raw, err := json.Marshal(evidence)
		if err != nil {
			return fmt.Errorf("store: marshal evidence: %w", err)
		}
		if _, err := stmt.ExecContext(ctx,
			retroID, runID, string(o.Subsystem), o.Signature, string(o.Severity),
			o.Claim, string(raw), o.SuggestedChange, nullStringPtr(o.FindingID),
		); err != nil {
			return fmt.Errorf("store: insert observation %s: %w", o.Signature, err)
		}
	}
	return tx.Commit()
}

// ListObservationsForRun is the online read side (BOOP-101's evidence
// builder) and the admin detail view.
func (s *Store) ListObservationsForRun(ctx context.Context, runID string) ([]RetroObservation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, retrospective_id, run_id, subsystem, signature, severity,
			claim, evidence, suggested_change, finding_id
		FROM retrospective_observations
		WHERE run_id = $1
		ORDER BY subsystem ASC, signature ASC, id ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list observations: %w", err)
	}
	defer rows.Close()
	var out []RetroObservation
	for rows.Next() {
		o, err := scanObservation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: observations rows: %w", err)
	}
	return out, nil
}

// ListObservationsForRetrospective is the admin detail view: one
// retrospective's observations in the order the UI renders them.
func (s *Store) ListObservationsForRetrospective(ctx context.Context, retroID string) ([]RetroObservation, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, retrospective_id, run_id, subsystem, signature, severity,
			claim, evidence, suggested_change, finding_id
		FROM retrospective_observations
		WHERE retrospective_id = $1
		ORDER BY subsystem ASC, signature ASC, id ASC
	`, retroID)
	if err != nil {
		return nil, fmt.Errorf("store: list retrospective observations: %w", err)
	}
	defer rows.Close()
	var out []RetroObservation
	for rows.Next() {
		o, err := scanObservation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: retrospective observations rows: %w", err)
	}
	return out, nil
}

// ListRetrospectivesFilter is the admin list query. Keyset cursor on
// started_at, matching ListRuns, so paging stays stable under writes.
type ListRetrospectivesFilter struct {
	Stratum  RetroStratum
	Status   RetroStatus
	TenantID string
	From     *time.Time
	To       *time.Time
	Cursor   *time.Time
	Limit    int
}

// ListRetrospectives returns a page, newest first.
func (s *Store) ListRetrospectives(ctx context.Context, f ListRetrospectivesFilter) ([]Retrospective, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	q := `SELECT ` + retroCols + ` FROM retrospectives WHERE TRUE`
	args := []any{}
	add := func(clause string, v any) {
		args = append(args, v)
		q += fmt.Sprintf(" AND "+clause, len(args))
	}
	if f.Stratum != "" {
		add("stratum = $%d", string(f.Stratum))
	}
	if f.Status != "" {
		add("status = $%d", string(f.Status))
	}
	if f.TenantID != "" {
		add("tenant_id = $%d", f.TenantID)
	}
	if f.From != nil {
		add("started_at >= $%d", f.From.UTC().Format(time.RFC3339Nano))
	}
	if f.To != nil {
		add("started_at <= $%d", f.To.UTC().Format(time.RFC3339Nano))
	}
	if f.Cursor != nil {
		add("started_at < $%d", f.Cursor.UTC().Format(time.RFC3339Nano))
	}
	args = append(args, limit)
	q += fmt.Sprintf(" ORDER BY started_at DESC LIMIT $%d", len(args))

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list retrospectives: %w", err)
	}
	defer rows.Close()
	var out []Retrospective
	for rows.Next() {
		r, err := scanRetrospective(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: retrospectives rows: %w", err)
	}
	return out, nil
}

// StratumCounts is the per-stratum denominator the admin list carries
// alongside the page (BOOP-103: without it the reader has to guess what the
// current quota produced, and a quota change silently reinterprets every
// prior number).
type StratumCounts map[RetroStratum]int

// CountByStratum tallies retrospectives per stratum over a window.
func (s *Store) CountByStratum(ctx context.Context, from, to time.Time) (StratumCounts, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT stratum, COUNT(*) FROM retrospectives
		WHERE started_at >= $1 AND started_at <= $2
		GROUP BY stratum
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: count by stratum: %w", err)
	}
	defer rows.Close()
	out := StratumCounts{}
	for rows.Next() {
		var stratum string
		var n int
		if err := rows.Scan(&stratum, &n); err != nil {
			return nil, fmt.Errorf("store: scan stratum count: %w", err)
		}
		out[RetroStratum(stratum)] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: stratum counts rows: %w", err)
	}
	return out, nil
}

// ListRetroThemesFilter narrows the rollup. An unfiltered read is refused at
// the API layer (BOOP-103 returns 400), so every caller here supplies at
// least one of these.
type ListRetroThemesFilter struct {
	Subsystem      RetroSubsystem
	Since          *time.Time
	MinOccurrences int64
	Limit          int
}

// ListRetroThemes returns the rollup, most frequent first.
func (s *Store) ListRetroThemes(ctx context.Context, f ListRetroThemesFilter) ([]RetroTheme, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	q := `SELECT signature, subsystem, first_seen_at, last_seen_at, occurrences,
			distinct_runs, runs_high, runs_medium, runs_low,
			sample_change_low, sample_change_high, sample_claim, sample_run_id
		FROM retro_themes WHERE TRUE`
	args := []any{}
	add := func(clause string, v any) {
		args = append(args, v)
		q += fmt.Sprintf(" AND "+clause, len(args))
	}
	if f.Subsystem != "" {
		add("subsystem = $%d", string(f.Subsystem))
	}
	if f.MinOccurrences > 0 {
		add("occurrences >= $%d", f.MinOccurrences)
	}
	args = append(args, limit)
	q += fmt.Sprintf(" ORDER BY occurrences DESC, signature ASC LIMIT $%d", len(args))

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list retro themes: %w", err)
	}
	defer rows.Close()
	var out []RetroTheme
	for rows.Next() {
		t, err := scanTheme(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: retro themes rows: %w", err)
	}
	return out, nil
}

// RecomputeRetroThemes rebuilds every affected (signature, subsystem) row
// from the observations of SUCCESSFUL retrospectives.
//
// Failed and skipped retrospectives are excluded so the rollup never counts
// a run whose analysis did not complete — that is the whole reason this is
// a recompute rather than a counter bump on insert.
//
// scope limits the rebuild to the signatures a single run touched, which is
// what BOOP-102 calls after a write; passing nil rebuilds everything.
func (s *Store) RecomputeRetroThemes(ctx context.Context, scope *RetroThemeScope) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin recompute themes: %w", err)
	}
	defer tx.Rollback()

	// Wipe first, then rebuild from the observations. A signature that no
	// longer appears in any successful retrospective must DISAPPEAR from the
	// rollup; an upsert-only recompute would leave it counted forever.
	//
	// The scope filter applies to BOTH halves. Deleting only in scope while
	// rebuilding everything would immediately re-insert the rows just
	// deleted, making a scoped recompute a silent no-op that still looks
	// like it worked.
	//
	// The signature list travels as JSONB and is expanded by Postgres,
	// matching how tenant_config passes its array fields. That keeps the
	// call driver-agnostic and needs no array codec on the Go side.
	scopeFilter := ""
	var scopeArg any
	if scope != nil {
		scopeFilter = " AND o.signature IN (SELECT jsonb_array_elements_text($1::jsonb))"
		sigs, err := json.Marshal(scope.Signatures)
		if err != nil {
			return fmt.Errorf("store: marshal theme scope: %w", err)
		}
		scopeArg = string(sigs)
	}

	if scope != nil {
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM retro_themes WHERE signature IN (
				SELECT jsonb_array_elements_text($1::jsonb))`, scopeArg); err != nil {
			return fmt.Errorf("store: delete themes in scope: %w", err)
		}
	} else {
		if _, err := tx.ExecContext(ctx, `DELETE FROM retro_themes`); err != nil {
			return fmt.Errorf("store: delete themes: %w", err)
		}
	}

	// One GROUP BY rebuilds the table. runs_low/medium/high are DISTINCT RUN
	// counts per severity bucket, and a run that emitted the same signature
	// at two severities contributes to both — a fact about that run, not an
	// error to average away.
	q := `
		INSERT INTO retro_themes (
			signature, subsystem, first_seen_at, last_seen_at,
			occurrences, distinct_runs, runs_high, runs_medium, runs_low,
			sample_change_low, sample_change_high, sample_claim, sample_run_id
		)
		SELECT
			o.signature,
			o.subsystem,
			MIN(o.created_at),
			MAX(o.created_at),
			COUNT(*),
			COUNT(DISTINCT o.run_id),
			COUNT(DISTINCT o.run_id) FILTER (WHERE o.severity = 'high'),
			COUNT(DISTINCT o.run_id) FILTER (WHERE o.severity = 'medium'),
			COUNT(DISTINCT o.run_id) FILTER (WHERE o.severity = 'low'),
			-- Prefer the precise low-severity reading as the low sample, and
			-- the escalation as the high one. Both are retained: the low one
			-- is often the more precise reading of the same pattern.
			(ARRAY_AGG(o.suggested_change ORDER BY
				CASE o.severity WHEN 'low' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, o.created_at))[1],
			(ARRAY_AGG(o.suggested_change ORDER BY
				CASE o.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, o.created_at))[1],
			(ARRAY_AGG(o.claim ORDER BY o.created_at DESC))[1],
			(ARRAY_AGG(o.run_id ORDER BY o.created_at DESC))[1]
		FROM retrospective_observations o
		JOIN retrospectives r ON r.id = o.retrospective_id
		WHERE r.status = 'succeeded'` + scopeFilter + `
		GROUP BY o.signature, o.subsystem
		ON CONFLICT (signature, subsystem) DO UPDATE SET
			first_seen_at = excluded.first_seen_at,
			last_seen_at  = excluded.last_seen_at,
			occurrences    = excluded.occurrences,
			distinct_runs  = excluded.distinct_runs,
			runs_high      = excluded.runs_high,
			runs_medium    = excluded.runs_medium,
			runs_low       = excluded.runs_low,
			sample_change_low  = excluded.sample_change_low,
			sample_change_high = excluded.sample_change_high,
			sample_claim       = excluded.sample_claim,
			sample_run_id      = excluded.sample_run_id
	`
	// The unscoped query has no placeholder, so it must also carry no
	// argument — Postgres rejects a trailing nil against a param-less
	// statement.
	var execErr error
	if scope != nil {
		_, execErr = tx.ExecContext(ctx, q, scopeArg)
	} else {
		_, execErr = tx.ExecContext(ctx, q)
	}
	if execErr != nil {
		return fmt.Errorf("store: rebuild themes: %w", execErr)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit recompute themes: %w", err)
	}
	return nil
}

// RetroThemeScope limits a recompute to specific signatures.
type RetroThemeScope struct {
	Signatures []string
}

// ObservationsScopeForRun collects the signatures one run's observations
// touched, so a recompute after a write rebuilds only those rows rather than
// the whole table.
func ObservationsScopeForRun(ctx context.Context, s *Store, runID string) (*RetroThemeScope, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT DISTINCT signature FROM retrospective_observations WHERE run_id = $1`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: scope signatures: %w", err)
	}
	defer rows.Close()
	var sigs []string
	for rows.Next() {
		var sig string
		if err := rows.Scan(&sig); err != nil {
			return nil, fmt.Errorf("store: scan signature: %w", err)
		}
		sigs = append(sigs, sig)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: signature rows: %w", err)
	}
	if len(sigs) == 0 {
		return nil, nil
	}
	return &RetroThemeScope{Signatures: sigs}, nil
}

// ListStuckRetrospectives returns retrospectives stuck at `running` past the
// deadline. A retro Job is the only writer and is excluded from
// reconciliation (BOOP-100), so an evicted or OOM-killed Job leaves its row
// at running forever; this is the sweep that clears it.
func (s *Store) ListStuckRetrospectives(ctx context.Context, olderThan time.Duration, limit int) ([]Retrospective, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	cutoff := time.Now().UTC().Add(-olderThan).Format(time.RFC3339Nano)
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+retroCols+` FROM retrospectives
		 WHERE status = 'running' AND started_at < $1
		 ORDER BY started_at ASC LIMIT $2`, cutoff, limit)
	if err != nil {
		return nil, fmt.Errorf("store: list stuck retrospectives: %w", err)
	}
	defer rows.Close()
	var out []Retrospective
	for rows.Next() {
		r, err := scanRetrospective(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: stuck retrospectives rows: %w", err)
	}
	return out, nil
}

// ListRetrospectivesAwaitingSubmitRetry returns the rows the retry pass may
// retry or reconcile: the row has a submission retry marker, its scheduled
// time has arrived, it is inside the retry window, and its repo is allowed.
// At the attempt cap, a remaining marker means the final outcome was not
// recorded. The caller checks for an existing Job without submitting again.
//
// retry_after is the ONLY retryability marker. The stuck sweep and every
// successful analysis leave it NULL, so a Job that already ran can never enter
// this set (BOOP-442).
//
// due and since are passed in rather than read from the database clock, so the
// pass and the rows it writes share one clock, matching ListStuckRetrospectives.
func (s *Store) ListRetrospectivesAwaitingSubmitRetry(
	ctx context.Context,
	due, since time.Time,
	maxAttempts, limit int,
	repoAllowlist []string,
) ([]Retrospective, error) {
	if maxAttempts <= 0 {
		return nil, fmt.Errorf("store: ListRetrospectivesAwaitingSubmitRetry: max attempts must be > 0")
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	allowlist, err := jsonTextArray(repoAllowlist)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+retroCols+` FROM retrospectives
		WHERE status = 'failed'
		  AND retry_after IS NOT NULL
		  AND retry_after <= $1
		  AND submit_attempts <= $2
		  AND started_at >= $3
		  AND (jsonb_array_length($4::jsonb) = 0
		       OR (reviewed_owner || '/' || reviewed_repo) IN (
		             SELECT jsonb_array_elements_text($4::jsonb)))
		ORDER BY started_at ASC, id ASC
		LIMIT $5
	`,
		due.UTC().Format(time.RFC3339Nano),
		maxAttempts,
		since.UTC().Format(time.RFC3339Nano),
		allowlist,
		limit,
	)
	if err != nil {
		return nil, fmt.Errorf("store: list retrospectives awaiting submit retry: %w", err)
	}
	defer rows.Close()
	var out []Retrospective
	for rows.Next() {
		r, err := scanRetrospective(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: submit retry rows: %w", err)
	}
	return out, nil
}

// RetroSubmitClaim names the observed row version and lease boundaries.
// ObservedAttempts is before this claim; bookkeeping uses the persisted
// post-claim count, called claimedAttempts.
type RetroSubmitClaim struct {
	ObservedAttempts int
	MaxAttempts      int
	Now              time.Time
	LeaseUntil       time.Time
}

// ClaimRetrospectiveSubmitRetry reserves a due row until LeaseUntil. Below
// MaxAttempts it spends one attempt; at MaxAttempts it leases reconciliation
// only. The due predicate blocks both stale and refreshed concurrent readers.
func (s *Store) ClaimRetrospectiveSubmitRetry(ctx context.Context, id string, claim RetroSubmitClaim) (bool, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE retrospectives
		-- Below the cap, spend an attempt. At the cap, reserve only an outcome check.
		SET submit_attempts = CASE WHEN submit_attempts < $5 THEN submit_attempts + 1 ELSE submit_attempts END,
		    retry_after = $3
		WHERE id = $1
		  AND submit_attempts = $2
		  AND submit_attempts <= $5
		  AND status = 'failed'
		  AND retry_after IS NOT NULL
		  AND retry_after <= $4
	`, id, claim.ObservedAttempts, claim.LeaseUntil.UTC().Format(time.RFC3339Nano), claim.Now.UTC().Format(time.RFC3339Nano), claim.MaxAttempts)
	if err != nil {
		return false, fmt.Errorf("store: claim retrospective submit retry: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// ErrStaleRetroSubmitAttempt means a guarded bookkeeping write did not apply.
// Callers must not log a scheduled retry or recorded dispatch for this result.
var ErrStaleRetroSubmitAttempt = errors.New("store: stale retrospective submission attempt")

// MarkRetrospectiveSubmitFailed records a receiver submission failure.
// retryAfter schedules the next attempt; nil makes the failure terminal.
// claimedAttempts is the persisted count after insert or claim. Runtime
// progress or a newer claim rejects this write with ErrStaleRetroSubmitAttempt.
// On that sentinel only, the returned row is a refreshed snapshot, not a
// successfully written result. Other errors return a zero-value row.
func (s *Store) MarkRetrospectiveSubmitFailed(ctx context.Context, id, errMsg string, claimedAttempts int, retryAfter *time.Time) (Retrospective, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE retrospectives
		SET status = 'failed', error = $2, retry_after = $3
		WHERE id = $1 AND submit_attempts = $4
		  AND (status = 'pending' OR (status = 'failed' AND retry_after IS NOT NULL))
	`, id, nullString(errMsg), nullTimePtr(retryAfter), claimedAttempts)
	if err != nil {
		return Retrospective{}, fmt.Errorf("store: mark retrospective submit failed: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return Retrospective{}, err
	}
	row, err := s.GetRetrospective(ctx, id)
	if err != nil {
		return Retrospective{}, err
	}
	if n == 0 {
		return row, ErrStaleRetroSubmitAttempt
	}
	return row, nil
}

// MarkRetrospectiveJobDispatched clears this attempt's submission failure.
// Only a failed row with a submission marker returns to pending. Runtime
// states, including failed after the stuck sweep, keep their status and error.
// claimedAttempts is the persisted count after insert or claim. A newer
// claim rejects this write with ErrStaleRetroSubmitAttempt.
// On that sentinel only, the returned row is a refreshed snapshot, not a
// successfully written result. Other errors return a zero-value row.
func (s *Store) MarkRetrospectiveJobDispatched(ctx context.Context, id string, claimedAttempts int) (Retrospective, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE retrospectives
		SET status = CASE WHEN status = 'failed' AND retry_after IS NOT NULL THEN 'pending' ELSE status END,
		    error = CASE WHEN status = 'failed' AND retry_after IS NOT NULL THEN NULL ELSE error END,
		    retry_after = NULL
		WHERE id = $1 AND submit_attempts = $2
	`, id, claimedAttempts)
	if err != nil {
		return Retrospective{}, fmt.Errorf("store: mark retrospective job dispatched: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return Retrospective{}, err
	}
	row, err := s.GetRetrospective(ctx, id)
	if err != nil {
		return Retrospective{}, err
	}
	if n == 0 {
		return row, ErrStaleRetroSubmitAttempt
	}
	return row, nil
}

// RetroSpendThisMonth sums the month's retrospective cost. BOOP-105's budget
// ceiling reads it at the top of every sampler tick, so the check must run
// before any candidate is selected.
func (s *Store) RetroSpendThisMonth(ctx context.Context) (float64, error) {
	var total sql.NullFloat64
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(retro_cost_usd), 0) FROM retrospectives
		WHERE started_at >= date_trunc('month', now())
	`).Scan(&total)
	if err != nil {
		return 0, fmt.Errorf("store: retro spend this month: %w", err)
	}
	return total.Float64, nil
}

// -- scanning --------------------------------------------------------------
// rowScanner (sql.Row and sql.Rows) is declared once in runs.go.

func scanRetrospective(sc rowScanner) (Retrospective, error) {
	var (
		r          Retrospective
		stratum    string
		status     string
		errText    sql.NullString
		reviewedPR int64
		durationMS sql.NullInt64
		model      sql.NullString
		notesRaw   []byte
		startedAt  string
		endedAt    sql.NullString
		retryAfter sql.NullString
	)
	if err := sc.Scan(
		&r.ID, &r.RunID, &r.TenantID, &stratum, &r.WindowSeed, &status, &errText,
		&r.ReviewedOwner, &r.ReviewedRepo, &reviewedPR, &r.ReviewedSHA,
		&r.FindingsTotal, &r.TruePositives, &r.FalsePositives, &r.SeverityMismatch,
		&r.ObservationsCount, &r.RetroCostUSD, &r.RetroInputTokens,
		&r.RetroOutputTokens, &durationMS, &model, &notesRaw, &startedAt, &endedAt,
		&r.SubmitAttempts, &retryAfter,
	); err != nil {
		return Retrospective{}, err
	}
	r.Stratum = RetroStratum(stratum)
	r.Status = RetroStatus(status)
	r.ReviewedPR = reviewedPR
	r.Error = nullStringFrom(errText)
	if durationMS.Valid {
		v := durationMS.Int64
		r.RetroDurationMS = &v
	}
	r.Model = nullStringFrom(model)
	if len(notesRaw) > 0 {
		// A malformed notes blob must not lose the row: the claims and the
		// counters are the substance, the notes are commentary.
		_ = json.Unmarshal(notesRaw, &r.Notes)
	}
	if r.Notes == nil {
		r.Notes = map[string]string{}
	}
	r.StartedAt, _ = time.Parse(time.RFC3339Nano, startedAt)
	if endedAt.Valid {
		if t, err := time.Parse(time.RFC3339Nano, endedAt.String); err == nil {
			r.EndedAt = &t
		}
	}
	if retryAfter.Valid {
		if t, err := time.Parse(time.RFC3339Nano, retryAfter.String); err == nil {
			r.RetryAfter = &t
		}
	}
	return r, nil
}

func scanObservation(sc rowScanner) (RetroObservation, error) {
	var (
		o         RetroObservation
		subsystem string
		severity  string
		evidence  string
		findingID sql.NullString
	)
	if err := sc.Scan(
		&o.ID, &o.RetrospectiveID, &o.RunID, &subsystem, &o.Signature, &severity,
		&o.Claim, &evidence, &o.SuggestedChange, &findingID,
	); err != nil {
		return RetroObservation{}, fmt.Errorf("store: scan observation: %w", err)
	}
	o.Subsystem = RetroSubsystem(subsystem)
	o.Severity = RetroSeverity(severity)
	o.FindingID = nullStringFrom(findingID)
	if evidence != "" {
		if err := json.Unmarshal([]byte(evidence), &o.Evidence); err != nil {
			// A malformed evidence array must not lose the observation: the
			// claim and the signature are the aggregation keys, and an
			// unreadable pointer list is a display problem, not a lost row.
			o.Evidence = []string{}
		}
	}
	if o.Evidence == nil {
		o.Evidence = []string{}
	}
	return o, nil
}

func scanTheme(sc rowScanner) (RetroTheme, error) {
	var (
		t          RetroTheme
		subsystem  string
		changeLow  sql.NullString
		changeHigh sql.NullString
		claim      sql.NullString
		runID      sql.NullString
	)
	if err := sc.Scan(
		&t.Signature, &subsystem, &t.FirstSeenAt, &t.LastSeenAt, &t.Occurrences,
		&t.DistinctRuns, &t.RunsHigh, &t.RunsMedium, &t.RunsLow,
		&changeLow, &changeHigh, &claim, &runID,
	); err != nil {
		return RetroTheme{}, fmt.Errorf("store: scan theme: %w", err)
	}
	t.Subsystem = RetroSubsystem(subsystem)
	t.SampleChangeLow = nullStringFrom(changeLow)
	t.SampleChangeHigh = nullStringFrom(changeHigh)
	t.SampleClaim = nullStringFrom(claim)
	t.SampleRunID = nullStringFrom(runID)
	return t, nil
}

// ErrUnknownRetrospective is the sentinel for a run that has no dispatched
// retrospective. Distinct from ErrUnknownRun: the run exists, but nothing
// ever sampled it, so there is no row to update.
var ErrUnknownRetrospective = errors.New("store: unknown retrospective")

// WriteRetroResult persists one retrospective's analysis in a single
// transaction:
//
//  1. FinishRetrospective — counters, cost, model, ended_at, status.
//  2. ReplaceObservations — DELETE + INSERT, so a re-analysis REPLACES
//     rather than appends and a corrected run never leaves two contradictory
//     observation sets.
//  3. RecomputeRetroThemes — for the affected (signature, subsystem) rows.
//
// Any error rolls the whole thing back. A half-written retrospective that
// reports `succeeded` with three of its six observations is worse than a
// failed one: the rollup would count it as complete.
//
// An unknown run returns ErrUnknownRun so the handler answers 202 and the
// runner retries. An unknown retrospective (the run exists but nothing
// sampled it) returns ErrUnknownRetrospective and the handler answers 404 —
// a retry would never succeed, because no row will appear on its own.
func (s *Store) WriteRetroResult(ctx context.Context, runID string, obs []RetroObservation, counters RetroCounters) error {
	row, err := s.GetRetrospectiveForRun(ctx, runID)
	if err != nil {
		if errors.Is(err, ErrUnknownRun) {
			return fmt.Errorf("store: write retro result for run %q: %w", runID, ErrUnknownRun)
		}
		return err
	}
	if row.Status == RetroStatusSkipped {
		return fmt.Errorf("store: retrospective %q is skipped and cannot accept a result: %w",
			row.ID, ErrUnknownRetrospective)
	}

	// The theme scope must cover BOTH the signatures about to be written AND
	// any this run previously carried. Scoping only to the new set would
	// leave a signature that a re-analysis no longer emits counted in the
	// rollup forever: the observation is gone from the observations table,
	// but nothing ever recomputed the theme row it fed. This has to be read
	// BEFORE the delete, which is why it is not a helper call at the end.
	priorScope, err := ObservationsScopeForRun(ctx, s, runID)
	if err != nil {
		return err
	}
	scopeSignatures := make([]string, 0, len(obs)+4)
	if priorScope != nil {
		scopeSignatures = append(scopeSignatures, priorScope.Signatures...)
	}
	for _, o := range obs {
		scopeSignatures = append(scopeSignatures, o.Signature)
	}
	scopeSignatures = dedupeStrings(scopeSignatures)

	notes := counters.Notes
	if notes == nil {
		notes = map[string]string{}
	}
	notesJSON, err := json.Marshal(notes)
	if err != nil {
		return fmt.Errorf("store: marshal retro notes: %w", err)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin retro result tx: %w", err)
	}
	defer tx.Rollback()

	ended := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := tx.ExecContext(ctx, `
		UPDATE retrospectives SET
			status = 'succeeded', retry_after = NULL,
			findings_total = $1, true_positives = $2, false_positives = $3,
			severity_mismatch = $4, observations_count = $5,
			retro_cost_usd = $6, retro_input_tokens = $7, retro_output_tokens = $8,
			model = $9, notes = $10, ended_at = $11
		WHERE id = $12
	`,
		counters.FindingsTotal, counters.TruePositives, counters.FalsePositives,
		counters.SeverityMismatch, int64(len(obs)), counters.CostUSD,
		counters.InputTokens, counters.OutputTokens,
		nullString(counters.Model), notesJSON, ended, row.ID,
	)
	if err != nil {
		return fmt.Errorf("store: update retro result: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("store: retrospective %q vanished: %w", row.ID, ErrUnknownRetrospective)
	}

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM retrospective_observations WHERE retrospective_id = $1`, row.ID); err != nil {
		return fmt.Errorf("store: clear retro observations: %w", err)
	}
	ins, err := tx.PrepareContext(ctx, `
		INSERT INTO retrospective_observations (
			retrospective_id, run_id, subsystem, signature, severity,
			claim, evidence, suggested_change, finding_id
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
	`)
	if err != nil {
		return fmt.Errorf("store: prepare retro observations: %w", err)
	}
	defer ins.Close()
	for _, o := range obs {
		if !ValidRetroSubsystem(o.Subsystem) {
			return fmt.Errorf("store: invalid subsystem %q", o.Subsystem)
		}
		if !ValidRetroSeverity(o.Severity) {
			return fmt.Errorf("store: invalid severity %q", o.Severity)
		}
		evidence := o.Evidence
		if evidence == nil {
			evidence = []string{}
		}
		raw, err := json.Marshal(evidence)
		if err != nil {
			return fmt.Errorf("store: marshal evidence: %w", err)
		}
		if _, err := ins.ExecContext(ctx,
			row.ID, runID, string(o.Subsystem), o.Signature, string(o.Severity),
			o.Claim, string(raw), o.SuggestedChange, nullStringPtr(o.FindingID),
		); err != nil {
			return fmt.Errorf("store: insert retro observation: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit retro result: %w", err)
	}

	// The theme recompute is its own transaction on purpose: it reads across
	// all successful retrospectives, so holding the write tx open for a
	// table-wide GROUP BY would widen the lock for no benefit. A recompute
	// that fails leaves the rollup one recompute behind, which
	// RecomputeRetroThemes is exposed to repair.
	scope := &RetroThemeScope{Signatures: scopeSignatures}
	if err := s.RecomputeRetroThemes(ctx, scope); err != nil {
		return fmt.Errorf("store: recompute themes after result: %w", err)
	}
	return nil
}

// dedupeStrings preserves first-seen order. The scope is a set; the order
// only affects which row a same-prefix truncation would keep, and
// RecomputeRetroThemes rebuilds every named signature anyway.
func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// RetroStatusCounts tallies retrospectives by "stratum/status" over a
// window. The composite key keeps the Prometheus label set small and stable
// rather than emitting only the combinations that happen to exist.
func (s *Store) RetroStatusCounts(ctx context.Context, from, to time.Time) (map[string]int, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT stratum, status, COUNT(*) FROM retrospectives
		WHERE started_at >= $1 AND started_at <= $2
		GROUP BY stratum, status
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: retro status counts: %w", err)
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var stratum, status string
		var n int
		if err := rows.Scan(&stratum, &status, &n); err != nil {
			return nil, fmt.Errorf("store: scan retro status count: %w", err)
		}
		out[stratum+"/"+status] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: retro status count rows: %w", err)
	}
	return out, nil
}

// RetroObservationCounts tallies observations by "subsystem,severity" over a
// window. The key is pre-joined into one label string so the caller does not
// have to know the label syntax.
func (s *Store) RetroObservationCounts(ctx context.Context, from, to time.Time) (map[string]int, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT o.subsystem, o.severity, COUNT(*)
		FROM retrospective_observations o
		JOIN retrospectives r ON r.id = o.retrospective_id
		WHERE r.status = 'succeeded'
		  AND o.created_at >= $1 AND o.created_at <= $2
		GROUP BY o.subsystem, o.severity
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: retro observation counts: %w", err)
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var subsystem, severity string
		var n int
		if err := rows.Scan(&subsystem, &severity, &n); err != nil {
			return nil, fmt.Errorf("store: scan retro observation count: %w", err)
		}
		out[fmt.Sprintf("subsystem=%q,severity=%q", subsystem, severity)] = n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: retro observation count rows: %w", err)
	}
	return out, nil
}

// RetroScopeViolations sums the scope-gate drop counts the runner recorded in
// its notes. It reads the persisted notes map rather than a second counter,
// because a dedicated column would be a second thing to keep in step with
// the note a human reads on the console.
//
// The runner's phrasing is "N observation(s) dropped (X scope, Y uncited)";
// only the leading count is parsed. A note that does not parse contributes
// nothing rather than failing the scrape — a scope alarm is not worth taking
// /metrics down for.
func (s *Store) RetroScopeViolations(ctx context.Context, from, to time.Time) (int, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT notes FROM retrospectives
		WHERE started_at >= $1 AND started_at <= $2 AND status = 'succeeded'
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return 0, fmt.Errorf("store: retro scope violations: %w", err)
	}
	defer rows.Close()
	total := 0
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return 0, fmt.Errorf("store: scan retro notes: %w", err)
		}
		var notes map[string]string
		if err := json.Unmarshal(raw, &notes); err != nil {
			continue
		}
		note, ok := notes["scope_violations"]
		if !ok {
			continue
		}
		n, err := leadingInt(note)
		if err != nil {
			continue
		}
		total += n
	}
	if err := rows.Err(); err != nil {
		return 0, fmt.Errorf("store: retro scope violation rows: %w", err)
	}
	return total, nil
}

// leadingInt parses the leading integer of a string, which is how the runner
// writes its scope-violation note ("12 observation(s) dropped ...").
func leadingInt(s string) (int, error) {
	s = strings.TrimSpace(s)
	end := 0
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	if end == 0 {
		return 0, fmt.Errorf("no leading integer in %q", s)
	}
	n, err := strconv.Atoi(s[:end])
	if err != nil {
		return 0, err
	}
	return n, nil
}

// RetroObservationTotal counts observations kept by SUCCESSFUL
// retrospectives over a window. Paired with RetroScopeViolations it gives
// the scope-drift ratio: dropped / (kept + dropped).
func (s *Store) RetroObservationTotal(ctx context.Context, from, to time.Time) (int, error) {
	var n sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM retrospective_observations o
		JOIN retrospectives r ON r.id = o.retrospective_id
		WHERE r.status = 'succeeded'
		  AND o.created_at >= $1 AND o.created_at <= $2
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano)).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: retro observation total: %w", err)
	}
	return int(n.Int64), nil
}
