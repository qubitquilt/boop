package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5/pgconn"
	"strconv"
	"strings"
	"time"
)

// RunStatus is the lifecycle state of a single review. The terminal
// values mirror the K8s Job's humanStatus; "pending" is the moment
// between webhook accept and Job start, "queued" waits for a free
// slot, and "parked" waits for a Job, a human, or a child workflow.
// Neither queued nor parked is running or terminal. The strings are
// stable: the dashboards read them directly.
type RunStatus string

const (
	StatusPending   RunStatus = "pending"
	StatusQueued    RunStatus = "queued"
	StatusRunning   RunStatus = "running"
	StatusParked    RunStatus = "parked"
	StatusSucceeded RunStatus = "succeeded"
	StatusFailed    RunStatus = "failed"
	// BOOP-143 (maintainer decision: new status, cap-exempt):
	// a deliberately canceled run. The reconciler owns the
	// transition (the cancel handler only records the request);
	// a canceled run does not count against the tenant's daily
	// cap and is excluded from success-rate denominators — a
	// cancel must not read as a failure in every metric
	// forever.
	StatusCanceled RunStatus = "canceled"
)

// Run is one review. The id is the K8s Job name (e.g.
// "boop-qubitquilt-boop-42-a1b2c3d") so the dashboard can join the
// run row to the live Job for the duration the Job is in the
// namespace. After the Job is GC'd, the id is still meaningful —
// it carries the owner, repo, PR number, and short SHA.
//
// FailureClass and LastHeartbeatAt are QUB-108/QUB-109
// additions: FailureClass is set by the receiver at
// UpsertRun time from the K8s container exit reason (or by
// the runner at end-of-run for non-pod failures like
// json_parse_fail); LastHeartbeatAt is updated by the
// receiver on every runner heartbeat POST and powers the
// stuck-runs panel.
//
// ParentRunID and SupersededByID are QUB-110 additions:
// ParentRunID points to the run this one was re-run from;
// SupersededByID points to the run that re-ran this one.
// The two columns are not symmetric — a re-run never
// branches, so SupersededByID is at most one row. The
// dashboard's "vertical timeline" view walks the chain
// via ParentRunID.
// JSON tags are added so the /api/runs response has stable snake_case
// keys (the CLI and any future API consumer depends on this). Without
// tags Go would emit PascalCase field names, which is not a stable
// wire format. The HTML dashboard is unaffected — it renders via Go
// templates that access struct fields directly, not JSON keys.
type Run struct {
	ID             string `json:"id"`
	Owner          string `json:"owner"`
	Repo           string `json:"repo"`
	PRNumber       int    `json:"pr_number"`
	CommitSHA      string `json:"commit_sha"`
	BaseRef        string `json:"base_ref"`
	ReviewNumber   int    `json:"review_number"`
	Reason         string `json:"reason,omitempty"`
	InstallationID int64  `json:"installation_id"`
	// BOOP-21: tenant-scoped run identity. Set at
	// UpsertRun time from the resolved tenant slug;
	// nullable for legacy pre-BOOP-10 installs whose
	// installation_id does not resolve to a tenant.
	// The daily-cap counter joins on this column (the
	// `idx_runs_tenant_created` index), not
	// installation_id, because a tenant can own multiple
	// installs (homelab + production under one slug)
	// and the cap should be tenant-scoped.
	TenantID  string    `json:"tenant_id,omitempty"`
	Status    RunStatus `json:"status"`
	StartedAt time.Time `json:"started_at"`
	// BOOP-547: when the workflow was enqueued. Set once on insert and
	// never overwritten, so a queued run has a feed position before its
	// Job exists and before started_at is stamped.
	EnqueuedAt      *time.Time `json:"enqueued_at,omitempty"`
	EndedAt         *time.Time `json:"ended_at,omitempty"`
	DurationMS      *int64     `json:"duration_ms,omitempty"`
	Error           string     `json:"error,omitempty"`
	FailureClass    string     `json:"failure_class,omitempty"`
	LastHeartbeatAt *time.Time `json:"last_heartbeat_at,omitempty"`
	ParentRunID     string     `json:"parent_run_id,omitempty"`
	SupersededByID  string     `json:"superseded_by_id,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`

	// BOOP-143: the cancel request. Deliberately json:"-" —
	// the cancel state is visible through status + error; the
	// who/when ride the run.cancel audit row. The columns
	// exist so the reconciler can honor the request without a
	// direct status write from the handler.
	CancelRequestedAt *time.Time `json:"-"`
	CancelRequestedBy string     `json:"-"`

	// BOOP-522: the identity's three columns.
	//
	// They are the database's, not the API's: the fields are
	// deliberately json:"-" because the API shape changes with
	// the console tickets that show them (BOOP-539's status
	// pairs, BOOP-548's profile name), and a response that grows
	// a field before the console can render it is a field nobody
	// reads.
	//
	// WorkflowID is the durable orchestrator's workflow that owns
	// the run (BOOP-523). It is empty for every run that was not
	// started through the orchestrator, which is every run today:
	// the orchestrator's wiring landed, but no path enqueues yet
	// (BOOP-526).
	WorkflowID string `json:"-"`
	// Facet is the runner profile's name (BOOP-522). It is the
	// facet the run identity hashes, so a Job's name and its run's
	// profile agree by construction.
	Facet string `json:"-"`
	// Attempt is the run's attempt number: 0 for the first run of
	// a head SHA, and the next number for a re-run. It is what
	// keeps two runs of the same head SHA apart.
	Attempt int `json:"-"`

	// BOOP-559: the anchor is the subject the run is about. The PR
	// becomes one possible anchor rather than the only one. Both
	// columns are API fields: the console needs to know what a run
	// is about, and the identity hashes both of them.
	AnchorType string `json:"anchor_type"`
	AnchorRef  string `json:"anchor_ref"`

	// #1367: the deterministic stack vector (ordered ancestor head SHAs
	// + root base SHA) the review was computed against, plus staleness
	// tracking when an ancestor moves. Empty/false for non-stacked PRs.
	StackVector  string     `json:"stack_vector,omitempty"`
	StackRootKey string     `json:"-"`
	Stale        bool       `json:"stale,omitempty"`
	StaleAt      *time.Time `json:"stale_at,omitempty"`
	StaleReason  string     `json:"stale_reason,omitempty"`
}

// FacetOrDefault returns a run's facet, defaulting to the review
// profile's name.
//
// The column's default is the same value, so a row written by this
// build and a row written by an older one agree, and the count query
// (which filters on the facet) finds both.
func FacetOrDefault(facet string) string {
	if facet == "" {
		return ProfileReview
	}
	return facet
}

// AnchorType is the kind of subject a run is about (BOOP-559). The
// list is closed: a value outside it is a bug in the caller, not a
// subject the store should guess at.
type AnchorType string

const (
	AnchorTypePR     AnchorType = "pr"
	AnchorTypeTicket AnchorType = "ticket"
	AnchorTypeBranch AnchorType = "branch"
	AnchorTypeRepo   AnchorType = "repo"
)

// AnchorTypes is the closed list the store accepts. It is the same
// order the migration's default and the API enum use.
var AnchorTypes = []AnchorType{
	AnchorTypePR,
	AnchorTypeTicket,
	AnchorTypeBranch,
	AnchorTypeRepo,
}

// ValidAnchorType reports whether v is one of the closed list.
func ValidAnchorType(v string) bool {
	for _, t := range AnchorTypes {
		if string(t) == v {
			return true
		}
	}
	return false
}

// AnchorTypeOrDefault returns v, or "pr" for an unset anchor — the
// same default the migration stamps on every existing row.
func AnchorTypeOrDefault(v string) string {
	if v == "" {
		return string(AnchorTypePR)
	}
	return v
}

