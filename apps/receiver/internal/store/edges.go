package store

// BOOP-561 (#1071): typed link graph between tickets, pull requests, commits,
// and review runs.
//
// Edges are tenant-scoped, directed, and idempotent: inserting an identical
// (tenant_id, from_type, from_ref, to_type, to_ref, kind) tuple is a no-op.
// Deleting a tenant cascades cleanly to all of its edges via ON DELETE CASCADE.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// EdgeNodeType is the closed vocabulary for link graph node types.
// Keep in sync with edges_from_type_check and edges_to_type_check in
// migrateV76, widened by migrateV80
// (apps/receiver/internal/store/migrations.go).
type EdgeNodeType string

const (
	EdgeNodeTicket   EdgeNodeType = "ticket"
	EdgeNodePR       EdgeNodeType = "pr"
	EdgeNodeCommit   EdgeNodeType = "commit"
	EdgeNodeRun      EdgeNodeType = "run"
	EdgeNodePlanItem EdgeNodeType = "plan_item"
)

// EdgeKind is the closed vocabulary for directed edge kinds in the link graph.
// Keep in sync with edges_kind_check in migrateV76
// (apps/receiver/internal/store/migrations.go).
type EdgeKind string

const (
	EdgeKindPRHasReview        EdgeKind = "pr_has_review"
	EdgeKindPRHasCommit        EdgeKind = "pr_has_commit"
	EdgeKindTicketHasPR        EdgeKind = "ticket_has_pr"
	EdgeKindRunEvaluatesCommit EdgeKind = "run_evaluates_commit"
	EdgeKindPlanItemHasPR      EdgeKind = "plan_item_has_pr"
)

// ErrInvalidEdge is returned when an edge fails input validation (empty tenant
// or ref, or a node type / kind outside the closed vocabulary).
var ErrInvalidEdge = errors.New("store: invalid edge")

// edgeSelectColumns is the shared 8-column projection read by scanEdge across
// all edge queries to prevent scan drift.
const edgeSelectColumns = `id, tenant_id, from_type, from_ref, to_type, to_ref, kind, created_at`

// ValidEdgeNodeType reports whether t is in the closed node type vocabulary.
func ValidEdgeNodeType(t EdgeNodeType) bool {
	switch t {
	case EdgeNodeTicket, EdgeNodePR, EdgeNodeCommit, EdgeNodeRun, EdgeNodePlanItem:
		return true
	}
	return false
}

// ValidEdgeKind reports whether k is in the closed edge kind vocabulary.
func ValidEdgeKind(k EdgeKind) bool {
	switch k {
	case EdgeKindPRHasReview, EdgeKindPRHasCommit, EdgeKindTicketHasPR, EdgeKindRunEvaluatesCommit, EdgeKindPlanItemHasPR:
		return true
	}
	return false
}

// FormatPRRef formats a pull request node reference as "owner/repo#number".
// Returns an empty string when any component is missing or invalid.
func FormatPRRef(owner, repo string, number int) string {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" || number <= 0 {
		return ""
	}
	return fmt.Sprintf("%s/%s#%d", owner, repo, number)
}

// FormatCommitRef formats a commit node reference as "owner/repo@sha".
// Returns an empty string when any component is missing.
func FormatCommitRef(owner, repo, sha string) string {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	sha = strings.TrimSpace(sha)
	if owner == "" || repo == "" || sha == "" {
		return ""
	}
	return fmt.Sprintf("%s/%s@%s", owner, repo, sha)
}

// Edge is one directed row in the edges table.
type Edge struct {
	ID        string       `json:"id"`
	TenantID  string       `json:"tenant_id"`
	FromType  EdgeNodeType `json:"from_type"`
	FromRef   string       `json:"from_ref"`
	ToType    EdgeNodeType `json:"to_type"`
	ToRef     string       `json:"to_ref"`
	Kind      EdgeKind     `json:"kind"`
	CreatedAt time.Time    `json:"created_at"`
}

// InsertEdgeParams carries the fields required to record a link graph edge.
type InsertEdgeParams struct {
	ID       string
	TenantID string
	FromType EdgeNodeType
	FromRef  string
	ToType   EdgeNodeType
	ToRef    string
	Kind     EdgeKind
}

