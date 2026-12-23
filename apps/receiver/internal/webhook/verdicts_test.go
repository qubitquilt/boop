package webhook

// BOOP-534 (#1044): HTTP handler tests for POST/GET /api/runs/{id}/verdict.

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

const verdictRunID = "boop-acme-boop-99-verdict"

func newVerdictFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: verdictRunID, Owner: "acme", Repo: "boop", PRNumber: 99,
		CommitSHA: "def5678", Status: store.StatusRunning,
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
	mux.HandleFunc("POST /api/runs/{id}/verdict", h.RecordRunVerdict)
	mux.HandleFunc("GET /api/runs/{id}/verdict", h.GetRunVerdict)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func validVerdictPayload(attempt int, outcome string) map[string]any {
	return map[string]any{
		"attempt": attempt,
		"outcome": outcome,
		"ticket_completion": map[string]any{
			"met":       true,
			"score":     0.9,
			"threshold": 0.8,
			"source":    "jev",
			"reason":    "Linked issue #99 is satisfied.",
		},
		"code_correctness": map[string]any{
			"met":       outcome == "met",
			"score":     0.9,
			"threshold": 0.8,
			"source":    "deterministic",
			"reason":    "Checked findings.",
		},
		"missing":             []string{"Unhandled error in parser"},
		"linked_issue_ref":    "acme/boop#99",
		"linked_issue_digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	}
}

func TestBOOP534_VerdictEndpointAuthAndRoundTrip(t *testing.T) {
	srv, _ := newVerdictFixture(t)
	tok := attemptToken(t, verdictRunID)

	// GET before any verdict -> 404.
	getReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+verdictRunID+"/verdict", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err := srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get missing verdict: %v", err)
	}
	getRes.Body.Close()
	if getRes.StatusCode != http.StatusNotFound {
		t.Fatalf("get missing status = %d, want 404", getRes.StatusCode)
	}

	body, _ := json.Marshal(validVerdictPayload(1, "not_met"))

	// Missing token -> 401.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+verdictRunID+"/verdict", bytes.NewReader(body))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post without token: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status without token = %d, want 401", res.StatusCode)
	}

	// Valid token -> 200 and persisted.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+verdictRunID+"/verdict", bytes.NewReader(body))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post with token: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("post status = %d, want 200", res.StatusCode)
	}
	var created store.RunVerdict
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	if created.Outcome != store.VerdictOutcomeNotMet || !created.TicketCompletion.Met || created.CodeCorrectness.Met {
		t.Fatalf("created verdict = %+v", created)
	}

	// Post attempt 2 (met) and verify latest-attempt GET (no ?attempt=) returns attempt 2,
	// while ?attempt=1 still returns attempt 1.
	body2, _ := json.Marshal(validVerdictPayload(2, "met"))
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+verdictRunID+"/verdict", bytes.NewReader(body2))
	req2.Header.Set("X-BOOP-Runner-Token", tok)
	res2, err := srv.Client().Do(req2)
	if err != nil {
		t.Fatalf("post attempt 2: %v", err)
	}
	res2.Body.Close()
	if res2.StatusCode != http.StatusOK {
		t.Fatalf("post attempt 2 status = %d, want 200", res2.StatusCode)
	}

	latestReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+verdictRunID+"/verdict", nil)
	latestReq.Header.Set("X-BOOP-Runner-Token", tok)
	latestRes, err := srv.Client().Do(latestReq)
	if err != nil {
		t.Fatalf("get latest verdict: %v", err)
	}
	defer latestRes.Body.Close()
	if latestRes.StatusCode != http.StatusOK {
		t.Fatalf("get latest status = %d, want 200", latestRes.StatusCode)
	}
	var latest store.RunVerdict
	if err := json.NewDecoder(latestRes.Body).Decode(&latest); err != nil {
		t.Fatalf("decode latest: %v", err)
	}
	if latest.Attempt != 2 || latest.Outcome != store.VerdictOutcomeMet {
		t.Fatalf("latest verdict = %+v, want attempt 2 met", latest)
	}

	att1Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+verdictRunID+"/verdict?attempt=1", nil)
	att1Req.Header.Set("X-BOOP-Runner-Token", tok)
	att1Res, err := srv.Client().Do(att1Req)
	if err != nil {
		t.Fatalf("get attempt 1 verdict: %v", err)
	}
	defer att1Res.Body.Close()
	if att1Res.StatusCode != http.StatusOK {
		t.Fatalf("get attempt 1 status = %d, want 200", att1Res.StatusCode)
	}
	var fetched store.RunVerdict
	if err := json.NewDecoder(att1Res.Body).Decode(&fetched); err != nil {
		t.Fatalf("decode fetched: %v", err)
	}
	if fetched.Attempt != 1 || fetched.LinkedIssueRef != "acme/boop#99" || len(fetched.Missing) != 1 {
		t.Fatalf("fetched verdict = %+v", fetched)
	}
}

