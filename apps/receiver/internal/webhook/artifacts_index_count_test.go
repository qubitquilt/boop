package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestBOOP168_ArtifactIndexEntryCountLog(t *testing.T) {
	st := storetest.Open(t)
	const runID = "boop-acme-boop-7-abc1234"
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	var logs bytes.Buffer
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	}

	for _, tc := range []struct {
		name         string
		run          string
		kind         string
		key          string
		includeCount bool
		count        any
		withoutToken bool
		wantStatus   int
		wantLog      bool
		wantCount    int
	}{
		{name: "absent", wantStatus: http.StatusNoContent},
		{name: "zero", includeCount: true, count: 0, wantStatus: http.StatusNoContent, wantLog: true},
		{name: "nonzero", includeCount: true, count: 11, wantStatus: http.StatusNoContent, wantLog: true, wantCount: 11},
		{name: "null", includeCount: true, count: nil, wantStatus: http.StatusNoContent},
		{name: "legacy index kind", kind: "index", includeCount: true, count: 2, wantStatus: http.StatusNoContent, wantLog: true, wantCount: 2},
		{name: "other accepted kind", kind: "prompt", includeCount: true, count: 3, wantStatus: http.StatusNoContent, wantLog: true, wantCount: 3},
		{name: "invalid count type", includeCount: true, count: "11", wantStatus: http.StatusBadRequest},
		{name: "fractional count", includeCount: true, count: 1.5, wantStatus: http.StatusBadRequest},
		{name: "invalid kind", kind: "indexx", includeCount: true, count: 1, wantStatus: http.StatusBadRequest},
		{name: "invalid key", key: "../artifact.json", includeCount: true, count: 1, wantStatus: http.StatusBadRequest},
		{name: "missing token", includeCount: true, count: 1, withoutToken: true, wantStatus: http.StatusUnauthorized},
		{name: "record failure", run: "missing-run", includeCount: true, count: 1, wantStatus: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs.Reset()
			run := tc.run
			if run == "" {
				run = runID
			}
			kind := tc.kind
			if kind == "" {
				kind = "telemetry"
			}
			key := tc.key
			if key == "" {
				key = artifactKey("", "acme", "boop", run, kind, "artifact-index.json")
			}
			body := map[string]any{
				"kind": kind, "key": key, "size_bytes": 42, "sha256": "abc123",
			}
			if tc.includeCount {
				body["index_entry_count"] = tc.count
			}
			payload, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("encode request: %v", err)
			}
			r := httptest.NewRequest(http.MethodPost, "/api/runs/"+run+"/artifacts/index", bytes.NewReader(payload))
			r.SetPathValue("id", run)
			if !tc.withoutToken {
				r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, run))
			}
			w := httptest.NewRecorder()
			h.IndexArtifact(w, r)
			if w.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d: %s", w.Code, tc.wantStatus, w.Body.String())
			}
			if !tc.wantLog {
				if logs.Len() != 0 {
					t.Fatalf("unexpected log: %s", logs.String())
				}
				return
			}
			var got struct {
				Level           string `json:"level"`
				Message         string `json:"msg"`
				Run             string `json:"run"`
				IndexEntryCount *int   `json:"index_entry_count"`
			}
			if err := json.Unmarshal(logs.Bytes(), &got); err != nil {
				t.Fatalf("decode log %q: %v", logs.String(), err)
			}
			if got.Level != "INFO" || got.Message != "artifact index: ledger recorded" || got.Run != run || got.IndexEntryCount == nil || *got.IndexEntryCount != tc.wantCount {
				t.Errorf("log = %+v, want INFO for run %q and count %d", got, run, tc.wantCount)
			}
		})
	}

	artifacts, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(artifacts) != 3 {
		t.Fatalf("artifacts = %+v, want telemetry, index, and prompt rows", artifacts)
	}
	wantKinds := map[string]bool{"telemetry": true, "index": true, "prompt": true}
	for _, artifact := range artifacts {
		if !wantKinds[artifact.Kind] {
			t.Errorf("unexpected artifact kind %q", artifact.Kind)
		}
		delete(wantKinds, artifact.Kind)
		if !artifact.Uploaded || artifact.SizeBytes != 42 || artifact.SHA256 != "abc123" {
			t.Errorf("artifact metadata = %+v", artifact)
		}
	}
	if len(wantKinds) != 0 {
		t.Errorf("missing artifact kinds: %v", wantKinds)
	}
}
