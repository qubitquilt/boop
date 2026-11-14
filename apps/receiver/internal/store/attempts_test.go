package store

// #1005: immutable review attempts and the append-only stage events their
// projection is derived from.
//
// The bar:
//   - a run with no attempt gets attempt 1;
//   - a running attempt is resumed only when the digests match;
//   - a changed digest records digest_mismatch, is terminal, and no
//     further attempt is appended for that pod;
//   - a terminal attempt is followed by the next attempt;
//   - the input digest is bound at the freeze boundary and verified
//     afterwards;
//   - the status vocabulary's transitions are enforced;
//   - run_stage_state is the projection of run_stage_events: a terminal
//     outcome is never erased and the attempt count never regresses;
//   - one unchanged repeated write appends no event.

import (
	"context"
	"errors"
	"testing"
	"time"
)

const (
	testConfigDigest = "1111111111111111111111111111111111111111111111111111111111111111"
	testInputDigest  = "2222222222222222222222222222222222222222222222222222222222222222"
	testOtherInput   = "3333333333333333333333333333333333333333333333333333333333333333"
)

func seedAttemptRun(t *testing.T, s *Store, runID string) {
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

func attemptDigests(input, configuration, code string) AttemptDigests {
	return AttemptDigests{InputDigest: input, ConfigurationDigest: configuration, CodeDigest: code}
}

func TestBOOP1005_AcquireCreatesTheFirstAttempt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	row, resumed, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234"))
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if resumed {
		t.Error("a new attempt is not a resume")
	}
	if row.Attempt != 1 || row.Status != RunAttemptRunning {
		t.Errorf("row = %+v, want attempt 1 running", row)
	}
	if row.InputDigest != "" {
		t.Errorf("input_digest = %q, want empty until the freeze boundary", row.InputDigest)
	}
	if row.FinishedAt != nil {
		t.Errorf("a running attempt must not carry finished_at: %v", row.FinishedAt)
	}
}

