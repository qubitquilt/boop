package webhook

// BOOP-370: the durable workflow stage state endpoints.
//
// The bar:
//   - the POST needs the per-Job token, and a token minted for
//     another run does not work (the same gate every runner
//     endpoint uses);
//   - the POST accepts a macro stage (empty scope) and a sub-stage
//     (scope names the macro stage);
//   - a bad body is a 400, not a stored row;
//   - the GET returns the rows the POST wrote, and an empty list for
//     a run with no state;
//   - a POST for a run the receiver has not persisted yet is a 202,
//     so the runner retries on the next stage instead of losing the
//     state.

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

func newBOOP370Fixture(t *testing.T) (*httptest.Server, *store.Store) {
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
	mux.HandleFunc("POST /api/runs/{id}/stage-state", h.RecordStageState)
	mux.HandleFunc("GET /api/runs/{id}/stage-state", h.GetStageState)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func boop370Token(t *testing.T, runID string) string {
	t.Helper()
	tok, err := mintJobToken("test-job-token-secret", runID, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mint job token: %v", err)
	}
	return tok
}

func boop370Post(t *testing.T, srv *httptest.Server, runID, token string, body map[string]any) *http.Response {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+runID+"/stage-state", bytes.NewReader(b))
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	res.Body.Close()
	return res
}

func boop370Get(t *testing.T, srv *httptest.Server, runID, token string) (int, stageStateResponse) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+runID+"/stage-state", nil)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer res.Body.Close()
	var out stageStateResponse
	if res.StatusCode == http.StatusOK {
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
	}
	return res.StatusCode, out
}

func TestBOOP370_StageStatePostAndGet(t *testing.T) {
	srv, st := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed": []string{"handshake"},
		"sub":    map[string][]string{"sniff": {"classify"}},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	// The write is an upsert, not a replace: the second write adds
	// a stage and keeps the first one.
	res = boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed": []string{"handshake", "fetch"},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second status = %d, want 204", res.StatusCode)
	}

	code, body := boop370Get(t, srv, runID, boop370Token(t, runID))
	if code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", code)
	}
	if body.RunID != runID {
		t.Errorf("run_id = %q", body.RunID)
	}
	if len(body.State) != 3 {
		t.Fatalf("state rows = %d, want 3: %+v", len(body.State), body.State)
	}
	byKey := map[string]store.RunStageState{}
	for _, s := range body.State {
		byKey[s.Scope+"/"+s.Stage] = s
	}
	if byKey["/handshake"].Status != store.StageStatePassed {
		t.Errorf("macro row = %+v", byKey["/handshake"])
	}
	if byKey["/fetch"].Status != store.StageStatePassed {
		t.Errorf("second macro row = %+v", byKey["/fetch"])
	}
	if byKey["sniff/classify"].Status != store.StageStatePassed {
		t.Errorf("sub row = %+v", byKey["sniff/classify"])
	}

	// The store agrees with the response.
	rows, err := st.ListRunStageState(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("stored rows = %d, want 3", len(rows))
	}
}

func TestBOOP370_StageStateCarriesAttemptCounts(t *testing.T) {
	srv, _ := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed":   []string{"sniff"},
		"attempts": map[string]int{"sniff": 2, "sniff/classify": 1},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	_, body := boop370Get(t, srv, runID, boop370Token(t, runID))
	byKey := map[string]store.RunStageState{}
	for _, s := range body.State {
		byKey[s.Scope+"/"+s.Stage] = s
	}
	if byKey["/sniff"].Attempts != 2 {
		t.Errorf("macro attempts = %d, want 2", byKey["/sniff"].Attempts)
	}

	// A write that does not report a count keeps the stored one.
	res = boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed": []string{"sniff"},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second status = %d, want 204", res.StatusCode)
	}
	_, body = boop370Get(t, srv, runID, boop370Token(t, runID))
	for _, s := range body.State {
		if s.Stage == "sniff" && s.Attempts != 2 {
			t.Errorf("attempts = %d, want 2 (a write without a count must keep it)", s.Attempts)
		}
	}
}

func TestBOOP370_StageStateGetOnAFreshRunIsEmptyNotAnError(t *testing.T) {
	srv, _ := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	code, body := boop370Get(t, srv, runID, boop370Token(t, runID))
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	if len(body.State) != 0 {
		t.Errorf("state = %+v, want empty", body.State)
	}
	if body.State == nil {
		t.Error("state must be an empty list, never null — the runner reads it as JSON")
	}
}