// NormalizeAnchor applies the column defaults to an anchor: an unset
// type is "pr", and an unset reference on a PR is its number. Both
// the identity code and the store call this, so the hash input and
// the persisted columns cannot drift when one path changes.
func NormalizeAnchor(anchorType, anchorRef string, prNumber int) (string, string) {
	anchorType = AnchorTypeOrDefault(anchorType)
	if anchorRef == "" && prNumber > 0 {
		anchorRef = strconv.Itoa(prNumber)
	}
	return anchorType, anchorRef
}

// normalizeAnchor applies the defaults and rejects values outside the
// closed list. Every run write calls it before ensurePR, so the
// rejection is the store's, never the caller's.
func normalizeAnchor(r *Run) error {
	r.AnchorType, r.AnchorRef = NormalizeAnchor(r.AnchorType, r.AnchorRef, r.PRNumber)
	if !ValidAnchorType(r.AnchorType) {
		return fmt.Errorf("store: invalid anchor_type %q (want pr, ticket, branch, repo)", r.AnchorType)
	}
	return nil
}

// Anchor returns the run's anchor, defaulting the PR shape for rows
// written before BOOP-559. Every path that rebuilds a run's identity
// uses this, so the anchor in the name and the anchor in the columns
// are one value.
func (r Run) Anchor() (string, string) {
	return NormalizeAnchor(r.AnchorType, r.AnchorRef, r.PRNumber)
}

// UpsertRun inserts the run if it does not exist, or updates the
// mutable fields if it does. The PRIMARY KEY is the Job name; a
// re-delivery for the same head SHA hits the same row.
//
// Mutable fields (status, ended_at, duration_ms, error, updated_at)
// are overwritten unless the existing row is already terminal: a
// terminal row (succeeded, failed, canceled) is never regressed back to
// a non-terminal state (queued, pending, running, parked), and a
// canceled row is never overwritten with another status — in both cases
// the preserved row is returned idempotently. Immutable fields (owner,
// repo, pr_number, commit_sha, base_ref, review_number, reason,
// installation_id, enqueued_at) are left alone on UPDATE — they were
// captured when the run was created and should not drift if a
// re-delivery races the runner's first status update. started_at is
// immutable once set, but a queued run has no start yet: the first
// upsert that arrives with a start stamps it, and later ones leave it
// alone.
//
// Every row must have at least one feed timestamp. A caller that
// supplies neither gets enqueued_at = created_at, so the SQL feed
// key COALESCE(started_at, enqueued_at) and the cursor agree.
//
// BOOP-121: the write runs in one transaction with ensurePR, so
// the run row and the prs row the runs_pr_fkey demands commit or
// fail together — no caller can insert a run whose PR row is
// missing, and a failed run insert cannot leave a stray PR row
// behind. Runs without a tenant (the legacy single-tenant shape)
// skip the ensure: the composite FK is MATCH SIMPLE, so a NULL
// tenant_id satisfies it without checking, which is exactly the
// grandfathering the NOT VALID constraint intends. Returns the
// final row (post-merge) so callers can echo it back without a
// second SELECT.
func (s *Store) UpsertRun(ctx context.Context, r Run) (Run, error) {
	if r.ID == "" {
		return Run{}, errors.New("store: UpsertRun: empty id")
	}
	now := time.Now().UTC()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	if r.StartedAt.IsZero() && r.EnqueuedAt == nil {
		createdAt := r.CreatedAt
		r.EnqueuedAt = &createdAt
	}
	r.UpdatedAt = now
	if err := normalizeAnchor(&r); err != nil {
		return Run{}, err
	}
	normalizeStackRootKey(&r)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Run{}, fmt.Errorf("store: begin run tx: %w", err)
	}
	defer tx.Rollback()

	if r.TenantID != "" {
		if err := ensurePR(ctx, tx, r.TenantID, r.Owner, r.Repo, r.PRNumber); err != nil {
			return Run{}, err
		}
	}

	if err := upsertRunTx(ctx, tx, r); err != nil {
		return Run{}, err
	}
	if err := tx.Commit(); err != nil {
		return Run{}, fmt.Errorf("store: commit run tx: %w", err)
	}
	return s.GetRun(ctx, r.ID)
}

// InsertQueuedRun atomically ensures the PR row and inserts an initial
// queued run row if no row for r.ID exists yet (BOOP-526).
//
// Unlike UpsertRun, it never overwrites an existing row's status (so a
// redelivery cannot regress a running or terminal run back to queued).
// It reuses ensurePR and upsertRunTx verbatim so every runs column —
// including workflow_id, enqueued_at, anchor, and stack-vector fields —
// stays on one single INSERT definition.
//
// Returns (r, true, nil) when a new queued row was inserted, or
// (existing, false, nil) with the existing row's status and workflow_id
// when a row already existed.
func (s *Store) InsertQueuedRun(ctx context.Context, r Run) (Run, bool, error) {
	if r.ID == "" {
		return Run{}, false, errors.New("store: InsertQueuedRun: empty id")
	}
	now := time.Now().UTC()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	if r.StartedAt.IsZero() && r.EnqueuedAt == nil {
		createdAt := r.CreatedAt
		r.EnqueuedAt = &createdAt
	}
	r.UpdatedAt = now
	if err := normalizeAnchor(&r); err != nil {
		return Run{}, false, err
	}
	normalizeStackRootKey(&r)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Run{}, false, fmt.Errorf("store: begin queued run tx: %w", err)
	}
	defer tx.Rollback()

	if r.TenantID != "" {
		if err := ensurePR(ctx, tx, r.TenantID, r.Owner, r.Repo, r.PRNumber); err != nil {
			return Run{}, false, err
		}
	}

	var existingStatus, existingWorkflowID string
	err = tx.QueryRowContext(ctx, `
		SELECT status, COALESCE(workflow_id, '')
		FROM runs
		WHERE id = $1
		FOR UPDATE
	`, r.ID).Scan(&existingStatus, &existingWorkflowID)
	if err == nil {
		if err := tx.Commit(); err != nil {
			return Run{}, false, fmt.Errorf("store: commit existing queued run tx: %w", err)
		}
		return Run{
			ID:         r.ID,
			Status:     RunStatus(existingStatus),
			WorkflowID: existingWorkflowID,
		}, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Run{}, false, fmt.Errorf("store: lookup queued run: %w", err)
	}

	if err := upsertRunTx(ctx, tx, r); err != nil {
		return Run{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return Run{}, false, fmt.Errorf("store: commit queued run tx: %w", err)
	}
	return r, true, nil
}

// RollbackQueuedRun removes a freshly inserted queued run row when
// workflow enqueue fails, so a delivery is never half-accepted
// (BOOP-526).
//
// The delete is guarded by status='queued' AND workflow_id=$2 so it can
// never delete a row that has already progressed or belongs to another
// workflow. When priorID is non-empty (a lineage rerun), the prior row's
// superseded_by_id pointer is cleared in the same transaction if it
// points to this rolled-back run.
func (s *Store) RollbackQueuedRun(ctx context.Context, id, workflowID, priorID string) error {
	if id == "" {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin rollback queued run tx: %w", err)
	}
	defer tx.Rollback()

	res, err := tx.ExecContext(ctx, `
		DELETE FROM runs
		WHERE id = $1 AND status = $2 AND workflow_id = $3
	`, id, string(StatusQueued), workflowID)
	if err != nil {
		return fmt.Errorf("store: delete queued run: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: delete queued run rows: %w", err)
	}
	if n > 0 {
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM edges
			WHERE (from_type = 'run' AND from_ref = $1)
			   OR (to_type = 'run' AND to_ref = $1)
		`, id); err != nil {
			return fmt.Errorf("store: delete edges for rolled-back run: %w", err)
		}
	}
	if n > 0 && priorID != "" {
		now := time.Now().UTC().Format(time.RFC3339Nano)
		if _, err := tx.ExecContext(ctx, `
			UPDATE runs
			SET superseded_by_id = NULL, updated_at = $1
			WHERE id = $2 AND superseded_by_id = $3
		`, now, priorID, id); err != nil {
			return fmt.Errorf("store: clear superseded_by_id on rollback: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit rollback queued run tx: %w", err)
	}
	return nil
}

// HasActiveReviewRunForPR reports whether any non-terminal review run
// (queued, pending, running, or parked) exists in the runs table for
// the given pull request and facet (BOOP-526).
func (s *Store) HasActiveReviewRunForPR(ctx context.Context, owner, repo string, prNumber int, facet string) (bool, error) {
	var exists bool
	if err := s.db.QueryRowContext(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM runs
			WHERE owner = $1 AND repo = $2 AND pr_number = $3
			  AND facet = $4
			  AND status IN ('queued', 'pending', 'running', 'parked')
		)
	`, owner, repo, prNumber, FacetOrDefault(facet)).Scan(&exists); err != nil {
		return false, fmt.Errorf("store: check active run for pr: %w", err)
	}
	return exists, nil
}