func TestBOOP1005_NewAttemptResetsProjectionButPreservesPriorEvents(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	one := 1
	if err := s.UpsertRunStageStatesForAttempt(ctx, runID, 1, []StageStateUpdate{{
		Stage: "handshake", Status: StageStatePassed, Attempts: &one,
	}}); err != nil {
		t.Fatalf("attempt 1 state: %v", err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptFailed); err != nil {
		t.Fatalf("finish attempt 1: %v", err)
	}
	if _, resumed, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil || resumed {
		t.Fatalf("attempt 2 acquire = resumed %v, err %v", resumed, err)
	}
	rows, err := s.ListRunStageState(ctx, runID)
	if err != nil {
		t.Fatalf("projection: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("new attempt inherited %d projected stages, want empty: %+v", len(rows), rows)
	}
	events, err := s.ListRunStageEvents(ctx, runID)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	if len(events) != 1 || events[0].Attempt != 1 {
		t.Fatalf("prior events = %+v, want the immutable attempt 1 event", events)
	}
	zero := 0
	if err := s.UpsertRunStageStatesForAttempt(ctx, runID, 2, []StageStateUpdate{{
		Stage: "handshake", Status: StageStateRunning, Attempts: &zero,
	}}); err != nil {
		t.Fatalf("attempt 2 state: %v", err)
	}
	events, err = s.ListRunStageEvents(ctx, runID)
	if err != nil {
		t.Fatalf("events after attempt 2: %v", err)
	}
	if len(events) != 2 || events[0].Attempt != 1 || events[1].Attempt != 2 {
		t.Fatalf("events = %+v, want separate immutable events for attempts 1 and 2", events)
	}
}

func TestBOOP1005_ResumesTheRunningAttemptWithMatchingDigests(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("first acquire: %v", err)
	}

	// A second pod for the same execution: same configuration and code.
	row, resumed, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234"))
	if err != nil {
		t.Fatalf("second acquire: %v", err)
	}
	if !resumed {
		t.Error("the running attempt must be resumed, not duplicated")
	}
	if row.Attempt != 1 {
		t.Errorf("attempt = %d, want the same attempt 1", row.Attempt)
	}
	list, err := s.ListRunAttempts(ctx, runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("attempts = %d, want 1", len(list))
	}
}

func TestBOOP1005_ChangedDigestRecordsDigestMismatchAndStops(t *testing.T) {
	cases := []struct {
		name string
		next AttemptDigests
	}{
		{"code", attemptDigests("", testConfigDigest, "def5678")},
		{"configuration", attemptDigests("", "4444444444444444444444444444444444444444444444444444444444444444", "abc1234")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			const runID = "boop-acme-boop-7-abc1234"
			seedAttemptRun(t, s, runID)

			if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
				t.Fatalf("first acquire: %v", err)
			}
			row, _, err := s.AcquireRunAttempt(ctx, runID, tc.next)
			if !errors.Is(err, ErrAttemptDigestMismatch) {
				t.Fatalf("err = %v, want ErrAttemptDigestMismatch", err)
			}
			if row.Status != RunAttemptDigestMismatch {
				t.Errorf("status = %q, want %q", row.Status, RunAttemptDigestMismatch)
			}
			if row.FinishedAt == nil {
				t.Error("a refused attempt must be finished")
			}
			// The refusal does not append a second attempt: this pod
			// executes no further stage, and the next pod starts a new
			// attempt only after this one is terminal.
			list, err := s.ListRunAttempts(ctx, runID)
			if err != nil {
				t.Fatalf("list: %v", err)
			}
			if len(list) != 1 {
				t.Fatalf("attempts = %d, want 1", len(list))
			}
			// A terminal attempt is never reopened.
			if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
				t.Fatalf("acquire after mismatch: %v", err)
			}
			list, err = s.ListRunAttempts(ctx, runID)
			if err != nil {
				t.Fatalf("list again: %v", err)
			}
			if len(list) != 2 || list[0].Status != RunAttemptDigestMismatch || list[1].Attempt != 2 {
				t.Fatalf("attempts = %+v, want the refusal preserved and attempt 2 appended", list)
			}
		})
	}
}

func TestBOOP1005_RestartAfterFreezeComparesInputDigest(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	row, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testOtherInput, testConfigDigest, "abc1234"))
	if !errors.Is(err, ErrAttemptDigestMismatch) {
		t.Fatalf("err = %v, want ErrAttemptDigestMismatch", err)
	}
	if row.Status != RunAttemptDigestMismatch {
		t.Errorf("status = %q, want digest_mismatch", row.Status)
	}
}

func TestBOOP1005_BindsAndVerifiesTheInputDigestAtTheFreezeBoundary(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	// The freeze boundary resolves the inputs and binds them.
	row, resumed, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234"))
	if err != nil {
		t.Fatalf("bind acquire: %v", err)
	}
	if row.InputDigest != testInputDigest {
		t.Errorf("input_digest = %q, want %q", row.InputDigest, testInputDigest)
	}
	if !resumed {
		t.Error("binding the input digest resumes the same attempt")
	}
	// Binding the same digest again is idempotent.
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("rebind: %v", err)
	}
	// A different input digest at the freeze boundary is a mismatch.
	row, _, err = s.AcquireRunAttempt(ctx, runID, attemptDigests(testOtherInput, testConfigDigest, "abc1234"))
	if !errors.Is(err, ErrAttemptDigestMismatch) {
		t.Fatalf("err = %v, want ErrAttemptDigestMismatch", err)
	}
	if row.Status != RunAttemptDigestMismatch {
		t.Errorf("status = %q, want %q", row.Status, RunAttemptDigestMismatch)
	}
}

