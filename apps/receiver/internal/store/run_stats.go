package store

// BOOP-134: the per-run analysis-conditions row. The runner
// computes repo size, diff shape, and the codegraph index
// result every run and used to log-and-drop them; this table
// persists the numbers a POST carries at end-of-run.
//
// NULL is meaningful: a figure the runner never reported
// (pre-385 runs, a failed POST, a disabled codegraph) stays
// NULL — never backfilled, never zero-defaulted, because
// absence is information.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrUnknownRunStats means the run has no stats row — the
// normal state for every run before BOOP-134 and for any run
// whose stats POST never landed.
var ErrUnknownRunStats = errors.New("store: unknown run stats")

// RunStats is one run's analysis conditions. CodeGraphInitialized
// is NOT NULL at the schema level (false = the graph was not in
// play); the measured figures are nullable.
type RunStats struct {
	RunID                string `json:"run_id"`
	RepoSizeBytes        *int64 `json:"repo_size_bytes,omitempty"`
	FileCount            *int64 `json:"file_count,omitempty"`
	DiffFiles            *int64 `json:"diff_files,omitempty"`
	DiffInsertions       *int64 `json:"diff_insertions,omitempty"`
	DiffDeletions        *int64 `json:"diff_deletions,omitempty"`
	CodeGraphInitialized bool   `json:"codegraph_initialized"`
	CodeGraphFiles       *int64 `json:"codegraph_files,omitempty"`
	CodeGraphNodes       *int64 `json:"codegraph_nodes,omitempty"`
	CodeGraphEdges       *int64 `json:"codegraph_edges,omitempty"`
	CodeGraphDBBytes     *int64 `json:"codegraph_db_bytes,omitempty"`
	CodeGraphIndexMS     *int64 `json:"codegraph_index_ms,omitempty"`
	CodeGraphError       string `json:"codegraph_error,omitempty"`
	// ReviewDepth is the depth tier the run was reviewed at
	// (BOOP-329): base | plus | apex. NULL means the runner
	// never reported one — the run predates the depth ladder,
	// or its stats POST failed.
	ReviewDepth *string   `json:"review_depth,omitempty"`
	RecordedAt  time.Time `json:"recorded_at"`
}

// UpsertRunStats records (or re-records) the stats row for a
// run. ON CONFLICT DO UPDATE makes the POST idempotent — a
// re-run of the same job name re-records onto the same row
// and recorded_at moves, mirroring the run_stages conflict
// pattern. The run row always pre-exists (the webhook
// UpsertRun runs before the Job is submitted), so there is no
// fast-start race here and no 202 retry contract.
func (s *Store) UpsertRunStats(ctx context.Context, st RunStats) (RunStats, error) {
	if st.RunID == "" {
		return RunStats{}, errors.New("store: UpsertRunStats: empty run_id")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO run_stats (
			run_id, repo_size_bytes, file_count,
			diff_files, diff_insertions, diff_deletions,
			codegraph_initialized,
			codegraph_files, codegraph_nodes, codegraph_edges,
			codegraph_db_bytes, codegraph_index_ms, codegraph_error,
			review_depth,
			recorded_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
		ON CONFLICT (run_id) DO UPDATE SET
			repo_size_bytes       = excluded.repo_size_bytes,
			file_count            = excluded.file_count,
			diff_files            = excluded.diff_files,
			diff_insertions       = excluded.diff_insertions,
			diff_deletions        = excluded.diff_deletions,
			codegraph_initialized = excluded.codegraph_initialized,
			codegraph_files       = excluded.codegraph_files,
			codegraph_nodes       = excluded.codegraph_nodes,
			codegraph_edges       = excluded.codegraph_edges,
			codegraph_db_bytes    = excluded.codegraph_db_bytes,
			codegraph_index_ms    = excluded.codegraph_index_ms,
			codegraph_error       = excluded.codegraph_error,
			review_depth          = excluded.review_depth,
			recorded_at           = excluded.recorded_at
	`,
		st.RunID,
		nullInt64Ptr(st.RepoSizeBytes), nullInt64Ptr(st.FileCount),
		nullInt64Ptr(st.DiffFiles), nullInt64Ptr(st.DiffInsertions), nullInt64Ptr(st.DiffDeletions),
		st.CodeGraphInitialized,
		nullInt64Ptr(st.CodeGraphFiles), nullInt64Ptr(st.CodeGraphNodes), nullInt64Ptr(st.CodeGraphEdges),
		nullInt64Ptr(st.CodeGraphDBBytes), nullInt64Ptr(st.CodeGraphIndexMS), nullString(st.CodeGraphError),
		nullStringPtr(st.ReviewDepth),
		now,
	)
	if err != nil {
		return RunStats{}, fmt.Errorf("store: upsert run stats: %w", err)
	}
	return s.GetRunStats(ctx, st.RunID)
}

// GetRunStats returns the run's stats row, or ErrUnknownRunStats
// when the runner never posted one (the normal case for every
// pre-385 run).
func (s *Store) GetRunStats(ctx context.Context, runID string) (RunStats, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT run_id,
			repo_size_bytes, file_count,
			diff_files, diff_insertions, diff_deletions,
			codegraph_initialized,
			codegraph_files, codegraph_nodes, codegraph_edges,
			codegraph_db_bytes, codegraph_index_ms, codegraph_error,
			review_depth,
			recorded_at
		FROM run_stats WHERE run_id = $1
	`, runID)
	var (
		st          RunStats
		repoSize    sql.NullInt64
		fileCount   sql.NullInt64
		diffFiles   sql.NullInt64
		ins         sql.NullInt64
		del         sql.NullInt64
		cgFiles     sql.NullInt64
		cgNodes     sql.NullInt64
		cgEdges     sql.NullInt64
		cgDBBytes   sql.NullInt64
		cgIndexMS   sql.NullInt64
		cgError     sql.NullString
		reviewDepth sql.NullString
		recordedAt  string
	)
	if err := row.Scan(
		&st.RunID,
		&repoSize, &fileCount,
		&diffFiles, &ins, &del,
		&st.CodeGraphInitialized,
		&cgFiles, &cgNodes, &cgEdges,
		&cgDBBytes, &cgIndexMS, &cgError,
		&reviewDepth,
		&recordedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RunStats{}, ErrUnknownRunStats
		}
		return RunStats{}, fmt.Errorf("store: get run stats: %w", err)
	}
	st.RepoSizeBytes = nullInt64From(repoSize)
	st.FileCount = nullInt64From(fileCount)
	st.DiffFiles = nullInt64From(diffFiles)
	st.DiffInsertions = nullInt64From(ins)
	st.DiffDeletions = nullInt64From(del)
	st.CodeGraphFiles = nullInt64From(cgFiles)
	st.CodeGraphNodes = nullInt64From(cgNodes)
	st.CodeGraphEdges = nullInt64From(cgEdges)
	st.CodeGraphDBBytes = nullInt64From(cgDBBytes)
	st.CodeGraphIndexMS = nullInt64From(cgIndexMS)
	st.CodeGraphError = cgError.String
	if reviewDepth.Valid {
		v := reviewDepth.String
		st.ReviewDepth = &v
	}
	if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
		st.RecordedAt = t
	}
	return st, nil
}

// nullInt64From is the scan-side inverse of nullInt64Ptr: a NULL
// column becomes a nil pointer rather than a pointer to zero.
func nullInt64From(ns sql.NullInt64) *int64 {
	if !ns.Valid {
		return nil
	}
	v := ns.Int64
	return &v
}