// upsertRunTx writes the run row inside the caller's transaction.
//
// It is the one place the row's shape is written down, because two
// paths write it: UpsertRun (every review) and ReserveRunWithinBudget
// (a review admitted under the tenant's concurrency budget). A copy
// of the INSERT in the second path would silently under-write the
// row the next time a migration adds a runs column, and the two
// paths would drift apart in exactly the way that is hardest to
// notice.
//
// The caller owns the transaction, so the PR row's ensure and the run
// row's write still commit or fail together.
func upsertRunTx(ctx context.Context, tx *sql.Tx, r Run) error {
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO runs (
			id, owner, repo, pr_number, commit_sha, base_ref,
			review_number, reason, installation_id, status,
			started_at, enqueued_at, ended_at, duration_ms, error,
			failure_class,
			parent_run_id, superseded_by_id,
			tenant_id,
			workflow_id, facet, attempt,
			anchor_type, anchor_ref,
			stack_vector, stack_root_key, stale, stale_at, stale_reason,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)
		ON CONFLICT(id) DO UPDATE SET
			status           = excluded.status,
			started_at       = COALESCE(runs.started_at, excluded.started_at),
			ended_at         = excluded.ended_at,
			duration_ms      = excluded.duration_ms,
			error            = excluded.error,
			failure_class    = excluded.failure_class,
			parent_run_id    = excluded.parent_run_id,
			superseded_by_id = excluded.superseded_by_id,
			updated_at       = excluded.updated_at
		WHERE NOT (
			excluded.status IN ('queued', 'pending', 'running', 'parked')
			AND runs.status IN ('succeeded', 'failed', 'canceled')
		)
		AND NOT (
			runs.status = 'canceled'
			AND excluded.status <> 'canceled'
		)
	`,
		r.ID, r.Owner, r.Repo, nullInt64(int64(r.PRNumber)), r.CommitSHA, r.BaseRef,
		r.ReviewNumber, nullString(r.Reason), nullInt64(r.InstallationID), string(r.Status),
		nullTimeValue(r.StartedAt), nullTimePtr(r.EnqueuedAt), nullTimePtr(r.EndedAt), nullInt64Ptr(r.DurationMS), nullString(r.Error),
		nullString(r.FailureClass),
		nullString(r.ParentRunID), nullString(r.SupersededByID),
		nullString(r.TenantID),
		r.WorkflowID, FacetOrDefault(r.Facet), r.Attempt,
		r.AnchorType, r.AnchorRef,
		r.StackVector, r.StackRootKey, r.Stale, nullTimePtr(r.StaleAt), r.StaleReason,
		r.CreatedAt.UTC().Format(time.RFC3339Nano), r.UpdatedAt.UTC().Format(time.RFC3339Nano),
	); err != nil {
		return fmt.Errorf("store: upsert run: %w", err)
	}
	if err := recordPRRunEdgesTx(ctx, tx, r); err != nil {
		return err
	}
	return nil
}

// EnsurePR creates the PR's minimal prs row (state 'open', no
// GitHub facts) when absent, in its own transaction. The
// transactional paths (UpsertRun, CreateRerun) use the
// execer-taking ensurePR instead so the PR row and the run row
// share one commit; this exported shape exists for standalone
// callers — the smoke command, tools, tests — that have no run
// write to pair it with.
func (s *Store) EnsurePR(ctx context.Context, tenantID, owner, repo string, prNumber int) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin ensure-pr tx: %w", err)
	}
	defer tx.Rollback()
	if err := ensurePR(ctx, tx, tenantID, owner, repo, prNumber); err != nil {
		return err
	}
	return tx.Commit()
}

// ensurePR inserts the minimal prs row when absent and is a
// no-op when present (ON CONFLICT DO NOTHING — the webhook's
// UpsertPR owns the descriptive columns, and an ensure must
// never touch last_seen_at or state). No-op when the tenant is
// empty: a prs row cannot exist without its tenant, and a run
// with no tenant is FK-exempt by MATCH SIMPLE. A run with no
// pull request skips the ensure entirely (BOOP-559): a NULL
// pr_number stops the composite FK from checking, so there is
// no prs row to create.
//
// q is the transaction the caller's run insert will use — the
// pair commits or fails together, which is the whole point of
// routing this through the caller's transaction rather than
// the pool.
func ensurePR(ctx context.Context, q execer, tenantID, owner, repo string, prNumber int) error {
	if prNumber <= 0 {
		return nil
	}
	if tenantID == "" || owner == "" || repo == "" {
		return fmt.Errorf("store: ensurePR: empty key (tenant=%q owner=%q repo=%q pr=%d)", tenantID, owner, repo, prNumber)
	}
	if _, err := q.ExecContext(ctx, `
		INSERT INTO prs (tenant_id, owner, repo, pr_number, state, last_seen_at)
		VALUES ($1, $2, $3, $4, $5, now())
		ON CONFLICT (tenant_id, owner, repo, pr_number) DO NOTHING
	`, tenantID, owner, repo, prNumber, string(PRStateOpen)); err != nil {
		return fmt.Errorf("store: ensure pr: %w", err)
	}
	return nil
}

// UpdateRunStatus is the narrow entry point the runner uses to
// advance a run's status as it works through its stages. It writes
// status + (optionally) ended_at/duration_ms/error in one shot so
// the dashboard sees a single coherent transition, not two writes
// with an observable intermediate state.
//
// The status is the only required field; ended/duration/error are
// only updated when the caller supplies them. Terminal rows
// (succeeded, failed, canceled) are never regressed back to
// non-terminal states (queued, pending, running, parked), and a
// canceled row is never overwritten with another status; when the
// guard refuses such a write, the preserved row is returned
// idempotently with nil error. Returns ErrUnknownRun if the run does
// not exist (the runner started before the receiver committed the row,
// which is fine — the runner will retry on the next stage).
//
// RD-003: this method (and TouchRunHeartbeat) used to return the
// raw sql.ErrNoRows for the missing-row case. The HTTP boundary
// then had three different shapes for "unknown run" — ErrUnknownRun
// for some reads, sql.ErrNoRows for the status/heartbeat
// writes, and the FK-violation detection on the POSTs. Every
// store method that signals "the run does not exist" now
// returns ErrUnknownRun; HTTP handlers match on that single
// shape.
func (s *Store) UpdateRunStatus(ctx context.Context, id string, status RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (Run, error) {
	now := time.Now().UTC()
	// A queued row has no start, and a pending/parked row resumed after
	// waiting on a Lease or budget slot carries an old started_at from
	// when it was first parked (#1449). Refresh started_at when
	// transitioning into "running" from a non-running state (or when
	// unset) so the newly started Job gets a full orphan-grace window,
	// while leaving an already-running row's started_at untouched.
	var startedAt any
	if status == StatusRunning {
		startedAt = now.UTC().Format(time.RFC3339Nano)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET
			status        = $1,
			started_at    = CASE
				WHEN $1 = 'running' AND (started_at IS NULL OR status <> 'running') THEN $6
				ELSE started_at
			END,
			ended_at      = CASE
				WHEN $1 = 'running' THEN $2
				WHEN status = $1 AND ended_at IS NOT NULL THEN ended_at
				ELSE COALESCE($2, ended_at)
			END,
			duration_ms   = COALESCE($3, duration_ms),
			error         = CASE
				WHEN $1 IN ('succeeded', 'running') THEN NULLIF($4, '')
				ELSE COALESCE(NULLIF($4, ''), error)
			END,
			failure_class = CASE
				WHEN $1 IN ('succeeded', 'running') THEN NULL
				ELSE failure_class
			END,
			updated_at    = $5
		WHERE id = $7
		  AND NOT (
			$1 IN ('queued', 'pending', 'running', 'parked')
			AND status IN ('succeeded', 'failed', 'canceled')
		  )
		  AND NOT (
			status = 'canceled'
			AND $1 <> 'canceled'
		  )
	`,
		string(status),
		nullTimePtr(endedAt),
		nullInt64Ptr(durationMS),
		errMsg,
		now.UTC().Format(time.RFC3339Nano),
		startedAt,
		id,
	)
	if err != nil {
		return Run{}, fmt.Errorf("store: update run status: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return Run{}, fmt.Errorf("store: update run status rows: %w", err)
	}
	if n == 0 {
		// Distinguish a missing row (ErrUnknownRun) from a row whose
		// terminal status was preserved by the regression guard above.
		existing, gerr := s.GetRun(ctx, id)
		if gerr == nil {
			return existing, nil
		}
		if errors.Is(gerr, ErrUnknownRun) {
			return Run{}, ErrUnknownRun
		}
		return Run{}, gerr
	}
	return s.GetRun(ctx, id)
}

