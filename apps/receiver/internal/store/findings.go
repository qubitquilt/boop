package store

// Per-finding telemetry.
//
// Schema lives in migrations.go (v7). Findings are emitted
// by the runner at end-of-run in a single batch; the runner
// is the source of truth for `posted` (a finding is
// "posted" iff the runner posted it as an inline comment
// or referenced it from the summary; a kill-filtered
// candidate lands with posted=0 + rejected_reason).

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// Finding is one row of the findings table. The shape
// mirrors the runner's Finding type (apps/runner/src/types.ts:
// Finding) plus the columns the store owns (posted,
// posted_comment_id, rejected_reason, recorded_at).
//
// PK is the synthetic INTEGER PRIMARY KEY used by other
// tables' FKs (reactions.finding_pk, bot_findings.finding_pk).
// The natural (run_id, id) UNIQUE key is what the runner
// uses for replace-at-end-of-run semantics.
type Finding struct {
	PK       int64   `json:"pk"`
	ID       string  `json:"id"`
	RunID    string  `json:"run_id"`
	Lens     string  `json:"lens"`
	Severity string  `json:"severity"`
	Kind     string  `json:"kind,omitempty"`
	Path     *string `json:"path,omitempty"`
	Line     *int    `json:"line,omitempty"`
	// BOOP-301: the verbatim anchored snippet the runner copied from the
	// narrator's inline. It is not persisted on `findings` (per-run rows
	// are pruned); it is stored on pr_findings and used to derive the
	// PR-scoped finding_key.
	Snippet         *string `json:"snippet,omitempty"`
	Headline        string  `json:"headline"`
	Rationale       string  `json:"rationale"`
	Posted          bool    `json:"posted"`
	PostedCommentID *int64  `json:"posted_comment_id,omitempty"`
	RejectedReason  *string `json:"rejected_reason,omitempty"`
	// BOOP-96. The machine-readable death stage. Set by the runner when it
	// knows, and derived from the rejected_reason prefix when it does not —
	// see RejectStageFromReason. Empty means the reason was unrecognised,
	// which is reported as NULL rather than guessed.
	RejectStage *string `json:"reject_stage,omitempty"`
	// BOOP-97. The validator's free-text rationale, quoted verbatim by a
	// retrospective. Empty when the validator supplied none of its own (the
	// runner deliberately does not record the fallback sentinel — it
	// describes the validator, not the finding).
	ValidatorReason *string `json:"validator_reason,omitempty"`
	// BOOP-97. confirmed | rejected | revised | unavailable. The enum a
	// retrospective filters on, so it need not parse prose to find the
	// fail-forward cases. Empty when a runner predating the field sent
	// neither column.
	ValidatorVerdict string `json:"validator_verdict,omitempty"`
	// BOOP-317: the independent adversary pass's action and reason.
	// Empty on a kept finding (the pass had no change to record) and on
	// runs whose pass was disabled — "no opinion" is not "agreed".
	AdversaryVerdict string    `json:"adversary_verdict,omitempty"`
	AdversaryReason  string    `json:"adversary_reason,omitempty"`
	RecordedAt       time.Time `json:"recorded_at"`
}

// The four validator verdicts (BOOP-97). "unavailable" is the one the
// store synthesises: the validator fails forward, so a run whose validator
// threw reports `confirmed` on every finding while having confirmed none of
// them.
const (
	ValidatorVerdictConfirmed   = "confirmed"
	ValidatorVerdictRejected    = "rejected"
	ValidatorVerdictRevised     = "revised"
	ValidatorVerdictUnavailable = "unavailable"
)

// The adversary pass actions (BOOP-317). The column is the action, not a
// past-tense variant: "drop" / "downgrade" match the runner's
// AdversaryAction and the reject stage it stamps.
const (
	AdversaryVerdictDrop      = "drop"
	AdversaryVerdictDowngrade = "downgrade"
)

// ValidAdversaryVerdict reports whether s is one of the two actions.
// Empty is valid and means "no opinion" (a kept finding or a disabled
// pass); an unrecognized string is dropped rather than trusted.
func ValidAdversaryVerdict(s string) bool {
	switch s {
	case "", AdversaryVerdictDrop, AdversaryVerdictDowngrade:
		return true
	}
	return false
}

// NormalizeAdversaryVerdict is the store-boundary last word: an unknown
// value becomes empty, never a label a retrospective would filter on.
func NormalizeAdversaryVerdict(s string) string {
	if ValidAdversaryVerdict(s) {
		return s
	}
	return ""
}

// ValidatorFallbackReason must stay byte-identical to
// VALIDATOR_FALLBACK_REASON in apps/runner/src/lib/validate.ts.
//
// These two declarations are a cross-language pair. A change to one is a
// change to both, and BOOP-97 owns that edit — nothing else may move
// either string without re-checking the other, because the store compares
// the reason to decide whether a confirmation was earned.
const ValidatorFallbackReason = "validator unavailable"