func TestBOOP534_VerdictEndpointValidationUnknownRunAndStoreError(t *testing.T) {
	srv, st := newVerdictFixture(t)
	tok := attemptToken(t, verdictRunID)

	// 202 when the run row is not persisted yet.
	const unpersistedRunID = "boop-acme-boop-404-pending"
	pendingTok := attemptToken(t, unpersistedRunID)
	pendingBody, _ := json.Marshal(validVerdictPayload(1, "met"))
	pendingReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+unpersistedRunID+"/verdict", bytes.NewReader(pendingBody))
	pendingReq.Header.Set("X-BOOP-Runner-Token", pendingTok)
	pendingRes, err := srv.Client().Do(pendingReq)
	if err != nil {
		t.Fatalf("post unknown run: %v", err)
	}
	pendingRes.Body.Close()
	if pendingRes.StatusCode != http.StatusAccepted {
		t.Fatalf("unknown run status = %d, want 202", pendingRes.StatusCode)
	}

	// 400 validation cases: attempt < 1 (0 and -1), bad outcome, bad digest, out-of-range threshold.
	badCases := []struct {
		name    string
		payload map[string]any
	}{
		{
			name:    "attempt zero",
			payload: validVerdictPayload(0, "met"),
		},
		{
			name:    "attempt negative",
			payload: validVerdictPayload(-1, "met"),
		},
		{
			name:    "bad outcome",
			payload: validVerdictPayload(1, "maybe"),
		},
		{
			name: "bad digest",
			payload: func() map[string]any {
				p := validVerdictPayload(1, "met")
				p["linked_issue_digest"] = "not-a-sha256"
				return p
			}(),
		},
		{
			name: "store validation threshold out of bounds",
			payload: func() map[string]any {
				p := validVerdictPayload(1, "met")
				p["ticket_completion"].(map[string]any)["threshold"] = 0.2
				return p
			}(),
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			b, _ := json.Marshal(tc.payload)
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+verdictRunID+"/verdict", bytes.NewReader(b))
			req.Header.Set("X-BOOP-Runner-Token", tok)
			res, err := srv.Client().Do(req)
			if err != nil {
				t.Fatalf("%s: request error: %v", tc.name, err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusBadRequest {
				t.Errorf("%s: status = %d, want 400", tc.name, res.StatusCode)
			}
		})
	}

	// 500 on a store/DB error (closed DB pool simulates a transient store outage;
	// runner retries 500s whereas 400s are dropped as payload faults).
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	b, _ := json.Marshal(validVerdictPayload(1, "met"))
	errReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+verdictRunID+"/verdict", bytes.NewReader(b))
	errReq.Header.Set("X-BOOP-Runner-Token", tok)
	errRes, err := srv.Client().Do(errReq)
	if err != nil {
		t.Fatalf("post with closed store: %v", err)
	}
	errRes.Body.Close()
	if errRes.StatusCode != http.StatusInternalServerError {
		t.Fatalf("store error status = %d, want 500", errRes.StatusCode)
	}
}