func TestBOOP1005_AttemptStatusTransitionsAreExplicit(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	row, err := s.TransitionRunAttempt(ctx, runID, 1, RunAttemptPassed)
	if err != nil {
		t.Fatalf("transition: %v", err)
	}
	if row.Status != RunAttemptPassed || row.FinishedAt == nil {
		t.Errorf("row = %+v, want passed and finished", row)
	}
	// Repeating the terminal status is idempotent.
	if _, err := s.TransitionRunAttempt(ctx, runID, 1, RunAttemptPassed); err != nil {
		t.Fatalf("idempotent terminal repeat: %v", err)
	}
	// A terminal attempt never moves again.
	if _, err := s.TransitionRunAttempt(ctx, runID, 1, RunAttemptRunning); !errors.Is(err, ErrAttemptTransition) {
		t.Errorf("terminal -> running: err = %v, want ErrAttemptTransition", err)
	}
	if _, err := s.TransitionRunAttempt(ctx, runID, 1, RunAttemptFailed); !errors.Is(err, ErrAttemptTransition) {
		t.Errorf("passed -> failed: err = %v, want ErrAttemptTransition", err)
	}
	if _, err := s.TransitionRunAttempt(ctx, runID, 2, RunAttemptFailed); !errors.Is(err, ErrUnknownRunAttempt) {
		t.Errorf("unknown attempt: err = %v, want ErrUnknownRunAttempt", err)
	}
	if _, err := s.TransitionRunAttempt(ctx, runID, 1, "maybe"); err == nil {
		t.Error("an unknown status must be rejected")
	}
}

func TestBOOP1005_FinishLatestRunAttemptFinishesOnlyARunningAttempt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
		t.Fatalf("finish: %v", err)
	}
	row, err := s.GetRunAttempt(ctx, runID, 1)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if row.Status != RunAttemptPassed {
		t.Errorf("status = %q, want passed", row.Status)
	}
	// A second finish is a no-op: the attempt is terminal.
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptFailed); err != nil {
		t.Fatalf("second finish: %v", err)
	}
	row, err = s.GetRunAttempt(ctx, runID, 1)
	if err != nil {
		t.Fatalf("get again: %v", err)
	}
	if row.Status != RunAttemptPassed {
		t.Errorf("status = %q, want the terminal outcome preserved", row.Status)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, "running"); err == nil {
		t.Error("finishing with a non-terminal status must be rejected")
	}
}

func TestBOOP1005_AcquireRejectsBadInput(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, "", attemptDigests("", testConfigDigest, "abc1234")); err == nil {
		t.Error("empty run id must be rejected")
	}
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", "short", "abc1234")); err == nil {
		t.Error("a non-digest configuration digest must be rejected")
	}
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "")); err == nil {
		t.Error("an empty code digest must be rejected")
	}
	if _, _, err := s.AcquireRunAttempt(ctx, "boop-acme-boop-7-missing", attemptDigests("", testConfigDigest, "abc1234")); !errors.Is(err, ErrUnknownRun) {
		t.Errorf("missing run: err = %v, want ErrUnknownRun", err)
	}
}

func TestBOOP1005_RestartBeforeFreezeBindsAndComparesInputDigest(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("bind input: %v", err)
	}
	row, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testOtherInput, testConfigDigest, "abc1234"))
	if !errors.Is(err, ErrAttemptDigestMismatch) {
		t.Fatalf("err = %v, want ErrAttemptDigestMismatch", err)
	}
	if row.Status != RunAttemptDigestMismatch {
		t.Errorf("status = %q, want digest_mismatch", row.Status)
	}
}

