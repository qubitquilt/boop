package webhook

// BOOP-372: the stage as an observable entity.
//
// The bar:
//   - the stage row carries the stage's scope, its outcome, and the
//     attempt count it spent;
//   - an artifact links to the stage that produced it, so the stage's
//     artifacts can be read on their own and as part of the run;
//   - a lens row carries the stage it belongs to, so the spend can be
//     read per stage and not only per run.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newBOOP372Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-7-abc1234", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/runs/{id}/stages", h.RecordStage)
	mux.HandleFunc("POST /api/runs/{id}/artifacts/index", h.IndexArtifact)
	mux.HandleFunc("POST /api/runs/{id}/lens_telemetry", h.RecordLensTelemetry)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func boop372Post(t *testing.T, srv *httptest.Server, runID, path string, body map[string]any) *http.Response {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+runID+path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-BOOP-Runner-Token", boop370Token(t, runID))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	res.Body.Close()
	return res
}

func TestBOOP372_StageRowCarriesTheOutcome(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "passed", "attempts": 2,
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	row := rows[0]
	if row.Scope != "sniff" || row.Stage != "narrate" {
		t.Errorf("row = %+v, want scope sniff / stage narrate", row)
	}
	if row.Status != "passed" {
		t.Errorf("status = %q, want %q", row.Status, store.StageStatePassed)
	}
	if row.Attempts != 2 {
		t.Errorf("attempts = %d, want 2", row.Attempts)
	}
}

func TestBOOP372_StageRowAttemptCountOnlyGrows(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "passed", "attempts": 2,
	})
	// A later post that reports no attempt count keeps the stored
	// one: the attempt count is a budget, and a budget a later write
	// can lower is not a budget.
	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "running",
	})

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	// A terminal outcome is never erased by a later "running".
	if rows[0].Status != "passed" {
		t.Errorf("status = %q, want %q (a terminal outcome survives a later attempt)", rows[0].Status, "passed")
	}
	if rows[0].Attempts != 2 {
		t.Errorf("attempts = %d, want 2 (the attempt count only grows)", rows[0].Attempts)
	}
}

func TestBOOP372_StageRowRejectsAnUnknownStatus(t *testing.T) {
	srv, _ := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A status outside the vocabulary is a bad request, not a store
	// failure: the CHECK constraint would reject it with a 500 and
	// the runner would retry a write that can never land.
	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "finished",
	})
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", res.StatusCode)
	}
}

func TestBOOP372_SubStageRowCarriesItsScope(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "passed",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Scope != "sniff" {
		t.Errorf("scope = %q, want %q", rows[0].Scope, "sniff")
	}
}

func TestBOOP372_ArtifactLinksToItsStage(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop372Post(t, srv, runID, "/artifacts/index", map[string]any{
		"kind": "prompt", "key": "boop-acme-boop-7-abc1234/prompt/narrate-1.json",
		"size_bytes": 12, "sha256": "abc", "stage": "narrate", "scope": "sniff",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	links, err := st.ListRunStageArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(links) != 1 {
		t.Fatalf("links = %d, want 1", len(links))
	}
	if links[0].Stage != "narrate" || links[0].Scope != "sniff" {
		t.Errorf("link = %+v, want scope sniff / stage narrate", links[0])
	}
	if links[0].Kind != "prompt" {
		t.Errorf("kind = %q, want %q", links[0].Kind, "prompt")
	}

	// The artifact row itself is still there: the link is an index
	// into it, not a replacement.
	artifacts, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(artifacts) != 1 {
		t.Fatalf("artifacts = %d, want 1", len(artifacts))
	}
}

func TestBOOP372_LensRowCarriesItsStage(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop372Post(t, srv, runID, "/lens_telemetry", map[string]any{
		"lenses": []map[string]any{
			{"lens": "expert:regression-hunter", "stage": "dispatch", "cost_usd": 0.5, "input_tokens": 10},
			{"lens": "narrator", "cost_usd": 0.25, "input_tokens": 5},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListLensTelemetry(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(rows))
	}
	byLens := map[string]store.LensTelemetry{}
	for _, r := range rows {
		byLens[r.Lens] = r
	}
	if byLens["expert:regression-hunter"].Stage != "dispatch" {
		t.Errorf("dispatch stage = %q", byLens["expert:regression-hunter"].Stage)
	}
	// A row with no stage belongs to the run as a whole.
	if byLens["narrator"].Stage != "" {
		t.Errorf("narrator stage = %q, want empty", byLens["narrator"].Stage)
	}
}

func TestBOOP372_StageRowKeepsAFailedOutcome(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A stage that failed.
	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "failed", "attempts": 3,
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	// A later "running" post must not flip the failure back: the
	// stage failed, and the next attempt starting does not make that
	// go away. The durable stage state has the same rule, and the
	// two must agree.
	res = boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "running", "attempts": 4,
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != "failed" {
		t.Errorf("status = %q, want %q", rows[0].Status, "failed")
	}
	if rows[0].Attempts != 4 {
		t.Errorf("attempts = %d, want 4", rows[0].Attempts)
	}
}

func TestBOOP372_StageRowStoresANonTerminalOutcome(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// The vocabulary names a "running" and a "retrying" outcome, so
	// a non-terminal outcome has to be storable: it replaces the
	// non-terminal one before it and never a terminal one.
	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "running",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}
	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "retrying",
	})

	// The row is read back here: a non-terminal outcome has to
	// replace the non-terminal one before it, or the vocabulary
	// names a value nothing can store.
	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != "retrying" {
		t.Errorf("status = %q, want %q", rows[0].Status, "retrying")
	}

	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "passed",
	})
	// A later non-terminal post does not erase the terminal one.
	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "running",
	})

	rows, err = st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list again: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != "passed" {
		t.Errorf("status = %q, want %q", rows[0].Status, "passed")
	}
}

func TestBOOP372_StageRowKeepsItsStatusWhenTheRunnerSaysNothing(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// The stage passes.
	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "status": "passed", "attempts": 1,
	})
	// A post with no status carries no outcome: the runner has not
	// reported one. It must not erase what the last post said.
	boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "attempts": 2,
	})

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != "passed" {
		t.Errorf("status = %q, want %q (a post with no outcome leaves the stored one alone)", rows[0].Status, "passed")
	}
}

func TestBOOP372_TerminalOutcomeReplacesTheEarlierTerminalOne(t *testing.T) {
	srv, st := newBOOP372Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A stage that passed and then failed.
	res := boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "passed",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}
	res = boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "narrate", "scope": "sniff", "status": "failed",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second status = %d, want 204", res.StatusCode)
	}

	// A stage that failed and then passed — the other direction.
	res = boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "summarize", "scope": "sniff", "status": "failed",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("third status = %d, want 204", res.StatusCode)
	}
	res = boop372Post(t, srv, runID, "/stages", map[string]any{
		"stage": "summarize", "scope": "sniff", "status": "passed",
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("fourth status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStages(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(rows))
	}
	got := map[string]string{}
	for _, row := range rows {
		got[row.Stage] = row.Status
	}
	if got["narrate"] != "failed" {
		t.Errorf("narrate status = %q, want %q (a later terminal outcome replaces the earlier one)", got["narrate"], "failed")
	}
	if got["summarize"] != "passed" {
		t.Errorf("summarize status = %q, want %q (a later terminal outcome replaces the earlier one)", got["summarize"], "passed")
	}
}
