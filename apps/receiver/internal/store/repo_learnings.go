package store

// repo_learnings (BOOP-299): the durable, repo-scoped knowledge
// document. One row per (tenant, owner, repo) holding a rolling
// markdown file that carries what BoopPr learned about the
// repository across reviews — how to build it, what its
// conventions are, which traps cost a reviewer an hour.
//
// The row is a byte store and nothing more. Parsing the markdown,
// building the heading TOC the review prompts actually consume,
// and deciding what the reflection turn writes are all runner
// concerns; persisting the document is all this does. That split
// is why the table carries no format knowledge at all.
//
// `revision` is the optimistic-concurrency token. Two reviews of
// the same repo can reach their reflection turn concurrently, and
// last-write-wins would silently discard whichever curation lost
// the race — a lost update on durable shared state. Upsert takes
// the revision the caller read and returns ErrStaleLearnings on a
// mismatch, so the caller keeps the stored document rather than
// overwriting it with a version derived from a body that no
// longer matches.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// RepoLearnings is one repo's learnings document.
type RepoLearnings struct {
	TenantID string `json:"tenant_id"`
	Owner    string `json:"owner"`
	Repo     string `json:"repo"`
	// Body is the verbatim markdown. The runner renders the TOC
	// from it and never inlines it into a review prompt.
	Body string `json:"body"`
	// Revision is the concurrency token, bumped on every accepted
	// write. A freshly created document is revision 0.
	Revision     int64     `json:"revision"`
	UpdatedRunID string    `json:"updated_run_id"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// ErrUnknownRepoLearnings means the (tenant, owner, repo) triple
// has no learnings row yet. A first run on a repo reads this: the
// runner seeds an empty document and the reflection turn creates
// the row.
var ErrUnknownRepoLearnings = errors.New("store: unknown repo learnings")

// ErrStaleLearnings means the write was derived from a body that
// is no longer current. See the file comment.
var ErrStaleLearnings = errors.New("store: repo learnings revision conflict")

const repoLearningsColumns = `tenant_id, owner, repo, body, revision,
	COALESCE(updated_run_id, ''), created_at, updated_at`

// scanRepoLearnings scans one row and maps NOTHING.
//
// What an absent row means is the caller's question, not the
// scanner's: "no such document" on the read path, "the revision guard
// rejected the write" on the upsert path. There is deliberately no
// second wrapper that pre-applies either meaning — one shared mapping
// is what put the upsert's conflict signal in a comment, and a
// same-shaped pair of names (row / non-row) would invite the next
// statement to pick the read path's translation by accident. Each
// caller states its own no-row policy at its own call site.
//
// Parse failures are labelled narrowly (created_at / updated_at) so
// the callers' own single prefix is not doubled.
func scanRepoLearnings(row interface{ Scan(...any) error }) (RepoLearnings, error) {
	var (
		l         RepoLearnings
		createdAt string
		updatedAt string
	)
	if err := row.Scan(&l.TenantID, &l.Owner, &l.Repo, &l.Body, &l.Revision,
		&l.UpdatedRunID, &createdAt, &updatedAt); err != nil {
		return RepoLearnings{}, err
	}
	created, err := parseTimeCol(createdAt)
	if err != nil {
		return RepoLearnings{}, fmt.Errorf("created_at: %w", err)
	}
	updated, err := parseTimeCol(updatedAt)
	if err != nil {
		return RepoLearnings{}, fmt.Errorf("updated_at: %w", err)
	}
	l.CreatedAt = created
	l.UpdatedAt = updated
	return l, nil
}

// GetRepoLearnings returns the document for one repo, or
// ErrUnknownRepoLearnings when the repo has never been reviewed.
func (s *Store) GetRepoLearnings(ctx context.Context, tenantID, owner, repo string) (RepoLearnings, error) {
	if tenantID == "" || owner == "" || repo == "" {
		return RepoLearnings{}, ErrUnknownRepoLearnings
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT `+repoLearningsColumns+`
		FROM repo_learnings
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3
	`, tenantID, owner, repo)
	l, err := scanRepoLearnings(row)
	if err != nil {
		// READ path: no row means the document does not exist.
		if errors.Is(err, sql.ErrNoRows) {
			return RepoLearnings{}, ErrUnknownRepoLearnings
		}
		return RepoLearnings{}, fmt.Errorf("store: scan repo_learnings: %w", err)
	}
	return l, nil
}

// ListRepoLearningsForTenant returns every repo learnings document owned by
// tenantID, ordered by owner and repo.
func (s *Store) ListRepoLearningsForTenant(ctx context.Context, tenantID string) ([]RepoLearnings, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListRepoLearningsForTenant: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+repoLearningsColumns+`
		FROM repo_learnings
		WHERE tenant_id = $1
		ORDER BY owner, repo
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list repo_learnings: %w", err)
	}
	defer rows.Close()

	var out []RepoLearnings
	for rows.Next() {
		l, err := scanRepoLearnings(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan repo_learnings: %w", err)
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// UpsertRepoLearnings writes a new body for a repo, creating the
// row when it does not exist yet, and returns the persisted row.
//
// Revision carries two roles by position, and the caller sets the
// INPUT one: on the way in it is the revision the caller read (0 for
// a first run) and rides the conflict clause's WHERE, so the update
// lands only if the stored row still carries that revision. On the
// way out it is the revision now stored. A rejected guard
// produces no row at all, which is how "someone else curated first"
// is distinguished from a write.
//
// RETURNING, not a follow-up SELECT. The row this statement writes
// is the row it returns, in one round trip. A separate re-read could
// fail transiently AFTER the write had committed, and the handler
// would report a landed write as a 500 — the runner would then retry
// into a 409 and log that the document never landed when it had.
// With RETURNING there is nothing left to fail between the commit
// and the reply.
func (s *Store) UpsertRepoLearnings(ctx context.Context, l RepoLearnings) (RepoLearnings, error) {
	if l.TenantID == "" || l.Owner == "" || l.Repo == "" {
		return RepoLearnings{}, errors.New("store: UpsertRepoLearnings: empty key")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	row := s.db.QueryRowContext(ctx, `
		INSERT INTO repo_learnings (
			tenant_id, owner, repo, body, revision, updated_run_id, created_at, updated_at
		) VALUES ($1, $2, $3, $4, 1, $5, $6, $6)
		ON CONFLICT (tenant_id, owner, repo) DO UPDATE SET
			body           = excluded.body,
			revision       = repo_learnings.revision + 1,
			updated_run_id = excluded.updated_run_id,
			updated_at     = excluded.updated_at
		WHERE repo_learnings.revision = $7
		RETURNING `+repoLearningsColumns,
		l.TenantID, l.Owner, l.Repo, l.Body, l.UpdatedRunID, now, l.Revision)
	saved, err := scanRepoLearnings(row)
	if err != nil {
		// sql.ErrNoRows here has exactly one cause, and it belongs to
		// THIS statement: the revision guard in the conflict clause's
		// WHERE rejected the update. Matched here, not borrowed from
		// the read path's "no such document" policy, so a second
		// no-row path in this statement cannot surface as a wrong
		// conflict.
		if errors.Is(err, sql.ErrNoRows) {
			return RepoLearnings{}, ErrStaleLearnings
		}
		return RepoLearnings{}, fmt.Errorf("store: upsert repo_learnings: %w", err)
	}
	return saved, nil
}
