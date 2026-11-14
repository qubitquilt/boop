package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func manifestTestRun(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertRun(context.Background(), Run{
		ID: id, Owner: "acme", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", Status: StatusRunning, StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("upsert run: %v", err)
	}
}

func TestRunManifestStore(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	manifestTestRun(t, s, "manifest-run")

	input := RunManifest{
		RunID: "manifest-run", Kind: "input",
		Digest:    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		S3Key:     "acme/repo/manifest-run/manifest/input.json",
		SizeBytes: 128, InputCount: 4,
		BlobVerified: true,
	}
	if err := s.RecordRunManifest(ctx, input); err != nil {
		t.Fatalf("record input: %v", err)
	}
	got, err := s.GetRunManifest(ctx, "manifest-run", "input")
	if err != nil {
		t.Fatalf("get input: %v", err)
	}
	if got.Digest != input.Digest || !got.BlobVerified || got.BlobMissing {
		t.Fatalf("input = %+v", got)
	}
	if got.VerifiedAt == nil {
		t.Fatalf("verified_at missing on a verified manifest")
	}
	if got.InputCount != 4 || got.SizeBytes != 128 {
		t.Fatalf("counts = %+v", got)
	}

	// A missing blob is a successful row that keeps the explicit failure
	// signal, and an upsert of the same kind replaces the verification.
	missing := RunManifest{
		RunID: "manifest-run", Kind: "input",
		Digest: input.Digest, SizeBytes: 128,
		BlobVerified: false, BlobMissing: true,
	}
	if err := s.RecordRunManifest(ctx, missing); err != nil {
		t.Fatalf("record missing: %v", err)
	}
	got, err = s.GetRunManifest(ctx, "manifest-run", "input")
	if err != nil {
		t.Fatalf("get missing: %v", err)
	}
	if got.BlobVerified || !got.BlobMissing || got.VerifiedAt != nil {
		t.Fatalf("missing = %+v", got)
	}

	config := RunManifest{
		RunID: "manifest-run", Kind: "configuration", Digest: input.Digest,
		BlobVerified: true, InputCount: 9,
	}
	if err := s.RecordRunManifest(ctx, config); err != nil {
		t.Fatalf("record config: %v", err)
	}
	list, err := s.ListRunManifests(ctx, "manifest-run")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list) != 2 || list[0].Kind != "configuration" || list[1].Kind != "input" {
		t.Fatalf("list = %+v", list)
	}

	// Failed lookups and invalid input fail closed.
	if _, err := s.GetRunManifest(ctx, "manifest-run", "unknown"); !errors.Is(err, ErrUnknownRunManifest) {
		t.Fatalf("unknown kind = %v", err)
	}
	if _, err := s.GetRunManifest(ctx, "missing-run", "input"); !errors.Is(err, ErrUnknownRunManifest) {
		t.Fatalf("missing run = %v", err)
	}
	if err := s.RecordRunManifest(ctx, RunManifest{RunID: "manifest-run", Kind: "input", Digest: "short"}); err == nil {
		t.Fatalf("short digest accepted")
	}
	if err := s.RecordRunManifest(ctx, RunManifest{RunID: "manifest-run", Kind: "other", Digest: input.Digest}); err == nil {
		t.Fatalf("unknown kind accepted")
	}

	if _, err := s.db.ExecContext(ctx, `DELETE FROM runs WHERE id = $1`, "manifest-run"); err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM run_input_manifests WHERE run_id = $1`, "manifest-run").Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("cascade remaining = %d, %v", remaining, err)
	}
}

func TestModelAndToolCallLedgerStore(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	manifestTestRun(t, s, "ledger-run")
	digest := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	other := "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

	inputTokens, outputTokens, exitCode := int64(10), int64(4), int64(1)
	cost := 0.02
	mc := ModelCall{
		RunID: "ledger-run", CallID: "walkthrough-1", Stage: "walkthrough", Scope: "sniff",
		Model: "vendor/model", RequestFilename: "walkthrough-1-prompt.json",
		ResponseFilename: "walkthrough-1-response.json",
		RequestSHA256:    digest, ResponseSHA256: other,
		RequestMissing: false, ResponseMissing: true,
		InputTokens: &inputTokens, OutputTokens: &outputTokens, CostUSD: &cost,
	}
	if err := s.RecordModelCall(ctx, mc); err != nil {
		t.Fatalf("record model call: %v", err)
	}
	// At-least-once delivery: the same call upserts, not duplicates.
	mc.ResponseMissing = false
	if err := s.RecordModelCall(ctx, mc); err != nil {
		t.Fatalf("re-record model call: %v", err)
	}
	calls, err := s.ListModelCalls(ctx, "ledger-run")
	if err != nil {
		t.Fatalf("list model calls: %v", err)
	}
	if len(calls) != 1 {
		t.Fatalf("model calls = %+v", calls)
	}
	if calls[0].ResponseMissing || calls[0].RequestSHA256 != digest || calls[0].CostUSD == nil {
		t.Fatalf("model call = %+v", calls[0])
	}
	if calls[0].RecordedAt.IsZero() {
		t.Fatalf("model call recorded_at missing")
	}

	tc := ToolCall{
		RunID: "ledger-run", CallID: "tool-1", Stage: "dispatch", Scope: "sniff",
		Tool: "run_command", OutputFilename: "run_command-1.json",
		ArgsSHA256: digest, OutputSHA256: other, MissingBytes: true, ExitCode: &exitCode,
	}
	if err := s.RecordToolCall(ctx, tc); err != nil {
		t.Fatalf("record tool call: %v", err)
	}
	tools, err := s.ListToolCalls(ctx, "ledger-run")
	if err != nil {
		t.Fatalf("list tool calls: %v", err)
	}
	if len(tools) != 1 || !tools[0].MissingBytes || tools[0].ExitCode == nil || *tools[0].ExitCode != 1 {
		t.Fatalf("tool calls = %+v", tools)
	}

	if err := s.RecordModelCall(ctx, ModelCall{RunID: "ledger-run", CallID: "bad", Stage: "x", RequestSHA256: "nope", ResponseSHA256: other}); err == nil {
		t.Fatalf("bad model digest accepted")
	}
	if err := s.RecordToolCall(ctx, ToolCall{RunID: "ledger-run", CallID: "bad", Stage: "x", Tool: "t", ArgsSHA256: digest, OutputSHA256: "nope"}); err == nil {
		t.Fatalf("bad tool digest accepted")
	}
}