// UpdateRunStatusIfRunning is the reconciler's variant of
// UpdateRunStatus: it only writes the terminal fields when the
// current row is still "running". Used by the K8s Job
// reconciler so a late reconciler tick cannot overwrite a
// status the runner already finalised via UpdateRunStatus
// (e.g. "succeeded" with a posted summary comment).
//
// Returns (true, nil) when the row was updated, (false, nil)
// when the row was already terminal, (Run{}, sql.ErrNoRows)
// when no such row exists. The bool lets the reconciler
// log "we reconciled N runs" without a follow-up SELECT.
func (s *Store) UpdateRunStatusIfRunning(ctx context.Context, id string, status RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (bool, error) {
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET
			status      = $1,
			ended_at    = COALESCE($2, ended_at),
			duration_ms = COALESCE($3, duration_ms),
			error       = COALESCE(NULLIF($4, ''), error),
			updated_at  = $5
		WHERE id = $6 AND status = $7
	`,
		string(status),
		nullTimePtr(endedAt),
		nullInt64Ptr(durationMS),
		errMsg,
		now.UTC().Format(time.RFC3339Nano),
		id,
		string(StatusRunning),
	)
	if err != nil {
		return false, fmt.Errorf("store: update run status if running: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: update run status if running rows: %w", err)
	}
	return n > 0, nil
}

// SetRunFailureClass writes just the failure_class column on a
// run row. Used by the K8s reconciler (Phase 1's post-createJob
// path) to backfill the exit reason once the Job terminates.
// Splitting this from UpdateRunStatus keeps the
// already-witnessed status/ended_at fields from being
// overwritten by a later reconciler tick, and it lets the
// reconciler do an empty-string clear ("no failure class
// known") without coupling that to a status update.
//
// Returns ErrUnknownRun if the run has been pruned between
// the reconciler's read of the Job and the write here — the
// reconciler treats that as a no-op so it doesn't have to
// retry on a retention race. RD-003: returns ErrUnknownRun
// (not sql.ErrNoRows) so the HTTP boundary has a single
// shape for "unknown run".
func (s *Store) SetRunFailureClass(ctx context.Context, id, failureClass string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET failure_class = $1, updated_at = $2 WHERE id = $3
	`, nullString(failureClass), now, id)
	if err != nil {
		return fmt.Errorf("store: set run failure class: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: set run failure class rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownRun
	}
	return nil
}

// CreateRerun persists a new re-run row and backfills
// the prior's superseded_by_id pointer in a single
// transaction. The re-run flow (webhook/rerun.go:
// CreateRerunJob) used to do the two writes as separate
// statements; a crash between them would leave a new
// pending row with no lineage pointer or, worse, a prior
// row that already points at a non-existent new id. The
// dashboard's "Lineage" view (run_detail.html) reads
// both, so a partial state is a silent corruption: the
// "WalkDown" pill on the prior row would 404.
//
// The next.ID is expected to be the candidate name; the
// caller computes it from the coordinate's run count
// (BOOP-522).
// The INSERT runs first; if it lands, the UPDATE
// supersedes the prior. The single-transaction shape
// guarantees both writes land together or neither does.
//
// EH-008: the prior shape had a TOCTOU race between
// the coordinate count (read) and the INSERT — two
// concurrent re-runs of the same prior would both read
// count=0, both try to insert "X-r1", and the second
// would either silently overwrite (ON CONFLICT) or fail.
// We close the race by removing the ON CONFLICT from
// the INSERT and returning ErrDuplicateRerunName when
// SQLite's UNIQUE constraint fires. The caller
// (CreateRerunJob) retries with count+1; after a
// bounded number of attempts the race is so unlikely
// that an error is the right answer.
//
// Returns the persisted new row (post-merge, same shape
// UpsertRun returns). Returns sql.ErrNoRows if the prior
// row does not exist — the caller can treat that as
// "retention pruned the prior between the operator's
// click and the write", log it, and proceed without
// lineage (the new row's parent_run_id is still set so
// the up-chain view works). Returns the prior's id
// unchanged when the prior was already superseded
// (UPDATE rows=0 from the second write), so a double-
// click on the operator's "Requeue" button is a no-op
// rather than a clobber.
func (s *Store) CreateRerun(ctx context.Context, next Run, priorID string) (Run, error) {
	if next.ID == "" {
		return Run{}, errors.New("store: CreateRerun: empty id")
	}
	if priorID == "" {
		return Run{}, errors.New("store: CreateRerun: empty prior id")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Run{}, fmt.Errorf("store: begin rerun tx: %w", err)
	}
	defer tx.Rollback()

	now := time.Now().UTC()
	if next.CreatedAt.IsZero() {
		next.CreatedAt = now
	}
	if next.StartedAt.IsZero() && next.EnqueuedAt == nil {
		createdAt := next.CreatedAt
		next.EnqueuedAt = &createdAt
	}
	next.UpdatedAt = now
	if err := normalizeAnchor(&next); err != nil {
		return Run{}, err
	}
	normalizeStackRootKey(&next)

	// BOOP-121: the rerun and its PR row commit together, same
	// as UpsertRun. Legacy runs with no tenant remain FK-exempt.
	if next.TenantID != "" {
		if err := ensurePR(ctx, tx, next.TenantID, next.Owner, next.Repo, next.PRNumber); err != nil {
			return Run{}, err
		}
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO runs (
			id, owner, repo, pr_number, commit_sha, base_ref,
			review_number, reason, installation_id, status,
			started_at, enqueued_at, ended_at, duration_ms, error,
			failure_class,
			parent_run_id, superseded_by_id,
			tenant_id,
			workflow_id, facet, attempt,
			anchor_type, anchor_ref,
			stack_vector, stack_root_key, stale, stale_at, stale_reason,
			created_at, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)
	`,
		next.ID, next.Owner, next.Repo, nullInt64(int64(next.PRNumber)), next.CommitSHA, next.BaseRef,
		next.ReviewNumber, nullString(next.Reason), nullInt64(next.InstallationID), string(next.Status),
		nullTimeValue(next.StartedAt), nullTimePtr(next.EnqueuedAt), nullTimePtr(next.EndedAt), nullInt64Ptr(next.DurationMS), nullString(next.Error),
		nullString(next.FailureClass),
		nullString(next.ParentRunID), nullString(next.SupersededByID),
		nullString(next.TenantID),
		next.WorkflowID, FacetOrDefault(next.Facet), next.Attempt,
		next.AnchorType, next.AnchorRef,
		next.StackVector, next.StackRootKey, next.Stale, nullTimePtr(next.StaleAt), next.StaleReason,
		next.CreatedAt.UTC().Format(time.RFC3339Nano), next.UpdatedAt.UTC().Format(time.RFC3339Nano),
	); err != nil {
		if isUniqueConstraintError(err) {
			// EH-008: a concurrent re-run got the
			// same candidate name. The caller
			// retries with count+1.
			return Run{}, ErrDuplicateRerunName
		}
		return Run{}, fmt.Errorf("store: insert rerun: %w", err)
	}

	if err := recordPRRunEdgesTx(ctx, tx, next); err != nil {
		return Run{}, err
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE runs SET superseded_by_id = $1, updated_at = $2
		WHERE id = $3 AND (superseded_by_id IS NULL OR superseded_by_id = '' OR superseded_by_id = $4)
	`, nullString(next.ID), now.UTC().Format(time.RFC3339Nano), priorID, next.ID)
	if err != nil {
		return Run{}, fmt.Errorf("store: supersede prior: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return Run{}, fmt.Errorf("store: supersede prior rows: %w", err)
	} else if n == 0 {
		// Prior was either pruned or already pointed
		// at this re-run. Read it inside the same tx
		// so we can distinguish the two cases for the
		// caller.
		var id string
		err := tx.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1`, priorID).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return Run{}, sql.ErrNoRows
		}
		if err != nil {
			return Run{}, fmt.Errorf("store: prior probe: %w", err)
		}
		// Prior exists with a different superseded_by_id.
		// Idempotent no-op: the second call sees the
		// already-set pointer and skips the write.
	}

	if err := tx.Commit(); err != nil {
		return Run{}, fmt.Errorf("store: commit rerun: %w", err)
	}
	return s.GetRun(ctx, next.ID)
}

// ErrDuplicateRerunName is returned by CreateRerun when
// the candidate name (computed from a stale coordinate
// count) collides with a row that landed
// in the gap between the count and the INSERT. The
// caller (webhook.CreateRerunJob) is expected to retry
// with a count+1 candidate. EH-008 closes the
// count-then-insert race that the previous shape
// silently lost to.
var ErrDuplicateRerunName = errors.New("store: duplicate rerun name (concurrent re-run)")

// isUniqueConstraintError reports whether err is a
// unique-constraint violation. Postgres reports SQLSTATE
// 23505 (unique_violation); the pgx error carries
// pgconn.PgError with that code. The SQLite-era
// "UNIQUE constraint failed" substring stays as a
// defensive fallback for driver-wrapped messages
// (BOOP-47).
func isUniqueConstraintError(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code == "23505"
	}
	return strings.Contains(err.Error(), "UNIQUE constraint failed")
}

// SetSupersededBy writes just the superseded_by_id column
// on a run row. Used by the re-run flow (Phase 3) to
// backfill the lineage pointer without re-touching any
// other field. The prior run's status, ended_at, error,
// failure_class, etc. stay exactly as the runner left
// them; only the new lineage pointer lands.
//
// Returns ErrUnknownRun if the prior has been pruned —
// the re-run flow treats that as a non-fatal no-op so
// the new run row still lands and the operator's
// "show me the lineage" view is consistent (the prior
// just renders as "(pruned)" on the dashboard side).
//
// CreateRerun is the preferred entry point for the
// re-run flow; SetSupersededBy is left for tests and
// future narrow callers (e.g. a "link this prior to
// that new id" admin action that does not also insert
// a new row).
func (s *Store) SetSupersededBy(ctx context.Context, priorID, newID string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET superseded_by_id = $1, updated_at = $2 WHERE id = $3
	`, nullString(newID), now, priorID)
	if err != nil {
		return fmt.Errorf("store: set superseded by: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: set superseded by rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownRun
	}
	return nil
}

const (
	// orphanedRunErrorPrefix identifies synthetic orphan-pass errors
	// written by MarkOrphanedRuns so TouchRunHeartbeat can distinguish
	// a transient orphan marking from a legitimate terminal failure.
	orphanedRunErrorPrefix = "orphaned:"
	orphanedRunError       = orphanedRunErrorPrefix + " K8s Job no longer exists; runner never recorded final status"
)

// MarkOrphanedRuns bulk-marks every "running" row whose
// runner never heartbeated as "failed" with a synthetic
// "orphaned" error. Used by the dashboard's admin endpoint
// to clean up the dashboard after a deployment regression
// where runner telemetry posts never landed (see QUB-114
// for the original incident): every review was created
// with status="running" but the runner never reached the
// heartbeat stage, so the rows are stuck in the live view
// indefinitely until the 365-day retention tick prunes
// them.
//
// The grace argument skips rows younger than now-grace:
// a healthy review typically takes 30-90s to reach its
// first heartbeat, and the admin endpoint should not race
// with the next in-flight review. 5 minutes is the
// documented floor for the dashboard's "stuck" panel and
// doubles as the orphan grace here — anything older than
// 5m and still heartbeating-free is, by definition, an
// orphan.
//
// Returns the number of rows updated.
func (s *Store) MarkOrphanedRuns(ctx context.Context, grace time.Duration) (int64, error) {
	now := time.Now().UTC()
	cutoff := now.Add(-grace).UTC().Format(time.RFC3339Nano)
	endedAt := now.UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET
			status      = $1,
			ended_at    = $2,
			error       = $3,
			updated_at  = $4
		WHERE status = $5
		  AND last_heartbeat_at IS NULL
		  AND started_at < $6
		  -- BOOP-143: a cancel-requested run is the cancel
		  -- transition's row, not an orphan — MarkCanceledRuns
		  -- (which runs first in the same tick) owns it.
		  AND cancel_requested_at IS NULL
	`,
		string(StatusFailed),
		endedAt,
		orphanedRunError,
		endedAt,
		string(StatusRunning),
		cutoff,
	)
	if err != nil {
		return 0, fmt.Errorf("store: mark orphaned runs: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: mark orphaned runs rows: %w", err)
	}
	return n, nil
}

// RequestRunCancel records a platform admin's cancel intent on
// a pending/running run (BOOP-143). It deliberately does NOT
// touch status: the reconciler owns terminal classification,
// and a direct write here would race it. Idempotent — a
// second request on the same run re-stamps the actor and
// moves the timestamp.
//
// Returns ErrUnknownRun when the row is missing and
// ErrNotCancelable when the run is already terminal (the
// caller maps that to 409 with the current status).
func (s *Store) RequestRunCancel(ctx context.Context, runID, actor string) (Run, error) {
	if runID == "" {
		return Run{}, errors.New("store: RequestRunCancel: empty run id")
	}
	if actor == "" {
		return Run{}, errors.New("store: RequestRunCancel: empty actor")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.ExecContext(ctx, `
		UPDATE runs SET
			cancel_requested_at = $1,
			cancel_requested_by = $2,
			updated_at          = $1
		WHERE id = $3 AND status IN ('pending', 'running')
	`, now, actor, runID)
	if err != nil {
		return Run{}, fmt.Errorf("store: request run cancel: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return Run{}, fmt.Errorf("store: request run cancel rows: %w", err)
	}
	if n == 0 {
		// Either the run does not exist or it is already
		// terminal — disambiguate for the caller.
		r, err := s.GetRun(ctx, runID)
		if err != nil {
			return Run{}, ErrUnknownRun
		}
		return r, ErrNotCancelable
	}
	r, err := s.GetRun(ctx, runID)
	if err != nil {
		return Run{}, fmt.Errorf("store: request run cancel re-read: %w", err)
	}
	// GetRun's column list predates the cancel columns; read
	// the request stamp directly.
	var at sql.NullTime
	if err := s.db.QueryRowContext(ctx, `
		SELECT cancel_requested_at, cancel_requested_by FROM runs WHERE id = $1
	`, runID).Scan(&at, &r.CancelRequestedBy); err != nil {
		return Run{}, fmt.Errorf("store: request run cancel stamp: %w", err)
	}
	if at.Valid {
		t := at.Time
		r.CancelRequestedAt = &t
	}
	return r, nil
}

// ErrNotCancelable means the run is already terminal — the
// cancel request lost a race with the run's own completion,
// which is the favorable resolution (the Job finished before
// the delete landed).
var ErrNotCancelable = errors.New("store: run is not cancelable")

// MarkCanceledRuns is the reconciler's cancel transition
// (BOOP-143): every pending/running row with a recorded
// cancel request becomes `canceled` — never `failed`, so the
// failure-class backfill cannot label a deleted Job's run a
// failure. Called by the reconciler's tick BEFORE
// MarkOrphanedRuns, whose guard skips cancel-requested rows.
//
// The tracked-PR anchor is released here too: a canceled
// review did not complete, so a PR still in_flight on this
// run's anchor returns to `none` — a newer review re-points
// the anchor; nothing else clears it.
//
// Returns the number of canceled runs carrying a request
// after the pass (cumulative, not per-tick — the reconciler
// logs it at Debug).
func (s *Store) MarkCanceledRuns(ctx context.Context) (int64, error) {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.db.ExecContext(ctx, `
		WITH canceled AS (
			UPDATE runs SET
				status     = $1,
				ended_at   = $2,
				error      = 'canceled: ' || COALESCE(cancel_requested_by, 'unknown'),
				updated_at = $2
			WHERE status IN ('pending', 'running')
			  AND cancel_requested_at IS NOT NULL
			RETURNING id
		)
		UPDATE prs tp
		SET review_status = 'none'
		FROM canceled c
		WHERE tp.last_review_run_id = c.id
		  AND tp.review_status = 'in_flight'
	`, string(StatusCanceled), now); err != nil {
		return 0, fmt.Errorf("store: mark canceled runs: %w", err)
	}
	var n int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM runs
		WHERE status = $1 AND cancel_requested_at IS NOT NULL
	`, string(StatusCanceled)).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: mark canceled runs count: %w", err)
	}
	return n, nil
}

// runSelectColumns is the positional SELECT column list matching scanRun.
// Keep GetRun, ListRuns, and ListStuckRuns on this constant so adding a
// runs column updates every scanRun caller together.
const runSelectColumns = `id, owner, repo, pr_number,
			COALESCE(anchor_type, 'pr'), COALESCE(anchor_ref, ''), commit_sha, base_ref,
			review_number, reason, installation_id, status,
			started_at, enqueued_at, ended_at, duration_ms, error,
			failure_class, last_heartbeat_at,
			COALESCE(parent_run_id, ''), COALESCE(superseded_by_id, ''),
			COALESCE(tenant_id, ''),
			COALESCE(workflow_id, ''), facet, attempt,
			COALESCE(stack_vector, ''), COALESCE(stack_root_key, ''),
			COALESCE(stale, FALSE), stale_at, COALESCE(stale_reason, ''),
			created_at, updated_at`

// GetRun returns the run with the given id, or ErrUnknownRun
// (wrapping sql.ErrNoRows) if none exists. Used by the
// runner's POST endpoints to look up the row before they
// update it.
func (s *Store) GetRun(ctx context.Context, id string) (Run, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+runSelectColumns+` FROM runs WHERE id = $1`, id)
	r, err := scanRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Run{}, ErrUnknownRun
	}
	return r, err
}