func validateInsertEdgeParams(p InsertEdgeParams) error {
	if strings.TrimSpace(p.TenantID) == "" {
		return fmt.Errorf("%w: empty tenant_id", ErrInvalidEdge)
	}
	if !ValidEdgeNodeType(p.FromType) {
		return fmt.Errorf("%w: invalid from_type %q", ErrInvalidEdge, p.FromType)
	}
	if strings.TrimSpace(p.FromRef) == "" {
		return fmt.Errorf("%w: empty from_ref", ErrInvalidEdge)
	}
	if !ValidEdgeNodeType(p.ToType) {
		return fmt.Errorf("%w: invalid to_type %q", ErrInvalidEdge, p.ToType)
	}
	if strings.TrimSpace(p.ToRef) == "" {
		return fmt.Errorf("%w: empty to_ref", ErrInvalidEdge)
	}
	if !ValidEdgeKind(p.Kind) {
		return fmt.Errorf("%w: invalid kind %q", ErrInvalidEdge, p.Kind)
	}
	return nil
}

func scanEdge(sc rowScanner) (Edge, error) {
	var (
		e         Edge
		fromType  string
		toType    string
		kind      string
		createdAt time.Time
	)
	if err := sc.Scan(
		&e.ID, &e.TenantID, &fromType, &e.FromRef, &toType, &e.ToRef, &kind, &createdAt,
	); err != nil {
		return Edge{}, err
	}
	e.FromType = EdgeNodeType(fromType)
	e.ToType = EdgeNodeType(toType)
	e.Kind = EdgeKind(kind)
	e.CreatedAt = createdAt.UTC()
	return e, nil
}

// insertEdgeTx inserts one edge inside the caller's transaction or pool.
// Re-inserting an identical (tenant_id, from_type, from_ref, to_type, to_ref, kind)
// tuple is an idempotent no-op via ON CONFLICT DO NOTHING.
func insertEdgeTx(ctx context.Context, q execer, p InsertEdgeParams) error {
	if err := validateInsertEdgeParams(p); err != nil {
		return err
	}
	id := strings.TrimSpace(p.ID)
	if id == "" {
		id = uuid.NewString()
	}
	if _, err := q.ExecContext(ctx, `
		INSERT INTO edges (id, tenant_id, from_type, from_ref, to_type, to_ref, kind)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (tenant_id, from_type, from_ref, to_type, to_ref, kind) DO NOTHING
	`,
		id,
		strings.TrimSpace(p.TenantID),
		string(p.FromType),
		strings.TrimSpace(p.FromRef),
		string(p.ToType),
		strings.TrimSpace(p.ToRef),
		string(p.Kind),
	); err != nil {
		return fmt.Errorf("store: insert edge: %w", err)
	}
	return nil
}

// InsertEdge records a directed edge in the link graph. Re-inserting an
// identical edge for the same tenant is an idempotent no-op.
func (s *Store) InsertEdge(ctx context.Context, p InsertEdgeParams) error {
	return insertEdgeTx(ctx, s.db, p)
}

// LinkTicketToPR records a ticket_has_pr edge linking ticketID to owner/repo#prNumber.
func (s *Store) LinkTicketToPR(ctx context.Context, tenantID, ticketID, owner, repo string, prNumber int) error {
	prRef := FormatPRRef(owner, repo, prNumber)
	if prRef == "" {
		return fmt.Errorf("%w: invalid pull request coordinates (%q/%q#%d)", ErrInvalidEdge, owner, repo, prNumber)
	}
	return s.InsertEdge(ctx, InsertEdgeParams{
		TenantID: tenantID,
		FromType: EdgeNodeTicket,
		FromRef:  ticketID,
		ToType:   EdgeNodePR,
		ToRef:    prRef,
		Kind:     EdgeKindTicketHasPR,
	})
}