func TestBOOP370_StageStateNeedsTheJobToken(t *testing.T) {
	srv, _ := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	res := boop370Post(t, srv, runID, "", map[string]any{"passed": []string{"handshake"}})
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("POST without a token = %d, want 401", res.StatusCode)
	}

	// A token minted for another run must not work.
	res = boop370Post(t, srv, runID, boop370Token(t, "boop-other-boop-7-abc1234"), map[string]any{
		"passed": []string{"handshake"},
	})
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("POST with another run's token = %d, want 401", res.StatusCode)
	}

	code, _ := boop370Get(t, srv, runID, "")
	if code != http.StatusUnauthorized {
		t.Fatalf("GET without a token = %d, want 401", code)
	}
}

func TestBOOP370_StageStateRejectsBadBodies(t *testing.T) {
	srv, _ := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"
	token := boop370Token(t, runID)

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+runID+"/stage-state", bytes.NewReader([]byte("not json")))
	req.Header.Set("X-BOOP-Runner-Token", token)
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Errorf("malformed body = %d, want 400", res.StatusCode)
	}
}

func TestBOOP370_StageStatePostForAnUnpersistedRunIsAccepted(t *testing.T) {
	srv, _ := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-notyet"

	// The receiver writes the run row before the Job starts
	// (QUB-101), so this only fires when the runner outran the
	// receiver. 202 tells the runner to retry on the next stage.
	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed": []string{"handshake"},
	})
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", res.StatusCode)
	}
}

func TestBOOP370_StageStateStoresAnInFlightStage(t *testing.T) {
	srv, st := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A stage that is still running carries its attempt count. The
	// count belongs to a stage that has not passed yet, and dropping
	// it would reset the budget the count exists to protect.
	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed":   []string{"handshake"},
		"attempts": map[string]int{"sniff": 2, "sniff/classify": 1},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	_, body := boop370Get(t, srv, runID, boop370Token(t, runID))
	byKey := map[string]store.RunStageState{}
	for _, s := range body.State {
		byKey[s.Scope+"/"+s.Stage] = s
	}
	if byKey["/sniff"].Attempts != 2 {
		t.Errorf("in-flight macro attempts = %d, want 2", byKey["/sniff"].Attempts)
	}
	if byKey["/sniff"].Status != store.StageStateRunning {
		t.Errorf("in-flight macro status = %q, want %q", byKey["/sniff"].Status, store.StageStateRunning)
	}
	if byKey["sniff/classify"].Attempts != 1 {
		t.Errorf("in-flight sub attempts = %d, want 1", byKey["sniff/classify"].Attempts)
	}
	// The passed stage stays passed.
	if byKey["/handshake"].Status != store.StageStatePassed {
		t.Errorf("passed stage status = %q, want %q", byKey["/handshake"].Status, store.StageStatePassed)
	}

	// The store agrees.
	rows, err := st.ListRunStageState(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
}

func TestBOOP370_StageStateKeepsTheTerminalOutcome(t *testing.T) {
	srv, st := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A stage that is in flight: a count with no stage in the passed
	// list. The row says "running".
	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"attempts": map[string]int{"sniff": 2},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	// The stage passes. The row says "passed" and keeps the count.
	res = boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"passed":   []string{"sniff"},
		"attempts": map[string]int{"sniff": 2},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStageState(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != store.StageStatePassed {
		t.Errorf("status = %q, want %q", rows[0].Status, store.StageStatePassed)
	}
	if rows[0].Attempts != 2 {
		t.Errorf("attempts = %d, want 2 (the count survives the outcome)", rows[0].Attempts)
	}
}

func TestBOOP370_StageStateKeepsAFailedOutcome(t *testing.T) {
	srv, st := newBOOP370Fixture(t)
	const runID = "boop-acme-boop-7-abc1234"

	// A stage that failed, with the count it spent.
	three := 3
	if _, err := st.UpsertRunStageState(context.Background(), runID, store.StageStateUpdate{
		Stage:    "sniff",
		Status:   store.StageStateFailed,
		Attempts: &three,
	}); err != nil {
		t.Fatalf("seed a failed stage: %v", err)
	}

	// A later write that only reports an attempt count must not flip
	// the failure back to "running": the stage failed, and the next
	// attempt starting does not make that go away.
	res := boop370Post(t, srv, runID, boop370Token(t, runID), map[string]any{
		"attempts": map[string]int{"sniff": 4},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}

	rows, err := st.ListRunStageState(context.Background(), runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Status != store.StageStateFailed {
		t.Errorf("status = %q, want %q", rows[0].Status, store.StageStateFailed)
	}
	if rows[0].Attempts != 4 {
		t.Errorf("attempts = %d, want 4", rows[0].Attempts)
	}
}
