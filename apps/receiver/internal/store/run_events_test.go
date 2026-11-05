package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func runEventTestInput(id, status string) RunEventInput {
	return RunEventInput{EventID: id, SpanID: "span-1", Kind: "stage", Status: status, Scope: "review", Stage: "gather", Name: "gather"}
}

func TestRunEventsStore(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	_, err := s.UpsertRun(ctx, Run{ID: "events-run", Owner: "acme", Repo: "repo", PRNumber: 1, CommitSHA: "abc1234", Status: StatusRunning, StartedAt: time.Now().UTC()})
	if err != nil {
		t.Fatal(err)
	}
	first, second := runEventTestInput("event-1", "running"), runEventTestInput("event-2", "passed")
	parent, model, artifactKind, filename := "parent", "vendor/model", "response", "result.json"
	input, output, duration := int64(10), int64(5), int64(50)
	cost := 0.12
	second.ParentSpanID, second.Model = &parent, &model
	second.InputTokens, second.OutputTokens, second.DurationMS, second.CostUSD = &input, &output, &duration, &cost
	second.ArtifactKind, second.ArtifactFilename = &artifactKind, &filename
	if err := s.AppendRunEvents(ctx, "events-run", []RunEventInput{first, second}); err != nil {
		t.Fatal(err)
	}
	if err := s.AppendRunEvents(ctx, "events-run", []RunEventInput{first, second}); err != nil {
		t.Fatal(err)
	}
	// Conflict must roll back the new event preceding it in the batch.
	conflict := first
	conflict.Status = "failed"
	if err := s.AppendRunEvents(ctx, "events-run", []RunEventInput{runEventTestInput("event-3", "failed"), conflict}); !errors.Is(err, ErrRunEventConflict) {
		t.Fatalf("conflict = %v", err)
	}
	page, err := s.ListRunEvents(ctx, "events-run", 0, 1)
	if err != nil || len(page.Events) != 1 || page.Events[0].Sequence != 1 || page.Events[0].EventID != "event-1" || page.NextCursor != 1 || !page.HasMore {
		t.Fatalf("first page = %+v, %v", page, err)
	}
	page, err = s.ListRunEvents(ctx, "events-run", page.NextCursor, 1)
	if err != nil || len(page.Events) != 1 || page.Events[0].EventID != "event-2" || page.Events[0].Sequence != 2 || page.HasMore || page.Events[0].RecordedAt.IsZero() {
		t.Fatalf("second page = %+v, %v", page, err)
	}
	page, err = s.ListRunEvents(ctx, "events-run", page.NextCursor, 1)
	if err != nil || page.Events == nil || len(page.Events) != 0 || page.NextCursor != 2 || page.HasMore {
		t.Fatalf("empty page = %+v, %v", page, err)
	}
	if err := s.AppendRunEvents(ctx, "missing", []RunEventInput{first}); !errors.Is(err, ErrUnknownRun) {
		t.Fatalf("missing append = %v", err)
	}
	if _, err := s.ListRunEvents(ctx, "missing", 0, 1); !errors.Is(err, ErrUnknownRun) {
		t.Fatalf("missing read = %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM runs WHERE id = $1`, "events-run"); err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM run_events WHERE run_id = $1`, "events-run").Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("cascade remaining = %d, %v", remaining, err)
	}
}

func TestRunEventsConcurrentOrdering(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	_, err := s.UpsertRun(ctx, Run{ID: "events-concurrent", Owner: "acme", Repo: "repo", PRNumber: 1, CommitSHA: "abc1234", Status: StatusRunning, StartedAt: time.Now().UTC()})
	if err != nil {
		t.Fatal(err)
	}
	// Hold the same run-row lock as the appender while an event is
	// uncommitted. A second writer may not make a later cursor visible.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var id string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1 FOR UPDATE`, "events-concurrent").Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO run_events (run_id, sequence, event_id, span_id, kind, status, scope, stage, name) VALUES ($1, 1, 'first', 'span', 'stage', 'running', 'review', 'gather', 'gather')`, id); err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() { result <- s.AppendRunEvents(ctx, id, []RunEventInput{runEventTestInput("second", "passed")}) }()
	page, err := s.ListRunEvents(ctx, id, 0, 1)
	if err != nil || len(page.Events) != 0 || page.NextCursor != 0 {
		t.Fatalf("uncommitted page = %+v, %v", page, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	for i := int64(1); i <= 2; i++ {
		page, err = s.ListRunEvents(ctx, id, i-1, 1)
		if err != nil || len(page.Events) != 1 || page.Events[0].Sequence != i {
			t.Fatalf("page %d = %+v, %v", i, page, err)
		}
	}
}