// recordPRRunEdgesTx writes the core link-graph edges for a persisted PR review
// run inside the caller's transaction:
//   - pr_has_review:        pr(owner/repo#number) -> run(run.ID)
//   - pr_has_commit:        pr(owner/repo#number) -> commit(owner/repo@sha)
//   - run_evaluates_commit: run(run.ID)           -> commit(owner/repo@sha)
//
// Runs without a tenant (legacy single-tenant paths) or without PR coordinates
// (e.g. ticket/repo-anchored runs with pr_number <= 0) are skipped cleanly.
func recordPRRunEdgesTx(ctx context.Context, q execer, r Run) error {
	if strings.TrimSpace(r.TenantID) == "" || strings.TrimSpace(r.ID) == "" {
		return nil
	}
	prRef := FormatPRRef(r.Owner, r.Repo, r.PRNumber)
	if prRef == "" {
		return nil
	}
	if err := insertEdgeTx(ctx, q, InsertEdgeParams{
		TenantID: r.TenantID,
		FromType: EdgeNodePR,
		FromRef:  prRef,
		ToType:   EdgeNodeRun,
		ToRef:    r.ID,
		Kind:     EdgeKindPRHasReview,
	}); err != nil {
		return err
	}
	commitRef := FormatCommitRef(r.Owner, r.Repo, r.CommitSHA)
	if commitRef == "" {
		return nil
	}
	if err := insertEdgeTx(ctx, q, InsertEdgeParams{
		TenantID: r.TenantID,
		FromType: EdgeNodePR,
		FromRef:  prRef,
		ToType:   EdgeNodeCommit,
		ToRef:    commitRef,
		Kind:     EdgeKindPRHasCommit,
	}); err != nil {
		return err
	}
	return insertEdgeTx(ctx, q, InsertEdgeParams{
		TenantID: r.TenantID,
		FromType: EdgeNodeRun,
		FromRef:  r.ID,
		ToType:   EdgeNodeCommit,
		ToRef:    commitRef,
		Kind:     EdgeKindRunEvaluatesCommit,
	})
}

// ListEdgesFrom returns outgoing edges from (tenantID, fromType, fromRef),
// optionally filtered by kind when kind is non-empty.
func (s *Store) ListEdgesFrom(ctx context.Context, tenantID string, fromType EdgeNodeType, fromRef string, kind EdgeKind) ([]Edge, error) {
	if strings.TrimSpace(tenantID) == "" || !ValidEdgeNodeType(fromType) || strings.TrimSpace(fromRef) == "" {
		return nil, fmt.Errorf("%w: invalid ListEdgesFrom filter", ErrInvalidEdge)
	}
	if kind != "" && !ValidEdgeKind(kind) {
		return nil, fmt.Errorf("%w: invalid kind %q", ErrInvalidEdge, kind)
	}
	var (
		rows *sql.Rows
		err  error
	)
	if kind != "" {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+edgeSelectColumns+` FROM edges
			 WHERE tenant_id = $1 AND from_type = $2 AND from_ref = $3 AND kind = $4
			 ORDER BY created_at ASC, id ASC`,
			tenantID, string(fromType), fromRef, string(kind),
		)
	} else {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+edgeSelectColumns+` FROM edges
			 WHERE tenant_id = $1 AND from_type = $2 AND from_ref = $3
			 ORDER BY created_at ASC, id ASC`,
			tenantID, string(fromType), fromRef,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("store: list edges from: %w", err)
	}
	defer rows.Close()
	return collectEdges(rows)
}

// ListEdgesTo returns incoming edges targeting (tenantID, toType, toRef),
// optionally filtered by kind when kind is non-empty.
func (s *Store) ListEdgesTo(ctx context.Context, tenantID string, toType EdgeNodeType, toRef string, kind EdgeKind) ([]Edge, error) {
	if strings.TrimSpace(tenantID) == "" || !ValidEdgeNodeType(toType) || strings.TrimSpace(toRef) == "" {
		return nil, fmt.Errorf("%w: invalid ListEdgesTo filter", ErrInvalidEdge)
	}
	if kind != "" && !ValidEdgeKind(kind) {
		return nil, fmt.Errorf("%w: invalid kind %q", ErrInvalidEdge, kind)
	}
	var (
		rows *sql.Rows
		err  error
	)
	if kind != "" {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+edgeSelectColumns+` FROM edges
			 WHERE tenant_id = $1 AND to_type = $2 AND to_ref = $3 AND kind = $4
			 ORDER BY created_at ASC, id ASC`,
			tenantID, string(toType), toRef, string(kind),
		)
	} else {
		rows, err = s.db.QueryContext(ctx,
			`SELECT `+edgeSelectColumns+` FROM edges
			 WHERE tenant_id = $1 AND to_type = $2 AND to_ref = $3
			 ORDER BY created_at ASC, id ASC`,
			tenantID, string(toType), toRef,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("store: list edges to: %w", err)
	}
	defer rows.Close()
	return collectEdges(rows)
}