// ListRunsFilter narrows a ListRuns call. Empty fields are ignored
// (no constraint). From/To are inclusive bounds on started_at; if
// From is zero, no lower bound; if To is zero, no upper bound. The
// cursor is the (started_at, id) of the last item in the previous
// page, or empty for the first page. Limit is clamped to 1..200.
type ListRunsFilter struct {
	Owner  string
	Repo   string
	Status RunStatus
	// Statuses is an OR set used by the tenant's "Waiting" filter.
	// It is applied before keyset pagination; Status remains the
	// single-value filter every other caller uses.
	Statuses       []RunStatus
	FailureClass   string
	From           time.Time
	To             time.Time
	InstallationID int64
	// TenantID scopes the page to one tenant's runs
	// (BOOP-25: the tenant API's /api/tenants/<id>/runs
	// is the only caller — the RBAC middleware above it
	// has already verified the caller belongs to the
	// tenant, so the filter is a hard boundary, not a
	// convenience). Empty means "no tenant constraint",
	// which keeps the operator dashboards' behavior
	// unchanged.
	TenantID string
	Cursor   string
	Limit    int
	// BOOP-122: the PR detail page's runs table. Zero means
	// "no PR constraint"; set, the filter rides the BOOP-121
	// idx_runs_pr index.
	PRNumber int
	// BOOP-31: the "mine" + "triggered_by" filters the
	// tenant runs list adds. Both are evaluated as joins
	// against prs (the BOOP-29 projection of
	// every PR the tenant has seen). AuthorUserID matches
	// the PR's author_user_id — the "I authored this PR"
	// view. TriggeredByUserID matches prs's
	// triggered_by_user_id — the "I triggered a review on
	// this PR" view (the sender of the issue_comment, or
	// the PR author on the pull_request that opened it).
	// Both zero values mean "no filter".
	AuthorUserID      int64
	TriggeredByUserID int64
	// Facet narrows the page to one runner profile. The tenant runs
	// list defaults it to "review" (BOOP-559), so a planning or
	// coding run does not appear in a list about reviews. Empty
	// means no constraint — the operator dashboards' behavior is
	// unchanged.
	Facet string
}

