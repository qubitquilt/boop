package store

// #1003: the freeze manifests and the model/tool call ledgers.
//
// The runner records two canonical manifests at the review's freeze
// boundary — the input manifest and the resolved-configuration manifest —
// and verifies each uploaded blob by reading it back. These rows are the
// receiver's record of that verification: the digest is the SHA-256 of the
// canonical manifest JSON, and blob_missing is explicit, so a blob that
// did not survive read-back can never read as a successful recording.
//
// The two call ledgers mirror the runner's model and tool calls. Their
// missing flags are the same explicit signal for the per-call artifacts:
// the digest is always the locally computed hash of the bytes the runner
// intended to store, while the corresponding artifact may be absent.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrUnknownRunManifest is the sentinel GetRunManifest returns when no
// manifest row matches the (run, kind) pair.
var ErrUnknownRunManifest = errors.New("store: unknown run manifest")

// RunManifest is one row in run_input_manifests.
type RunManifest struct {
	RunID        string     `json:"run_id"`
	Kind         string     `json:"kind"` // input | configuration
	Digest       string     `json:"digest"`
	S3Key        string     `json:"s3_key"`
	SizeBytes    int64      `json:"size_bytes"`
	InputCount   int64      `json:"input_count"`
	BlobVerified bool       `json:"blob_verified"`
	BlobMissing  bool       `json:"blob_missing"`
	RecordedAt   time.Time  `json:"recorded_at"`
	VerifiedAt   *time.Time `json:"verified_at,omitempty"`
}

// RecordRunManifest upserts one manifest row. The (run_id, kind) key makes
// the runner's at-least-once POST idempotent; a later report for the same
// kind replaces the verification result because it describes the same
// canonical manifest (the digest is the content address).
func (s *Store) RecordRunManifest(ctx context.Context, m RunManifest) error {
	if m.RunID == "" {
		return errors.New("store: RecordRunManifest: empty run_id")
	}
	if err := validateManifestKind(m.Kind); err != nil {
		return err
	}
	if !isSHA256Hex(m.Digest) {
		return errors.New("store: RecordRunManifest: digest must be 64 lowercase hex characters")
	}
	var verifiedAt sql.NullString
	if m.BlobVerified {
		verifiedAt.String = time.Now().UTC().Format(time.RFC3339Nano)
		verifiedAt.Valid = true
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO run_input_manifests (
			run_id, kind, digest, s3_key, size_bytes, input_count,
			blob_verified, blob_missing, verified_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT (run_id, kind) DO UPDATE SET
			digest        = excluded.digest,
			s3_key        = excluded.s3_key,
			size_bytes    = excluded.size_bytes,
			input_count   = excluded.input_count,
			blob_verified = excluded.blob_verified,
			blob_missing  = excluded.blob_missing,
			verified_at   = excluded.verified_at
	`,
		m.RunID, m.Kind, m.Digest, m.S3Key, m.SizeBytes, m.InputCount,
		m.BlobVerified, m.BlobMissing, verifiedAt,
	); err != nil {
		return fmt.Errorf("store: record run manifest: %w", err)
	}
	return nil
}

// GetRunManifest returns one manifest row for a run and kind.
func (s *Store) GetRunManifest(ctx context.Context, runID, kind string) (RunManifest, error) {
	if runID == "" {
		return RunManifest{}, ErrUnknownRunManifest
	}
	if err := validateManifestKind(kind); err != nil {
		return RunManifest{}, ErrUnknownRunManifest
	}
	var (
		m          RunManifest
		recordedAt string
		verifiedAt sql.NullString
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT run_id, kind, digest, s3_key, size_bytes, input_count,
			blob_verified, blob_missing, recorded_at, verified_at
		FROM run_input_manifests
		WHERE run_id = $1 AND kind = $2
	`, runID, kind).Scan(&m.RunID, &m.Kind, &m.Digest, &m.S3Key, &m.SizeBytes,
		&m.InputCount, &m.BlobVerified, &m.BlobMissing, &recordedAt, &verifiedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RunManifest{}, ErrUnknownRunManifest
		}
		return RunManifest{}, fmt.Errorf("store: get run manifest: %w", err)
	}
	if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
		m.RecordedAt = t
	} else {
		return RunManifest{}, fmt.Errorf("store: get run manifest: parse recorded_at: %w", err)
	}
	if verifiedAt.Valid {
		if t, err := time.Parse(time.RFC3339Nano, verifiedAt.String); err == nil {
			m.VerifiedAt = &t
		}
	}
	return m, nil
}

