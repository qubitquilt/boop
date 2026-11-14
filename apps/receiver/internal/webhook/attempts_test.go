package webhook

// #1005: the immutable review attempt endpoints.
//
// The bar:
//   - acquisition is per-Job-token gated;
//   - a second acquisition of the same digests resumes attempt 1;
//   - a changed digest is a 409 with the changed digests named, and the
//     stored attempt is digest_mismatch;
//   - a run the receiver has not persisted is a 202, so the runner retries;
//   - the status route applies the explicit transition and refuses one the
//     state machine does not allow;
//   - the stage-state write tags the append-only event with the attempt.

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

const (
	attemptConfigDigest = "1111111111111111111111111111111111111111111111111111111111111111"
	attemptInputDigest  = "2222222222222222222222222222222222222222222222222222222222222222"
	attemptRunID        = "boop-acme-boop-7-abc1234"
)

func newAttemptFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: attemptRunID, Owner: "acme", Repo: "boop", PRNumber: 7,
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
	mux.HandleFunc("POST /api/runs/{id}/attempts", h.AcquireRunAttempt)
	mux.HandleFunc("POST /api/runs/{id}/attempts/{attempt}/status", h.UpdateRunAttemptStatus)
	mux.HandleFunc("POST /api/runs/{id}/stage-state", h.RecordStageState)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func attemptToken(t *testing.T, runID string) string {
	t.Helper()
	tok, err := mintJobToken("test-job-token-secret", runID, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mint job token: %v", err)
	}
	return tok
}

func postAttempt(t *testing.T, srv *httptest.Server, runID, token string, body map[string]any) (int, attemptResponse) {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+runID+"/attempts", bytes.NewReader(b))
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST attempts: %v", err)
	}
	defer res.Body.Close()
	var out attemptResponse
	if res.StatusCode == http.StatusOK || res.StatusCode == http.StatusConflict {
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatalf("decode: %v", err)
		}
	}
	return res.StatusCode, out
}

func TestBOOP1005_AcquireResumesAndRefuses(t *testing.T) {
	srv, st := newAttemptFixture(t)
	token := attemptToken(t, attemptRunID)

	code, body := postAttempt(t, srv, attemptRunID, token, map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	})
	if code != http.StatusOK {
		t.Fatalf("first acquire = %d, want 200", code)
	}
	if body.Attempt != 1 || body.Status != store.RunAttemptRunning || body.Resumed {
		t.Fatalf("first acquire = %+v, want attempt 1 running, not resumed", body)
	}

	// The same digests resume the same attempt.
	code, body = postAttempt(t, srv, attemptRunID, token, map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	})
	if code != http.StatusOK || !body.Resumed || body.Attempt != 1 {
		t.Fatalf("resume = %d %+v, want 200 resumed attempt 1", code, body)
	}

	// The freeze boundary binds the input digest.
	code, body = postAttempt(t, srv, attemptRunID, token, map[string]any{
		"input_digest":         attemptInputDigest,
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	})
	if code != http.StatusOK || body.InputDigest != attemptInputDigest || !body.Resumed {
		t.Fatalf("bind = %d %+v, want the input digest bound on attempt 1", code, body)
	}

	// A changed code digest is recorded and refused.
	code, body = postAttempt(t, srv, attemptRunID, token, map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "def5678",
	})
	if code != http.StatusConflict {
		t.Fatalf("mismatch = %d, want 409", code)
	}
	if body.Status != store.RunAttemptDigestMismatch {
		t.Errorf("status = %q, want %q", body.Status, store.RunAttemptDigestMismatch)
	}
	if len(body.Mismatch) != 1 || body.Mismatch[0] != "code" {
		t.Errorf("mismatch = %v, want [code]", body.Mismatch)
	}
	row, err := st.GetRunAttempt(context.Background(), attemptRunID, 1)
	if err != nil {
		t.Fatalf("get attempt: %v", err)
	}
	if row.Status != store.RunAttemptDigestMismatch {
		t.Errorf("stored status = %q, want digest_mismatch", row.Status)
	}
}