// ValidValidatorVerdict reports whether s is one of the four. An
// unrecognized value is dropped at the store boundary rather than coerced:
// a retrospective must never read a verdict the validator never returned.
func ValidValidatorVerdict(s string) bool {
	switch s {
	// "" is valid and means "the runner did not say". It is distinct from
	// an unrecognized string, which is dropped — an empty verdict records
	// the absence of an answer, not a wrong one.
	case "", ValidatorVerdictConfirmed, ValidatorVerdictRejected,
		ValidatorVerdictRevised, ValidatorVerdictUnavailable:
		return true
	}
	return false
}

// NormalizeValidatorVerdict applies the two rules the store owns, in order:
// an unknown string is dropped (empty), and the fallback reason is rewritten
// to "unavailable" regardless of what the runner claimed.
//
// This is the last place that can distinguish an earned confirmation from a
// fail-forward one, and a retrospective reading the column should not have
// to know the fallback sentinel.
func NormalizeValidatorVerdict(verdict, reason string) string {
	if verdict != "" && !ValidValidatorVerdict(verdict) {
		verdict = ""
	}
	if reason == ValidatorFallbackReason {
		return ValidatorVerdictUnavailable
	}
	return verdict
}

// ReplaceFindings atomically replaces the per-run rows in
// the findings table. Same shape as ReplaceLensTelemetry:
// DELETE + INSERTs in a single transaction so a partial
// batch never lands. The runner's at-least-once re-delivery
// is safe because (run_id, id) is unique; a re-run lands on
// the same rows.
//
// An empty batch is allowed and means "this run had no
// findings recorded" — the table is left empty for the
// run.
func (s *Store) ReplaceFindings(ctx context.Context, runID string, rows []Finding) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin findings tx: %w", err)
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `DELETE FROM findings WHERE run_id = $1`, runID); err != nil {
		return fmt.Errorf("store: clear findings: %w", err)
	}
	if len(rows) == 0 {
		return tx.Commit()
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO findings (
			id, run_id, lens, severity,
			path, line, headline, rationale,
			posted, posted_comment_id, rejected_reason, reject_stage,
			validator_reason, validator_verdict,
			adversary_verdict, adversary_reason, recorded_at, kind
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
		ON CONFLICT(run_id, id) DO UPDATE SET
			lens = excluded.lens,
			severity = excluded.severity,
			path = excluded.path,
			line = excluded.line,
			headline = excluded.headline,
			rationale = excluded.rationale,
			posted = excluded.posted,
			posted_comment_id = excluded.posted_comment_id,
			rejected_reason = excluded.rejected_reason,
			reject_stage = excluded.reject_stage,
			validator_reason = excluded.validator_reason,
			validator_verdict = excluded.validator_verdict,
			adversary_verdict = excluded.adversary_verdict,
			adversary_reason = excluded.adversary_reason,
			recorded_at = excluded.recorded_at,
			kind = excluded.kind
	`)
	if err != nil {
		return fmt.Errorf("store: prepare findings: %w", err)
	}
	defer stmt.Close()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, r := range rows {
		if r.ID == "" {
			return fmt.Errorf("store: insert finding: empty id")
		}
		// BOOP-96: the runner's explicit reject_stage wins; otherwise
		// derive it from the reason prefix so a Job predating the field
		// still populates the column.
		rejectStage := r.RejectStage
		if (rejectStage == nil || *rejectStage == "") && r.RejectedReason != nil {
			if derived := RejectStageFromReason(*r.RejectedReason); derived != "" {
				derivedStage := derived
				rejectStage = &derivedStage
			}
		}
		// BOOP-97: the store is the last place that can tell an earned
		// confirmation from a fail-forward one, so the verdict is normalized
		// here rather than trusted from the wire.
		reasonText := ""
		if r.ValidatorReason != nil {
			reasonText = *r.ValidatorReason
		}
		verdict := NormalizeValidatorVerdict(r.ValidatorVerdict, reasonText)
		if _, err := stmt.ExecContext(ctx,
			r.ID, runID, nullString(r.Lens), nullString(r.Severity),
			nullStringPtr(r.Path), nullIntPtr(r.Line),
			nullString(r.Headline), nullString(r.Rationale),
			boolToInt(r.Posted), nullInt64Ptr(r.PostedCommentID),
			nullStringPtr(r.RejectedReason), nullStringPtr(rejectStage),
			nullStringPtr(r.ValidatorReason), nullString(verdict),
			nullString(NormalizeAdversaryVerdict(r.AdversaryVerdict)),
			nullString(r.AdversaryReason), now, nullString(r.Kind),
		); err != nil {
			return fmt.Errorf("store: insert finding %s/%s: %w", runID, r.ID, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit findings: %w", err)
	}
	return nil
}

// ListFindings returns the per-run findings, ordered by
// posted desc (live findings first), then severity (blocking
// before follow-up before optional before info), then
// headline asc (stable).
func (s *Store) ListFindings(ctx context.Context, runID string) ([]Finding, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT pk, id, run_id, lens, severity,
			path, line, headline, rationale,
			posted, posted_comment_id, rejected_reason, reject_stage,
			validator_reason, COALESCE(validator_verdict, ''),
			COALESCE(adversary_verdict, ''), COALESCE(adversary_reason, ''), recorded_at, COALESCE(kind, '')
		FROM findings
		WHERE run_id = $1
		ORDER BY posted DESC,
			CASE severity
				WHEN 'blocking'  THEN 0
				WHEN 'follow-up' THEN 1
				WHEN 'optional'  THEN 2
				WHEN 'info'      THEN 3
				ELSE 4
			END,
			headline ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list findings: %w", err)
	}
	defer rows.Close()
	var out []Finding
	for rows.Next() {
		var (
			f          Finding
			path       sql.NullString
			line       sql.NullInt64
			posted     int
			cmtID      sql.NullInt64
			reason     sql.NullString
			stage      sql.NullString
			vReason    sql.NullString
			vVerdict   string
			advVerdict string
			advReason  string
			recAt      string
		)
		if err := rows.Scan(
			&f.PK, &f.ID, &f.RunID, &f.Lens, &f.Severity,
			&path, &line, &f.Headline, &f.Rationale,
			&posted, &cmtID, &reason, &stage,
			&vReason, &vVerdict, &advVerdict, &advReason, &recAt, &f.Kind,
		); err != nil {
			return nil, fmt.Errorf("store: scan finding: %w", err)
		}
		f.RejectStage = nullStringFrom(stage)
		f.ValidatorReason = nullStringFrom(vReason)
		f.ValidatorVerdict = vVerdict
		f.AdversaryVerdict = advVerdict
		f.AdversaryReason = advReason
		if path.Valid {
			f.Path = &path.String
		}
		if line.Valid {
			v := int(line.Int64)
			f.Line = &v
		}
		f.Posted = posted != 0
		if cmtID.Valid {
			f.PostedCommentID = &cmtID.Int64
		}
		if reason.Valid {
			f.RejectedReason = &reason.String
		}
		if t, err := time.Parse(time.RFC3339Nano, recAt); err == nil {
			f.RecordedAt = t
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: findings rows: %w", err)
	}
	return out, nil
}

// PriorFindingsForPR returns every posted finding from
// prior runs on the same (owner, repo, pr_number),
// excluding the current run. Used by the runner's
// prior-findings sub-stage on re-review to know what the
// prior run flagged.
//
// "Posted" here means findings with posted=1 — kill-filter
// rejections from prior runs are excluded (the runner
// classifies prior findings against the new diff and
// wants to know what was actually flagged to the author).
func (s *Store) PriorFindingsForPR(
	ctx context.Context,
	owner, repo string,
	prNumber int,
	excludeRunID string,
) ([]Finding, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.pk, f.id, f.run_id, f.lens, f.severity,
			f.path, f.line, f.headline, f.rationale,
			f.posted, f.posted_comment_id, f.rejected_reason, f.reject_stage,
			f.validator_reason, COALESCE(f.validator_verdict, ''), f.recorded_at
		FROM findings f
		JOIN runs r ON r.id = f.run_id
		WHERE r.owner = $1 AND r.repo = $2 AND r.pr_number = $3
		  AND f.posted = 1
		  AND (f.kind IS NULL OR f.kind <> 'non-issue')
		  AND r.id != $4
		  AND r.stale = FALSE
		ORDER BY r.started_at DESC, f.severity ASC
	`, owner, repo, prNumber, excludeRunID)
	if err != nil {
		return nil, fmt.Errorf("store: prior findings for pr: %w", err)
	}
	defer rows.Close()
	var out []Finding
	for rows.Next() {
		var (
			f        Finding
			path     sql.NullString
			line     sql.NullInt64
			posted   int
			cmtID    sql.NullInt64
			reason   sql.NullString
			stage    sql.NullString
			vReason  sql.NullString
			vVerdict string
			recAt    string
		)
		if err := rows.Scan(
			&f.PK, &f.ID, &f.RunID, &f.Lens, &f.Severity,
			&path, &line, &f.Headline, &f.Rationale,
			&posted, &cmtID, &reason, &stage,
			&vReason, &vVerdict, &recAt,
		); err != nil {
			return nil, fmt.Errorf("store: scan prior finding: %w", err)
		}
		f.RejectStage = nullStringFrom(stage)
		f.ValidatorReason = nullStringFrom(vReason)
		f.ValidatorVerdict = vVerdict
		if path.Valid {
			f.Path = &path.String
		}
		if line.Valid {
			v := int(line.Int64)
			f.Line = &v
		}
		f.Posted = posted != 0
		if cmtID.Valid {
			f.PostedCommentID = &cmtID.Int64
		}
		if reason.Valid {
			f.RejectedReason = &reason.String
		}
		if t, err := time.Parse(time.RFC3339Nano, recAt); err == nil {
			f.RecordedAt = t
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: prior findings rows: %w", err)
	}
	return out, nil
}

// PriorNonIssuesForRun returns verified non-issues from the newest prior
// run of this tenant and PR, not a union that could resurrect stale ground.
// An empty newest run stays empty; older results are never substituted.
func (s *Store) PriorNonIssuesForRun(ctx context.Context, runID string) ([]Finding, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.id, f.lens, f.severity, f.path, f.line, f.headline, f.rationale, f.kind
		FROM findings f
		WHERE f.run_id = (
			SELECT prior.id FROM runs current_run
			JOIN runs prior ON prior.tenant_id IS NOT DISTINCT FROM current_run.tenant_id
				AND prior.owner = current_run.owner AND prior.repo = current_run.repo
				AND prior.pr_number = current_run.pr_number
			WHERE current_run.id = $1 AND prior.id <> current_run.id
				AND prior.started_at < current_run.started_at
				AND prior.commit_sha <> current_run.commit_sha
			ORDER BY prior.started_at DESC, prior.id DESC LIMIT 1
		) AND f.posted = 1 AND f.kind = 'non-issue'
		ORDER BY f.pk ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: prior non-issues: %w", err)
	}
	defer rows.Close()
	var out []Finding
	for rows.Next() {
		var f Finding
		var path sql.NullString
		var line sql.NullInt64
		if err := rows.Scan(&f.ID, &f.Lens, &f.Severity, &path, &line, &f.Headline, &f.Rationale, &f.Kind); err != nil {
			return nil, fmt.Errorf("store: scan prior non-issue: %w", err)
		}
		f.Path = nullStringFrom(path)
		if line.Valid {
			v := int(line.Int64)
			f.Line = &v
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: prior non-issues rows: %w", err)
	}
	return out, nil
}

// FindingKillFilterStats is the load-bearing signal for
// "is the kill filter well-tuned?". emitted = total
// findings the runner parsed out of the LLM (including
// kill-filter rejections). posted = those the runner
// actually posted. The ratio is the headline number.
type FindingKillFilterStats struct {
	Lens     string  `json:"lens"`
	Severity string  `json:"severity"`
	Emitted  int64   `json:"emitted"`
	Posted   int64   `json:"posted"`
	Ratio    float64 `json:"ratio"`
}

// KillFilterRatio returns the per-(lens, severity) kill-
// filter ratio over the time window. Rows with emitted=0
// are omitted; the caller is the dashboard's "By lens ×
// severity" page.
func (s *Store) KillFilterRatio(ctx context.Context, from, to time.Time) ([]FindingKillFilterStats, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			COALESCE(NULLIF(lens, ''), '(unknown)') AS lens,
			severity,
			COUNT(*) AS emitted,
			COALESCE(SUM(posted), 0) AS posted
		FROM findings f
		JOIN runs r ON r.id = f.run_id
		WHERE r.started_at >= $1 AND r.started_at <= $2
		GROUP BY lens, severity
		ORDER BY lens ASC, severity ASC
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: kill-filter ratio: %w", err)
	}
	defer rows.Close()
	var out []FindingKillFilterStats
	for rows.Next() {
		var s FindingKillFilterStats
		if err := rows.Scan(&s.Lens, &s.Severity, &s.Emitted, &s.Posted); err != nil {
			return nil, fmt.Errorf("store: scan kill-filter row: %w", err)
		}
		if s.Emitted > 0 {
			s.Ratio = float64(s.Posted) / float64(s.Emitted)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: kill-filter rows: %w", err)
	}
	return out, nil
}

// nullStringPtr returns nil for an empty string pointer;
// otherwise a *string with the value. SQLite stores NULL for
// nil pointers in the database/sql Scan path; the runner's
// optional fields (path, line, posted_comment_id,
// rejected_reason) round-trip cleanly.
func nullStringPtr(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

func nullIntPtr(i *int) any {
	if i == nil {
		return nil
	}
	return int64(*i)
}

// nullStringFrom is the scan-side inverse: a NULL column becomes a nil
// pointer rather than a pointer to "". Every nullable TEXT column in the
// store scans through it so the distinction between "absent" and "empty"
// survives the round trip.
func nullStringFrom(ns sql.NullString) *string {
	if !ns.Valid {
		return nil
	}
	v := ns.String
	return &v
}