// ListRunManifests returns every manifest row for a run, input first.
func (s *Store) ListRunManifests(ctx context.Context, runID string) ([]RunManifest, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, kind, digest, s3_key, size_bytes, input_count,
			blob_verified, blob_missing, recorded_at, verified_at
		FROM run_input_manifests
		WHERE run_id = $1
		ORDER BY kind ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run manifests: %w", err)
	}
	defer rows.Close()
	var out []RunManifest
	for rows.Next() {
		var (
			m          RunManifest
			recordedAt string
			verifiedAt sql.NullString
		)
		if err := rows.Scan(&m.RunID, &m.Kind, &m.Digest, &m.S3Key, &m.SizeBytes,
			&m.InputCount, &m.BlobVerified, &m.BlobMissing, &recordedAt, &verifiedAt); err != nil {
			return nil, fmt.Errorf("store: scan run manifest: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
			m.RecordedAt = t
		}
		if verifiedAt.Valid {
			if t, err := time.Parse(time.RFC3339Nano, verifiedAt.String); err == nil {
				m.VerifiedAt = &t
			}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list run manifests rows: %w", err)
	}
	return out, nil
}

// ModelCall is one row in run_model_calls — the replayable ledger entry
// for one model request/response pair.
type ModelCall struct {
	RunID            string    `json:"run_id"`
	CallID           string    `json:"call_id"`
	Stage            string    `json:"stage"`
	Scope            string    `json:"scope"`
	Model            string    `json:"model"`
	RequestFilename  string    `json:"request_filename"`
	ResponseFilename string    `json:"response_filename"`
	RequestSHA256    string    `json:"request_sha256"`
	ResponseSHA256   string    `json:"response_sha256"`
	RequestMissing   bool      `json:"request_missing"`
	ResponseMissing  bool      `json:"response_missing"`
	InputTokens      *int64    `json:"input_tokens,omitempty"`
	OutputTokens     *int64    `json:"output_tokens,omitempty"`
	CostUSD          *float64  `json:"cost_usd,omitempty"`
	RecordedAt       time.Time `json:"recorded_at"`
}

// ToolCall is one row in run_tool_calls.
type ToolCall struct {
	RunID          string    `json:"run_id"`
	CallID         string    `json:"call_id"`
	Stage          string    `json:"stage"`
	Scope          string    `json:"scope"`
	Tool           string    `json:"tool"`
	OutputFilename string    `json:"output_filename"`
	ArgsSHA256     string    `json:"args_sha256"`
	OutputSHA256   string    `json:"output_sha256"`
	MissingBytes   bool      `json:"missing_bytes"`
	ExitCode       *int64    `json:"exit_code,omitempty"`
	RecordedAt     time.Time `json:"recorded_at"`
}

// RecordModelCall upserts one model-call ledger row.
func (s *Store) RecordModelCall(ctx context.Context, c ModelCall) error {
	if c.RunID == "" {
		return errors.New("store: RecordModelCall: empty run_id")
	}
	if c.CallID == "" {
		return errors.New("store: RecordModelCall: empty call_id")
	}
	if c.Stage == "" {
		return errors.New("store: RecordModelCall: empty stage")
	}
	if !isSHA256Hex(c.RequestSHA256) || !isSHA256Hex(c.ResponseSHA256) {
		return errors.New("store: RecordModelCall: digests must be 64 lowercase hex characters")
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO run_model_calls (
			run_id, call_id, stage, scope, model,
			request_filename, response_filename,
			request_sha256, response_sha256,
			request_missing, response_missing,
			input_tokens, output_tokens, cost_usd
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		ON CONFLICT (run_id, call_id) DO UPDATE SET
			stage             = excluded.stage,
			scope             = excluded.scope,
			model             = excluded.model,
			request_filename  = excluded.request_filename,
			response_filename = excluded.response_filename,
			request_sha256    = excluded.request_sha256,
			response_sha256   = excluded.response_sha256,
			request_missing   = excluded.request_missing,
			response_missing  = excluded.response_missing,
			input_tokens      = excluded.input_tokens,
			output_tokens     = excluded.output_tokens,
			cost_usd          = excluded.cost_usd
	`,
		c.RunID, c.CallID, c.Stage, c.Scope, c.Model,
		c.RequestFilename, c.ResponseFilename,
		c.RequestSHA256, c.ResponseSHA256,
		c.RequestMissing, c.ResponseMissing,
		c.InputTokens, c.OutputTokens, c.CostUSD,
	); err != nil {
		return fmt.Errorf("store: record model call: %w", err)
	}
	return nil
}

// ListModelCalls returns the model-call ledger for a run, in order.
func (s *Store) ListModelCalls(ctx context.Context, runID string) ([]ModelCall, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, call_id, stage, scope, model,
			request_filename, response_filename,
			request_sha256, response_sha256,
			request_missing, response_missing,
			input_tokens, output_tokens, cost_usd, recorded_at
		FROM run_model_calls
		WHERE run_id = $1
		ORDER BY recorded_at ASC, id ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list model calls: %w", err)
	}
	defer rows.Close()
	var out []ModelCall
	for rows.Next() {
		var (
			c          ModelCall
			recordedAt string
		)
		if err := rows.Scan(&c.RunID, &c.CallID, &c.Stage, &c.Scope, &c.Model,
			&c.RequestFilename, &c.ResponseFilename,
			&c.RequestSHA256, &c.ResponseSHA256,
			&c.RequestMissing, &c.ResponseMissing,
			&c.InputTokens, &c.OutputTokens, &c.CostUSD, &recordedAt); err != nil {
			return nil, fmt.Errorf("store: scan model call: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
			c.RecordedAt = t
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list model calls rows: %w", err)
	}
	return out, nil
}

// RecordToolCall upserts one tool-call ledger row.
func (s *Store) RecordToolCall(ctx context.Context, c ToolCall) error {
	if c.RunID == "" {
		return errors.New("store: RecordToolCall: empty run_id")
	}
	if c.CallID == "" {
		return errors.New("store: RecordToolCall: empty call_id")
	}
	if c.Stage == "" {
		return errors.New("store: RecordToolCall: empty stage")
	}
	if c.Tool == "" {
		return errors.New("store: RecordToolCall: empty tool")
	}
	if !isSHA256Hex(c.ArgsSHA256) || !isSHA256Hex(c.OutputSHA256) {
		return errors.New("store: RecordToolCall: digests must be 64 lowercase hex characters")
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO run_tool_calls (
			run_id, call_id, stage, scope, tool, output_filename,
			args_sha256, output_sha256, missing_bytes, exit_code
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (run_id, call_id) DO UPDATE SET
			stage           = excluded.stage,
			scope           = excluded.scope,
			tool            = excluded.tool,
			output_filename = excluded.output_filename,
			args_sha256     = excluded.args_sha256,
			output_sha256   = excluded.output_sha256,
			missing_bytes   = excluded.missing_bytes,
			exit_code       = excluded.exit_code
	`,
		c.RunID, c.CallID, c.Stage, c.Scope, c.Tool, c.OutputFilename,
		c.ArgsSHA256, c.OutputSHA256, c.MissingBytes, c.ExitCode,
	); err != nil {
		return fmt.Errorf("store: record tool call: %w", err)
	}
	return nil
}

// ListToolCalls returns the tool-call ledger for a run, in order.
func (s *Store) ListToolCalls(ctx context.Context, runID string) ([]ToolCall, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, call_id, stage, scope, tool, output_filename,
			args_sha256, output_sha256, missing_bytes, exit_code, recorded_at
		FROM run_tool_calls
		WHERE run_id = $1
		ORDER BY recorded_at ASC, id ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list tool calls: %w", err)
	}
	defer rows.Close()
	var out []ToolCall
	for rows.Next() {
		var (
			c          ToolCall
			recordedAt string
		)
		if err := rows.Scan(&c.RunID, &c.CallID, &c.Stage, &c.Scope, &c.Tool,
			&c.OutputFilename, &c.ArgsSHA256, &c.OutputSHA256,
			&c.MissingBytes, &c.ExitCode, &recordedAt); err != nil {
			return nil, fmt.Errorf("store: scan tool call: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
			c.RecordedAt = t
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tool calls rows: %w", err)
	}
	return out, nil
}

// ListRunsByInputDigest returns the runs whose frozen inputs carry the
// digest, from both places a frozen input is recorded: the manifest
// row the runner wrote, and the attempt the digest was bound to.
//
// The manifest branch matches input manifests only. The table holds
// the configuration manifest next to the input manifest, and a
// configuration digest is not a frozen input: a run found through one
// would answer a question about the inputs that was never asked.
//
// The digest is a content address, so it is a lookup key: this is the
// query the two indexes exist for. An empty digest is refused rather
// than answered with every run, because an empty address is not an
// address.
func (s *Store) ListRunsByInputDigest(ctx context.Context, digest string) ([]string, error) {
	if !isSHA256Hex(digest) {
		return nil, errors.New("store: ListRunsByInputDigest: digest must be 64 lowercase hex characters")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id FROM run_input_manifests WHERE digest = $1 AND kind = 'input'
		UNION
		SELECT run_id FROM run_attempts WHERE input_digest = $1
		ORDER BY run_id ASC
	`, digest)
	if err != nil {
		return nil, fmt.Errorf("store: list runs by input digest: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var runID string
		if err := rows.Scan(&runID); err != nil {
			return nil, fmt.Errorf("store: scan run by input digest: %w", err)
		}
		out = append(out, runID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list runs by input digest rows: %w", err)
	}
	return out, nil
}

// ListAttemptsByInputDigest returns the attempts bound to the digest,
// newest first within each run. It is the lookup behind the replay
// and the benchmark: given the inputs a run used, which attempts
// executed them.
//
// The order is the newest attempt first, because the caller asks
// "which attempt ran these inputs most recently": the replay and the
// benchmark both want the freshest execution of a set of inputs, and
// the attempt number is what orders them. Ascending order would put
// the stale attempt in front of the one that ran last.
func (s *Store) ListAttemptsByInputDigest(ctx context.Context, digest string) ([]RunAttempt, error) {
	if !isSHA256Hex(digest) {
		return nil, errors.New("store: ListAttemptsByInputDigest: digest must be 64 lowercase hex characters")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, attempt, input_digest, configuration_digest, code_digest,
			status, source_run_id, source_attempt, model, provider,
			created_at, finished_at
		FROM run_attempts
		WHERE input_digest = $1
		ORDER BY run_id ASC, attempt DESC
	`, digest)
	if err != nil {
		return nil, fmt.Errorf("store: list attempts by input digest: %w", err)
	}
	defer rows.Close()
	var out []RunAttempt
	for rows.Next() {
		var (
			a          RunAttempt
			createdAt  string
			finishedAt sql.NullString
		)
		if err := rows.Scan(&a.RunID, &a.Attempt, &a.InputDigest, &a.ConfigurationDigest,
			&a.CodeDigest, &a.Status, &a.SourceRunID, &a.SourceAttempt, &a.Model,
			&a.Provider, &createdAt, &finishedAt); err != nil {
			return nil, fmt.Errorf("store: scan attempt by input digest: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			a.CreatedAt = t
		}
		if finishedAt.Valid {
			if t, err := time.Parse(time.RFC3339Nano, finishedAt.String); err == nil {
				a.FinishedAt = &t
			}
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list attempts by input digest rows: %w", err)
	}
	return out, nil
}

func validateManifestKind(kind string) error {
	if kind != "input" && kind != "configuration" {
		return fmt.Errorf("store: unknown manifest kind %q", kind)
	}
	return nil
}

// isSHA256Hex reports whether s is a lowercase 64-character hex digest.
func isSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