func TestBOOP1005_StageStateIsTheProjectionOfStageEvents(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	two, one := 2, 1
	// A sub-stage in flight, a macro stage passed.
	if err := s.UpsertRunStageStatesForAttempt(ctx, runID, 1, []StageStateUpdate{
		{Stage: "handshake", Status: StageStatePassed},
		{Scope: "sniff", Stage: "classify", Status: StageStateRunning, Attempts: &two},
	}); err != nil {
		t.Fatalf("write state: %v", err)
	}
	// The terminal outcome holds while the stage's count still moves.
	if err := s.UpsertRunStageStatesForAttempt(ctx, runID, 1, []StageStateUpdate{
		{Stage: "handshake", Status: StageStateRunning, Attempts: &one},
		{Scope: "sniff", Stage: "classify", Status: StageStatePassed, Attempts: &two},
	}); err != nil {
		t.Fatalf("second write: %v", err)
	}

	rows, err := s.ListRunStageState(ctx, runID)
	if err != nil {
		t.Fatalf("list state: %v", err)
	}
	byKey := map[string]RunStageState{}
	for _, row := range rows {
		byKey[row.Scope+"/"+row.Stage] = row
	}
	if byKey["/handshake"].Status != StageStatePassed {
		t.Errorf("handshake = %+v, want the terminal outcome preserved", byKey["/handshake"])
	}
	if byKey["/handshake"].Attempts != 1 {
		t.Errorf("handshake attempts = %d, want 1 (the count never regresses)", byKey["/handshake"].Attempts)
	}
	if byKey["sniff/classify"].Status != StageStatePassed {
		t.Errorf("classify = %+v, want passed", byKey["sniff/classify"])
	}

	// The projection is derived from the event stream, not asserted beside
	// it: folding the events reproduces the rows.
	projected, err := s.ProjectRunStageState(ctx, runID)
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	if len(projected) != len(rows) {
		t.Fatalf("projected %d rows, stored %d", len(projected), len(rows))
	}
	for i := range rows {
		if projected[i].Scope != rows[i].Scope || projected[i].Stage != rows[i].Stage ||
			projected[i].Status != rows[i].Status || projected[i].Attempts != rows[i].Attempts {
			t.Errorf("projected[%d] = %+v, stored %+v", i, projected[i], rows[i])
		}
	}

	events, err := s.ListRunStageEvents(ctx, runID)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	if len(events) == 0 {
		t.Fatal("no stage events were appended")
	}
	if events[0].Attempt != 1 {
		t.Errorf("event attempt = %d, want the attempt that produced it", events[0].Attempt)
	}
	// An unchanged repeated write appends nothing.
	before := len(events)
	if err := s.UpsertRunStageStatesForAttempt(ctx, runID, 1, []StageStateUpdate{
		{Stage: "handshake", Status: StageStatePassed, Attempts: &one},
	}); err != nil {
		t.Fatalf("repeat write: %v", err)
	}
	events, err = s.ListRunStageEvents(ctx, runID)
	if err != nil {
		t.Fatalf("events again: %v", err)
	}
	if len(events) != before {
		t.Errorf("events = %d, want %d (an unchanged write must not grow the stream)", len(events), before)
	}
}

func TestBOOP1005_AppendRunStageEventsIsIdempotentByEventID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	two := 2
	batch := []StageEventInput{
		{EventID: "event-1", Stage: "handshake", Status: StageEventPassed, Attempts: &two},
	}
	if err := s.AppendRunStageEvents(ctx, runID, 1, batch); err != nil {
		t.Fatalf("append: %v", err)
	}
	if err := s.AppendRunStageEvents(ctx, runID, 1, batch); err != nil {
		t.Fatalf("re-append: %v", err)
	}
	events, err := s.ListRunStageEvents(ctx, runID)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1 (a retried batch is idempotent)", len(events))
	}
	if events[0].Attempts != 2 {
		t.Errorf("attempts = %d, want 2", events[0].Attempts)
	}
	if err := s.AppendRunStageEvents(ctx, "boop-acme-boop-7-missing", 1, batch); !errors.Is(err, ErrUnknownRun) {
		t.Errorf("missing run: err = %v, want ErrUnknownRun", err)
	}
	if err := s.AppendRunStageEvents(ctx, runID, 0, []StageEventInput{{Stage: "x", Status: "maybe"}}); err == nil {
		t.Error("an unknown event status must be rejected")
	}
}
