package store

// BOOP-370: the durable workflow stage state.
//
// The runner's passed-stage list used to live only in the GitHub
// status comment, in a hidden marker. A status-comment PATCH is
// best-effort, so a pod death between two PATCHes lost the state of
// the stages that already passed. The run_stage_state table is the
// durable copy.
//
// The bar:
//   - a macro stage and a sub-stage are separate rows, keyed the way
//     the status marker keys them (empty scope vs. the macro stage);
//   - a re-post for the same stage updates the row instead of
//     duplicating it (the runner is at-least-once);
//   - a write that carries no attempt count keeps the stored count, so
//     a retry budget is not reset by a write that does not report one;
//   - a write that carries an attempt count replaces it;
//   - an unknown status is rejected, not stored;
//   - a run that does not exist fails the foreign key, so a stage
//     cannot be recorded against a run that is not there.

import (
	"context"
	"strings"
	"testing"
	"time"
)

func seedStageStateRun(t *testing.T, s *Store, runID string) {
	t.Helper()
	now := time.Now().UTC()
	if _, err := s.UpsertRun(context.Background(), Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run %s: %v", runID, err)
	}
}

func TestBOOP370_StageStateRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedStageStateRun(t, s, "boop-acme-boop-7-abc1234")

	// A macro stage: scope is empty.
	macro, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-abc1234", StageStateUpdate{
		Stage:  "handshake",
		Status: StageStatePassed,
	})
	if err != nil {
		t.Fatalf("upsert macro: %v", err)
	}
	if macro.Scope != "" || macro.Stage != "handshake" || macro.Status != StageStatePassed {
		t.Errorf("macro row wrong shape: %+v", macro)
	}
	if macro.UpdatedAt.IsZero() {
		t.Error("updated_at must be stamped by the server clock")
	}

	// A sub-stage: scope names the macro stage.
	sub, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-abc1234", StageStateUpdate{
		Scope:  "sniff",
		Stage:  "classify",
		Status: StageStatePassed,
	})
	if err != nil {
		t.Fatalf("upsert sub: %v", err)
	}
	if sub.Scope != "sniff" || sub.Stage != "classify" {
		t.Errorf("sub row wrong shape: %+v", sub)
	}

	// The two are separate rows: the macro stage and the sub-stage
	// with the same name do not collide.
	same, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-abc1234", StageStateUpdate{
		Scope:  "sniff",
		Stage:  "handshake",
		Status: StageStatePassed,
	})
	if err != nil {
		t.Fatalf("upsert scoped handshake: %v", err)
	}
	if same.Scope != "sniff" {
		t.Errorf("scoped row = %+v", same)
	}

	rows, err := s.ListRunStageState(ctx, "boop-acme-boop-7-abc1234")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3: %+v", len(rows), rows)
	}
}

func TestBOOP370_StageStateUpsertIsIdempotent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedStageStateRun(t, s, runID)

	for i := 0; i < 3; i++ {
		if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{
			Stage:  "fetch",
			Status: StageStatePassed,
		}); err != nil {
			t.Fatalf("upsert %d: %v", i, err)
		}
	}
	rows, err := s.ListRunStageState(ctx, runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1 (a re-post updates, never duplicates)", len(rows))
	}
}

func TestBOOP370_StageStateAttemptsAreKeptUnlessReported(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedStageStateRun(t, s, runID)

	attempts := 2
	if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{
		Stage:    "sniff",
		Status:   StageStatePassed,
		Attempts: &attempts,
	}); err != nil {
		t.Fatalf("upsert with attempts: %v", err)
	}
	got, err := s.GetRunStageState(ctx, runID, "", "sniff")
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got.Attempts != 2 {
		t.Fatalf("attempts = %d, want 2", got.Attempts)
	}

	// A write with no attempt count keeps the stored count: this is
	// the shape that stops a retry budget from being reset.
	if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{
		Stage:  "sniff",
		Status: StageStatePassed,
	}); err != nil {
		t.Fatalf("upsert without attempts: %v", err)
	}
	got, err = s.GetRunStageState(ctx, runID, "", "sniff")
	if err != nil {
		t.Fatalf("read again: %v", err)
	}
	if got.Attempts != 2 {
		t.Fatalf("attempts = %d, want 2 (a write without a count must keep it)", got.Attempts)
	}

	// A write that does report a count replaces it.
	attempts = 3
	if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{
		Stage:    "sniff",
		Status:   StageStatePassed,
		Attempts: &attempts,
	}); err != nil {
		t.Fatalf("upsert with a new count: %v", err)
	}
	got, err = s.GetRunStageState(ctx, runID, "", "sniff")
	if err != nil {
		t.Fatalf("read third: %v", err)
	}
	if got.Attempts != 3 {
		t.Fatalf("attempts = %d, want 3", got.Attempts)
	}
}