// ListRunsResult is the page returned by ListRuns.
type ListRunsResult struct {
	Runs       []Run
	NextCursor string
}

// RunWithTelemetry is one run joined with its telemetry row.
// The two live on different tables (runs.id →
// telemetry.run_id) but every dashboard run-list cell
// renders them as one row, so the join is the load-bearing
// shape for the dashboard's data layer.
//
// SP-006: ListRunsWithTelemetry is the bulk version. The
// prior shape was "ListRuns + N×GetTelemetry" — N+1 to
// the database, the same shape the audit flagged. This
// helper does one runs query + one telemetry batch so
// the dashboard can render a 200-row run list in two
// round-trips rather than 201.
type RunWithTelemetry struct {
	Run       Run
	Telemetry Telemetry
}

// ListRunsWithTelemetryPage is the page variant — it
// returns the bulk shape keyed with the next-cursor from
// the runs side so callers that paginate can keep the
// cursor flowing.
type ListRunsWithTelemetryPage struct {
	Runs       []RunWithTelemetry
	NextCursor string
}

// ListRunsWithTelemetry returns the same page ListRuns
// would, with each row carrying its telemetry fields
// (zero-valued when no telemetry row exists for the run).
// Two round-trips: one for the runs page, one for the
// matching telemetry rows. The cursor is preserved so a
// paginated caller can chain calls.
//
// The store-side test TestListRunsWithTelemetry pins the
// join shape.
func (s *Store) ListRunsWithTelemetry(ctx context.Context, f ListRunsFilter) (ListRunsWithTelemetryPage, error) {
	runsPage, err := s.ListRuns(ctx, f)
	if err != nil {
		return ListRunsWithTelemetryPage{}, err
	}
	if len(runsPage.Runs) == 0 {
		return ListRunsWithTelemetryPage{NextCursor: runsPage.NextCursor}, nil
	}
	// BOOP-47: the condBuilder numbers the IN-list's $N
	// markers positionally.
	cb := newCondBuilder()
	ph := cb.placeholders(len(runsPage.Runs))
	ids := make([]any, 0, len(runsPage.Runs))
	for _, run := range runsPage.Runs {
		ids = append(ids, run.ID)
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT run_id, model, provider,
			input_tokens, output_tokens, total_tokens,
			reasoning_tokens, cache_read_tokens, cache_write_tokens,
			cost_usd, cost_prompt_usd, cost_completion_usd, cost_upstream_usd,
			is_byok,
			server_tool_calls_executed, server_tool_calls_requested,
			request_id, duration_ms, step_count,
			error, error_status_code, error_content_type, error_body
		FROM telemetry WHERE run_id IN (`+ph+`)`,
		ids...)
	if err != nil {
		return ListRunsWithTelemetryPage{}, fmt.Errorf("store: list telemetry batch: %w", err)
	}
	defer rows.Close()
	telemByRun := make(map[string]Telemetry, len(runsPage.Runs))
	for rows.Next() {
		var t Telemetry
		if err := scanTelemetryInto(&t, rows); err != nil {
			return ListRunsWithTelemetryPage{}, fmt.Errorf("store: scan telemetry: %w", err)
		}
		telemByRun[t.RunID] = t
	}
	if err := rows.Err(); err != nil {
		return ListRunsWithTelemetryPage{}, fmt.Errorf("store: telemetry rows: %w", err)
	}
	out := make([]RunWithTelemetry, 0, len(runsPage.Runs))
	for _, run := range runsPage.Runs {
		out = append(out, RunWithTelemetry{
			Run:       run,
			Telemetry: telemByRun[run.ID],
		})
	}
	return ListRunsWithTelemetryPage{Runs: out, NextCursor: runsPage.NextCursor}, nil
}

// scanTelemetryInto fills a *Telemetry from a row that
// already has the run_id as the first column. The shape
// matches the SELECT above.
func scanTelemetryInto(t *Telemetry, r rowScanner) error {
	var (
		errPtr    sql.NullString
		contType  sql.NullString
		body      sql.NullString
		requestID sql.NullString
		dur       sql.NullInt64
		errCode   sql.NullInt64
		provider  sql.NullString
	)
	if err := r.Scan(
		&t.RunID, &t.Model, &provider,
		&t.InputTokens, &t.OutputTokens, &t.TotalTokens,
		&t.ReasoningTokens, &t.CacheReadTokens, &t.CacheWriteTokens,
		&t.CostUSD, &t.CostPromptUSD, &t.CostCompletionUSD, &t.CostUpstreamUSD,
		&t.IsByok,
		&t.ServerToolCallsExec, &t.ServerToolCallsReq,
		&requestID, &dur, &t.StepCount,
		&errPtr, &errCode, &contType, &body,
	); err != nil {
		return err
	}
	t.Provider = provider.String
	if requestID.Valid {
		v := requestID.String
		t.RequestID = &v
	}
	if dur.Valid {
		v := dur.Int64
		t.DurationMS = &v
	}
	if errPtr.Valid {
		v := errPtr.String
		t.Error = &v
	}
	if errCode.Valid {
		v := errCode.Int64
		t.ErrorStatusCode = &v
	}
	if contType.Valid {
		v := contType.String
		t.ErrorContentType = &v
	}
	if body.Valid {
		v := body.String
		t.ErrorBody = &v
	}
	return nil
}

// ListRuns returns runs ordered newest-first by the effective feed
// time, COALESCE(started_at, enqueued_at), then by id. A queued run
// has no started_at yet, so its enqueue time is what keeps it in
// view. Pagination is keyset-style on that same pair: the cursor
// encodes the boundary and the SQL adds the matching `<` (or `=`
// and `id <`) WHERE clause before LIMIT. Keyset is the right choice
// here because the run table is append-mostly and the "rows per
// page" shape matches the dashboard's infinite-scroll.
//
// The dashboard never paginates more than 200 rows at a time;
// arbitrary deep history is the stats endpoint's job.
func (s *Store) ListRuns(ctx context.Context, f ListRunsFilter) (ListRunsResult, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	// BOOP-47: Postgres numbers placeholders positionally;
	// the condBuilder renumbers the optional filters' `?`
	// markers into $N as they are appended.
	cb := newCondBuilder()
	if f.Owner != "" {
		cb.add("owner = ?", f.Owner)
	}
	if f.Repo != "" {
		cb.add("repo = ?", f.Repo)
	}
	if f.Status != "" {
		cb.add("status = ?", string(f.Status))
	}
	// BOOP-539: the tenant's one "Waiting" option matches both live
	// states before keyset pagination; an OR after LIMIT would skip
	// rows. Operators keep the individual wire-state filters.
	if len(f.Statuses) > 0 {
		cb.addRaw("status IN (" + cb.placeholders(len(f.Statuses)) + ")")
		for _, s := range f.Statuses {
			cb.argOnly(string(s))
		}
	}
	if f.FailureClass != "" {
		cb.add("failure_class = ?", f.FailureClass)
	}
	if f.InstallationID != 0 {
		cb.add("installation_id = ?", f.InstallationID)
	}
	if f.TenantID != "" {
		cb.add("tenant_id = ?", f.TenantID)
	}
	// BOOP-559: the facet filter is applied before keyset pagination,
	// like every other filter here.
	if f.Facet != "" {
		cb.add("facet = ?", f.Facet)
	}
	// BOOP-122: the PR detail page's runs table rides the
	// BOOP-121 idx_runs_pr index — per-PR, newest-first.
	if f.PRNumber != 0 {
		cb.add("pr_number = ?", f.PRNumber)
	}
	// BOOP-31: the "mine" + "triggered_by" filters the
	// tenant runs list exposes. The "mine" filter joins
	// against prs.author_user_id (the PR author),
	// and the "triggered_by" filter joins against
	// prs.triggered_by_user_id (the user who asked
	// for the review — the issue_comment sender on
	// issue_comment triggers, the PR author on the
	// pull_request that opened it). Both filters narrow on
	// the (tenant_id, owner, repo, pr_number) tuple,
	// matching the PR's natural key on runs. A run row
	// without a prs row (a review of a PR that
	// predates the prs table) drops out of the
	// "mine" + "triggered_by" pages; the unfiltered page
	// still returns it. The default behaviour for an
	// unmapped run is preserved — the BOOP-31 "Review
	// now" POST is the recovery path (it creates the
	// prs row as a side effect).
	if f.AuthorUserID != 0 || f.TriggeredByUserID != 0 {
		var joinConds []string
		joinConds = append(joinConds, "tp.tenant_id = runs.tenant_id")
		joinConds = append(joinConds, "tp.owner = runs.owner")
		joinConds = append(joinConds, "tp.repo = runs.repo")
		joinConds = append(joinConds, "tp.pr_number = runs.pr_number")
		if f.AuthorUserID != 0 {
			joinConds = append(joinConds, "tp.author_user_id = "+cb.nextPlaceholder())
			cb.arg(f.AuthorUserID)
		}
		if f.TriggeredByUserID != 0 {
			joinConds = append(joinConds, "tp.triggered_by_user_id = "+cb.nextPlaceholder())
			cb.arg(f.TriggeredByUserID)
		}
		cb.addRaw("EXISTS (SELECT 1 FROM prs tp WHERE " + strings.Join(joinConds, " AND ") + ")")
	}
	if !f.From.IsZero() {
		cb.add("started_at >= ?", f.From.UTC())
	}
	if !f.To.IsZero() {
		cb.add("started_at <= ?", f.To.UTC())
	}
	if f.Cursor != "" {
		cs, id, ok := decodeCursor(f.Cursor)
		if !ok {
			return ListRunsResult{}, fmt.Errorf("store: malformed cursor")
		}
		// Format the cursor's time to the same RFC3339Nano string
		// the rows were written with; otherwise the driver would
		// pick its own default format and the comparison would
		// miss every row.
		cb.add("(COALESCE(started_at, enqueued_at) < ? OR (COALESCE(started_at, enqueued_at) = ? AND id < ?))", cs.UTC(), cs.UTC(), id)
	}
	limitPh := cb.arg(limit + 1)
	args := cb.argsSnapshot()
	where := ""
	if conds := cb.where(); conds != "1=1" {
		where = "WHERE " + conds
	}

	// limit+1 lets us tell whether another page exists without a
	// second COUNT query.
	q := fmt.Sprintf(`
		SELECT `+runSelectColumns+`
		FROM runs
		%s
		ORDER BY COALESCE(started_at, enqueued_at) DESC, id DESC
		LIMIT %s
	`, where, limitPh)

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return ListRunsResult{}, fmt.Errorf("store: list runs: %w", err)
	}
	defer rows.Close()

	var out []Run
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return ListRunsResult{}, fmt.Errorf("store: scan run: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return ListRunsResult{}, fmt.Errorf("store: rows: %w", err)
	}

	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(feedTime(last), last.ID)
		out = out[:limit]
	}
	return ListRunsResult{Runs: out, NextCursor: next}, nil
}

// feedTime is the sort key the feed and its cursor share. A queued
// row has no started_at, so its enqueued_at supplies the position.
func feedTime(r Run) time.Time {
	if !r.StartedAt.IsZero() {
		return r.StartedAt
	}
	if r.EnqueuedAt != nil {
		return *r.EnqueuedAt
	}
	return r.CreatedAt
}

// encodeCursor / decodeCursor are the boundary format for keyset
// pagination. The cursor is "<rfc3339nano>|<id>" — a single pipe
// so a malformed cursor is easy to detect. We use pipe instead of
// a JSON envelope because the only thing that ever decodes a
// cursor is this package; the wire shape is an implementation
// detail.
func encodeCursor(t time.Time, id string) string {
	return t.UTC().Format(time.RFC3339Nano) + "|" + id
}

func decodeCursor(c string) (time.Time, string, bool) {
	idx := strings.IndexByte(c, '|')
	if idx <= 0 || idx == len(c)-1 {
		return time.Time{}, "", false
	}
	t, err := time.Parse(time.RFC3339Nano, c[:idx])
	if err != nil {
		return time.Time{}, "", false
	}
	return t, c[idx+1:], true
}

// rowScanner is the common shape for sql.Row and sql.Rows so the
// same scan function works for both.
type rowScanner interface {
	Scan(dest ...any) error
}

func scanRun(r rowScanner) (Run, error) {
	var (
		rr           Run
		status       string
		startedPtr   sql.NullString
		enqueuedPtr  sql.NullString
		endedPtr     sql.NullString
		durPtr       sql.NullInt64
		errPtr       sql.NullString
		baseRef      sql.NullString
		reason       sql.NullString
		installID    sql.NullInt64
		failureClass sql.NullString
		heartbeatPtr sql.NullString
		parentID     string
		supersededBy string
		tenantID     string
		prNumber     sql.NullInt64
		staleAtPtr   sql.NullString
		createdStr   string
		updatedStr   string
	)
	if err := r.Scan(
		&rr.ID, &rr.Owner, &rr.Repo, &prNumber, &rr.AnchorType, &rr.AnchorRef, &rr.CommitSHA, &baseRef,
		&rr.ReviewNumber, &reason, &installID, &status,
		&startedPtr, &enqueuedPtr, &endedPtr, &durPtr, &errPtr,
		&failureClass, &heartbeatPtr,
		&parentID, &supersededBy,
		&tenantID,
		&rr.WorkflowID, &rr.Facet, &rr.Attempt,
		&rr.StackVector, &rr.StackRootKey,
		&rr.Stale, &staleAtPtr, &rr.StaleReason,
		&createdStr, &updatedStr,
	); err != nil {
		return Run{}, err
	}
	rr.StaleAt = scanNullTime(staleAtPtr)
	rr.Status = RunStatus(status)
	rr.BaseRef = baseRef.String
	rr.Reason = reason.String
	rr.FailureClass = failureClass.String
	rr.ParentRunID = parentID
	rr.SupersededByID = supersededBy
	rr.TenantID = tenantID
	if prNumber.Valid {
		rr.PRNumber = int(prNumber.Int64)
	}
	// Migration 68 leaves anchor_ref = '' on rows written before the
	// anchor columns existed. A PR row still has its number, so read
	// it back as the PR anchor the row always was — otherwise the
	// API serves an empty reference for every pre-upgrade review.
	rr.AnchorType, rr.AnchorRef = NormalizeAnchor(rr.AnchorType, rr.AnchorRef, rr.PRNumber)
	if installID.Valid {
		rr.InstallationID = installID.Int64
	}
	if startedPtr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, startedPtr.String); err == nil {
			rr.StartedAt = t
		}
	}
	if enqueuedPtr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, enqueuedPtr.String); err == nil {
			rr.EnqueuedAt = &t
		}
	}
	if endedPtr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, endedPtr.String); err == nil {
			rr.EndedAt = &t
		}
	}
	if durPtr.Valid {
		v := durPtr.Int64
		rr.DurationMS = &v
	}
	rr.Error = errPtr.String
	if heartbeatPtr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, heartbeatPtr.String); err == nil {
			rr.LastHeartbeatAt = &t
		}
	}
	if t, err := time.Parse(time.RFC3339Nano, createdStr); err == nil {
		rr.CreatedAt = t
	}
	if t, err := time.Parse(time.RFC3339Nano, updatedStr); err == nil {
		rr.UpdatedAt = t
	}
	return rr, nil
}

func nullString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nullInt64(v int64) any {
	if v == 0 {
		return nil
	}
	return v
}

func nullInt64Ptr(p *int64) any {
	if p == nil {
		return nil
	}
	return *p
}

func nullTimePtr(p *time.Time) any {
	if p == nil {
		return nil
	}
	return p.UTC().Format(time.RFC3339Nano)
}

// nullTimeValue writes a zero time as NULL. A queued run has no
// started_at until its Job exists; storing year 1 instead would put
// it at the wrong end of the feed and defeat COALESCE.
func nullTimeValue(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t.UTC().Format(time.RFC3339Nano)
}

// nullBytes returns nil for an empty slice (which is what
// callers usually mean by "no value here") and the slice
// itself otherwise. Used for SQLite BLOB columns whose
// zero value should land as NULL rather than an empty
// blob. The driver accepts either []byte(nil) or a
// non-empty []byte; empty bytes is the ambiguous case.
func nullBytes(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return b
}

// nullFloat64Ptr returns nil for a nil pointer (no value)
// and the pointed-to value otherwise. Symmetric with
// nullInt64Ptr; kept package-local because every nullable
// numeric column has the same shape and there is no reason
// to scatter the helper across files.
func nullFloat64Ptr(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

// CountTenantRunsInFlight returns the pending + running run
// count for one tenant. The BOOP-43 offboard refusal is the
// caller: a tenant with in-flight runs cannot have its repo
// PVCs deleted under a live review.
func (s *Store) CountTenantRunsInFlight(ctx context.Context, tenantID string) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM runs
		WHERE tenant_id = $1 AND status IN ('pending', 'running')
	`, tenantID).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: count tenant runs in flight: %w", err)
	}
	return n, nil
}
