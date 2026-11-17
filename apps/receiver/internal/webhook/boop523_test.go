package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// fakeSystemDatabase is a stand-in for the orchestrator's probe.
type fakeSystemDatabase struct {
	err error
}

// SystemDatabaseReachable answers with the fake's error.
func (f fakeSystemDatabase) SystemDatabaseReachable(ctx context.Context) error {
	return f.err
}

// TestBOOP523_TheDeepHealthReportsTheSystemDatabase pins what the
// health check says about the orchestrator's system database.
//
// Three answers, and each of them is a measured one: the orchestrator
// is off, the orchestrator is on and the system database answers, and
// the orchestrator is on and it does not. The last one fails the
// check, because a receiver that cannot reach the system database
// cannot orchestrate a review.
func TestBOOP523_TheDeepHealthReportsTheSystemDatabase(t *testing.T) {
	st := storetest.Open(t)
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))

	cases := []struct {
		name       string
		probe      SystemDatabaseProbe
		wantStatus string
		wantCode   int
	}{
		{
			name:       "the orchestrator is off",
			probe:      nil,
			wantStatus: "disabled",
			wantCode:   http.StatusOK,
		},
		{
			name:       "the system database answers",
			probe:      fakeSystemDatabase{},
			wantStatus: "reachable",
			wantCode:   http.StatusOK,
		},
		{
			name:       "the system database does not answer",
			probe:      fakeSystemDatabase{err: errors.New("the database is gone")},
			wantStatus: "unreachable",
			wantCode:   http.StatusServiceUnavailable,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := &Handler{store: st, logger: logger}
			if tc.probe != nil {
				h.SetSystemDatabaseProbe(tc.probe)
			}
			mux := http.NewServeMux()
			mux.HandleFunc("GET /health", h.Health)
			srv := httptest.NewServer(mux)
			t.Cleanup(srv.Close)

			resp, err := http.Get(srv.URL + "/health?deep=1")
			if err != nil {
				t.Fatalf("call the deep health check: %v", err)
			}
			defer resp.Body.Close()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tc.wantCode {
				t.Errorf("status = %d, want %d; body=%s", resp.StatusCode, tc.wantCode, body)
			}
			var payload map[string]any
			if err := json.Unmarshal(body, &payload); err != nil {
				t.Fatalf("decode the health body %s: %v", body, err)
			}
			if got := payload["system_database"]; got != tc.wantStatus {
				t.Errorf("system_database = %v, want %q", got, tc.wantStatus)
			}
		})
	}
}