func TestBOOP370_StageStateRejectsBadInput(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedStageStateRun(t, s, runID)

	if _, err := s.UpsertRunStageState(ctx, "", StageStateUpdate{Stage: "fetch"}); err == nil {
		t.Error("empty run id must be rejected")
	}
	if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{Stage: ""}); err == nil {
		t.Error("empty stage must be rejected")
	}
	if _, err := s.UpsertRunStageState(ctx, runID, StageStateUpdate{
		Stage:  "fetch",
		Status: "maybe",
	}); err == nil {
		t.Error("an unknown status must be rejected")
	}
}

func TestBOOP370_StageStateNeedsTheRunRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// No run row: the foreign key must reject the write, so a stage
	// is never recorded against a run that is not there.
	_, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-missing", StageStateUpdate{
		Stage:  "fetch",
		Status: StageStatePassed,
	})
	if err == nil {
		t.Fatal("write against a missing run must fail")
	}
	if !strings.Contains(err.Error(), "run_stage_state_run_id_fkey") &&
		!strings.Contains(err.Error(), "foreign key") {
		t.Errorf("err = %v, want a foreign key violation", err)
	}
}

func TestBOOP368_CopyRunStageStateInheritsThePriorRunsRows(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedStageStateRun(t, s, "boop-acme-boop-7-abc1234")
	seedStageStateRun(t, s, "boop-acme-boop-7-def5678")

	// The prior run's state: a macro stage and a sub-stage.
	if _, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-abc1234", StageStateUpdate{
		Stage: "handshake", Status: StageStatePassed, Attempts: intPtr(1),
	}); err != nil {
		t.Fatalf("seed macro stage: %v", err)
	}
	if _, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-abc1234", StageStateUpdate{
		Scope: "sniff", Stage: "narrate", Status: StageStateRunning, Attempts: intPtr(2),
	}); err != nil {
		t.Fatalf("seed sub-stage: %v", err)
	}

	// The new run has a stale row of its own: the copy replaces the
	// target's state, it does not merge into it.
	if _, err := s.UpsertRunStageState(ctx, "boop-acme-boop-7-def5678", StageStateUpdate{
		Stage: "stale", Status: StageStateRunning, Attempts: intPtr(9),
	}); err != nil {
		t.Fatalf("seed stale row: %v", err)
	}

	copied, err := s.CopyRunStageState(ctx, "boop-acme-boop-7-abc1234", "boop-acme-boop-7-def5678")
	if err != nil {
		t.Fatalf("copy: %v", err)
	}
	if copied != 2 {
		t.Errorf("copied = %d, want 2", copied)
	}

	rows, err := s.ListRunStageState(ctx, "boop-acme-boop-7-def5678")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2 (the stale row is replaced, not merged)", len(rows))
	}
	byKey := map[string]RunStageState{}
	for _, row := range rows {
		byKey[row.Scope+"/"+row.Stage] = row
	}
	macro, ok := byKey["/handshake"]
	if !ok {
		t.Fatalf("the macro stage was not inherited: %+v", rows)
	}
	// The status comes across; the attempt count does not. The budget
	// is per stage and per run (the contract, clause C5), so the new
	// run starts with a fresh budget: a stage that spent its whole
	// budget in the prior run runs again in this one.
	if macro.Status != StageStatePassed || macro.Attempts != 0 {
		t.Errorf("macro stage = %q/%d, want %q/0", macro.Status, macro.Attempts, StageStatePassed)
	}
	sub, ok := byKey["sniff/narrate"]
	if !ok {
		t.Fatalf("the sub-stage was not inherited: %+v", rows)
	}
	if sub.Status != StageStateRunning || sub.Attempts != 0 {
		t.Errorf("sub-stage = %q/%d, want %q/0", sub.Status, sub.Attempts, StageStateRunning)
	}
	if _, ok := byKey["/stale"]; ok {
		t.Errorf("the stale row survived the copy: %+v", rows)
	}
}

// intPtr is the attempt count a write carries. The store's count is
// an int.
func intPtr(v int) *int { return &v }