func collectEdges(rows *sql.Rows) ([]Edge, error) {
	out := []Edge{}
	for rows.Next() {
		e, err := scanEdge(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan edge: %w", err)
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate edges: %w", err)
	}
	return out, nil
}

// TicketLineageVerdict summarizes the latest recorded verdict for a review run.
type TicketLineageVerdict struct {
	Attempt                   int       `json:"attempt"`
	Outcome                   string    `json:"outcome"`
	Passed                    bool      `json:"passed"`
	TicketCompletionMet       bool      `json:"ticket_completion_met"`
	TicketCompletionScore     float64   `json:"ticket_completion_score"`
	TicketCompletionThreshold float64   `json:"ticket_completion_threshold"`
	CodeCorrectnessMet        bool      `json:"code_correctness_met"`
	CodeCorrectnessScore      float64   `json:"code_correctness_score"`
	CodeCorrectnessThreshold  float64   `json:"code_correctness_threshold"`
	RecordedAt                time.Time `json:"recorded_at"`
}

// TicketLineageRun is one review run linked to a pull request in a ticket's lineage.
type TicketLineageRun struct {
	RunID     string                `json:"run_id"`
	Status    RunStatus             `json:"status"`
	CommitRef string                `json:"commit_ref,omitempty"`
	CommitSHA string                `json:"commit_sha,omitempty"`
	CreatedAt *time.Time            `json:"created_at,omitempty"`
	Verdict   *TicketLineageVerdict `json:"verdict,omitempty"`
}

// TicketLineagePR is one pull request linked to a ticket, with its commits and
// review runs.
type TicketLineagePR struct {
	PRRef   string             `json:"pr_ref"`
	Commits []string           `json:"commits"`
	Runs    []TicketLineageRun `json:"runs"`
}

// TicketLineage is the full lineage graph rooted at a single ticket.
type TicketLineage struct {
	TenantID string            `json:"tenant_id"`
	TicketID string            `json:"ticket_id"`
	PRs      []TicketLineagePR `json:"prs"`
}

// GetTicketLineage answers in a single SQL query which pull requests, commits,
// review runs, and latest verdicts are linked to ticketID within tenantID, and
// whether each latest verdict passed. Every CTE and join is strictly scoped to
// tenantID.
func (s *Store) GetTicketLineage(ctx context.Context, tenantID, ticketID string) (TicketLineage, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ticketID) == "" {
		return TicketLineage{}, fmt.Errorf("%w: tenant_id and ticket_id are required", ErrInvalidEdge)
	}

	rows, err := s.db.QueryContext(ctx, `
		WITH ticket_prs AS (
			SELECT e.to_ref AS pr_ref, e.created_at AS linked_at
			FROM edges e
			WHERE e.tenant_id = $1
			  AND e.from_type = 'ticket'
			  AND e.from_ref = $2
			  AND e.to_type = 'pr'
			  AND e.kind = 'ticket_has_pr'
		),
		pr_commits AS (
			SELECT
				tp.pr_ref,
				COALESCE(
					json_agg(DISTINCT e.to_ref ORDER BY e.to_ref) FILTER (WHERE e.to_ref IS NOT NULL),
					'[]'::json
				) AS commits_json
			FROM ticket_prs tp
			LEFT JOIN edges e
				ON e.tenant_id = $1
			   AND e.from_type = 'pr'
			   AND e.from_ref = tp.pr_ref
			   AND e.to_type = 'commit'
			   AND e.kind = 'pr_has_commit'
			GROUP BY tp.pr_ref
		),
		pr_runs AS (
			SELECT
				e.from_ref AS pr_ref,
				e.to_ref AS run_id,
				e.created_at AS run_linked_at
			FROM edges e
			INNER JOIN ticket_prs tp ON tp.pr_ref = e.from_ref
			WHERE e.tenant_id = $1
			  AND e.from_type = 'pr'
			  AND e.to_type = 'run'
			  AND e.kind = 'pr_has_review'
		),
		run_commits AS (
			SELECT DISTINCT ON (e.from_ref)
				e.from_ref AS run_id,
				e.to_ref AS commit_ref
			FROM edges e
			INNER JOIN pr_runs pr ON pr.run_id = e.from_ref
			WHERE e.tenant_id = $1
			  AND e.from_type = 'run'
			  AND e.to_type = 'commit'
			  AND e.kind = 'run_evaluates_commit'
			ORDER BY e.from_ref, e.created_at DESC, e.id DESC
		),
		latest_verdicts AS (
			SELECT DISTINCT ON (rv.run_id)
				rv.run_id,
				rv.attempt,
				rv.outcome,
				rv.ticket_completion_met,
				rv.ticket_completion_score,
				rv.ticket_completion_threshold,
				rv.code_correctness_met,
				rv.code_correctness_score,
				rv.code_correctness_threshold,
				rv.recorded_at
			FROM run_verdicts rv
			INNER JOIN pr_runs pr ON pr.run_id = rv.run_id
			INNER JOIN runs r ON r.id = rv.run_id AND r.tenant_id = $1
			ORDER BY rv.run_id, rv.attempt DESC
		)
		SELECT
			tp.pr_ref,
			pc.commits_json::text,
			pr.run_id,
			r.status,
			r.commit_sha,
			r.created_at,
			rc.commit_ref,
			lv.attempt,
			lv.outcome,
			lv.ticket_completion_met,
			lv.ticket_completion_score,
			lv.ticket_completion_threshold,
			lv.code_correctness_met,
			lv.code_correctness_score,
			lv.code_correctness_threshold,
			lv.recorded_at
		FROM ticket_prs tp
		INNER JOIN pr_commits pc ON pc.pr_ref = tp.pr_ref
		LEFT JOIN pr_runs pr ON pr.pr_ref = tp.pr_ref
		LEFT JOIN runs r ON r.id = pr.run_id AND r.tenant_id = $1
		LEFT JOIN run_commits rc ON rc.run_id = pr.run_id
		LEFT JOIN latest_verdicts lv ON lv.run_id = r.id
		ORDER BY tp.linked_at ASC, tp.pr_ref ASC, pr.run_linked_at ASC NULLS LAST, pr.run_id ASC NULLS LAST
	`, tenantID, ticketID)
	if err != nil {
		return TicketLineage{}, fmt.Errorf("store: get ticket lineage: %w", err)
	}
	defer rows.Close()

	lineage := TicketLineage{
		TenantID: tenantID,
		TicketID: ticketID,
		PRs:      []TicketLineagePR{},
	}
	prIndex := make(map[string]int)

	for rows.Next() {
		var (
			prRef       string
			commitsJSON string
			runID       sql.NullString
			runStatus   sql.NullString
			commitSHA   sql.NullString
			runCreated  sql.NullTime
			commitRef   sql.NullString
			attempt     sql.NullInt64
			outcome     sql.NullString
			tcMet       sql.NullBool
			tcScore     sql.NullFloat64
			tcThreshold sql.NullFloat64
			ccMet       sql.NullBool
			ccScore     sql.NullFloat64
			ccThreshold sql.NullFloat64
			recordedAt  sql.NullTime
		)
		if err := rows.Scan(
			&prRef,
			&commitsJSON,
			&runID,
			&runStatus,
			&commitSHA,
			&runCreated,
			&commitRef,
			&attempt,
			&outcome,
			&tcMet,
			&tcScore,
			&tcThreshold,
			&ccMet,
			&ccScore,
			&ccThreshold,
			&recordedAt,
		); err != nil {
			return TicketLineage{}, fmt.Errorf("store: scan ticket lineage: %w", err)
		}

		idx, exists := prIndex[prRef]
		if !exists {
			var commits []string
			if err := json.Unmarshal([]byte(commitsJSON), &commits); err != nil {
				return TicketLineage{}, fmt.Errorf("store: unmarshal lineage commits: %w", err)
			}
			if commits == nil {
				commits = []string{}
			}
			lineage.PRs = append(lineage.PRs, TicketLineagePR{
				PRRef:   prRef,
				Commits: commits,
				Runs:    []TicketLineageRun{},
			})
			idx = len(lineage.PRs) - 1
			prIndex[prRef] = idx
		}

		if !runID.Valid {
			continue
		}

		entry := TicketLineageRun{
			RunID:     runID.String,
			Status:    RunStatus(runStatus.String),
			CommitRef: commitRef.String,
			CommitSHA: commitSHA.String,
		}
		if runCreated.Valid {
			t := runCreated.Time.UTC()
			entry.CreatedAt = &t
		}
		if attempt.Valid {
			v := &TicketLineageVerdict{
				Attempt:                   int(attempt.Int64),
				Outcome:                   outcome.String,
				Passed:                    outcome.String == VerdictOutcomeMet,
				TicketCompletionMet:       tcMet.Bool,
				TicketCompletionScore:     tcScore.Float64,
				TicketCompletionThreshold: tcThreshold.Float64,
				CodeCorrectnessMet:        ccMet.Bool,
				CodeCorrectnessScore:      ccScore.Float64,
				CodeCorrectnessThreshold:  ccThreshold.Float64,
			}
			if recordedAt.Valid {
				v.RecordedAt = recordedAt.Time.UTC()
			}
			entry.Verdict = v
		}
		lineage.PRs[idx].Runs = append(lineage.PRs[idx].Runs, entry)
	}
	if err := rows.Err(); err != nil {
		return TicketLineage{}, fmt.Errorf("store: iterate ticket lineage: %w", err)
	}
	return lineage, nil
}