func TestBOOP1005_AttemptEndpointsAreTokenGated(t *testing.T) {
	srv, _ := newAttemptFixture(t)
	body := map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	}
	if code, _ := postAttempt(t, srv, attemptRunID, "", body); code != http.StatusUnauthorized {
		t.Errorf("no token = %d, want 401", code)
	}
	other := attemptToken(t, "boop-other-boop-7-abc1234")
	if code, _ := postAttempt(t, srv, attemptRunID, other, body); code != http.StatusUnauthorized {
		t.Errorf("another run's token = %d, want 401", code)
	}
}

func TestBOOP1005_AttemptForAnUnpersistedRunIsAccepted(t *testing.T) {
	srv, _ := newAttemptFixture(t)
	const missing = "boop-acme-boop-7-notyet"
	code, _ := postAttempt(t, srv, missing, attemptToken(t, missing), map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	})
	if code != http.StatusAccepted {
		t.Fatalf("unpersisted run = %d, want 202", code)
	}
}

func TestBOOP1005_AttemptRejectsBadBodies(t *testing.T) {
	srv, _ := newAttemptFixture(t)
	token := attemptToken(t, attemptRunID)
	cases := []struct {
		name string
		body map[string]any
	}{
		{"missing code", map[string]any{"configuration_digest": attemptConfigDigest}},
		{"missing configuration", map[string]any{"code_digest": "abc1234"}},
		{"bad configuration", map[string]any{"configuration_digest": "nope", "code_digest": "abc1234"}},
		{"bad input", map[string]any{"input_digest": "nope", "configuration_digest": attemptConfigDigest, "code_digest": "abc1234"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if code, _ := postAttempt(t, srv, attemptRunID, token, tc.body); code != http.StatusBadRequest {
				t.Errorf("status = %d, want 400", code)
			}
		})
	}
}

func TestBOOP1005_AttemptStatusRouteAppliesTheTransition(t *testing.T) {
	srv, _ := newAttemptFixture(t)
	token := attemptToken(t, attemptRunID)
	if code, _ := postAttempt(t, srv, attemptRunID, token, map[string]any{
		"configuration_digest": attemptConfigDigest,
		"code_digest":          "abc1234",
	}); code != http.StatusOK {
		t.Fatalf("acquire = %d", code)
	}

	post := func(attempt string, status string) int {
		b, _ := json.Marshal(map[string]string{"status": status})
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+attemptRunID+"/attempts/"+attempt+"/status", bytes.NewReader(b))
		req.Header.Set("X-BOOP-Runner-Token", token)
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("POST status: %v", err)
		}
		res.Body.Close()
		return res.StatusCode
	}

	if code := post("1", store.RunAttemptPassed); code != http.StatusOK {
		t.Fatalf("running -> passed = %d, want 200", code)
	}
	if code := post("1", store.RunAttemptRunning); code != http.StatusConflict {
		t.Errorf("passed -> running = %d, want 409", code)
	}
	if code := post("2", store.RunAttemptFailed); code != http.StatusNotFound {
		t.Errorf("unknown attempt = %d, want 404", code)
	}
	if code := post("x", store.RunAttemptFailed); code != http.StatusBadRequest {
		t.Errorf("bad attempt id = %d, want 400", code)
	}
}

func TestBOOP1005_StageStateWriteTagsTheAttempt(t *testing.T) {
	srv, st := newAttemptFixture(t)
	token := attemptToken(t, attemptRunID)

	b, _ := json.Marshal(map[string]any{
		"attempt":  3,
		"passed":   []string{"handshake"},
		"attempts": map[string]int{"handshake": 1},
	})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+attemptRunID+"/stage-state", bytes.NewReader(b))
	req.Header.Set("X-BOOP-Runner-Token", token)
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST stage-state: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}
	events, err := st.ListRunStageEvents(context.Background(), attemptRunID)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	if events[0].Attempt != 3 {
		t.Errorf("event attempt = %d, want 3", events[0].Attempt)
	}
	if events[0].Status != store.StageEventPassed || events[0].Attempts != 1 {
		t.Errorf("event = %+v, want passed with 1 attempt", events[0])
	}
}
