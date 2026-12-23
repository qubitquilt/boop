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

func TestBOOP534_VerdictEndpointAuthAndRoundTrip(t *testing.T) {
	srv, _ := newVerdictFixture(t)
	tok := attemptToken(t, verdictRunID)

	payload := map[string]any{
		"attempt": 1,
		"outcome": "not_met",
		"ticket_completion": map[string]any{
			"met":       true,
			"score":     0.9,
			"threshold": 0.8,
			"source":    "jev",
			"reason":    "Linked issue #99 is satisfied.",
		},
		"code_correctness": map[string]any{
			"met":       false,
			"score":     0.0,
			"threshold": 0.8,
			"source":    "deterministic",
			"reason":    "1 blocking finding.",
		},
		"missing":             []string{"Unhandled error in parser"},
		"linked_issue_ref":    "acme/boop#99",
		"linked_issue_digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	}
	body, _ := json.Marshal(payload)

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

	// GET returns the persisted verdict.
	getReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+verdictRunID+"/verdict?attempt=1", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err := srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get verdict: %v", err)
	}
	defer getRes.Body.Close()
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("get status = %d, want 200", getRes.StatusCode)
	}
	var fetched store.RunVerdict
	if err := json.NewDecoder(getRes.Body).Decode(&fetched); err != nil {
		t.Fatalf("decode fetched: %v", err)
	}
	if fetched.LinkedIssueRef != "acme/boop#99" || len(fetched.Missing) != 1 {
		t.Fatalf("fetched verdict = %+v", fetched)
	}
}
