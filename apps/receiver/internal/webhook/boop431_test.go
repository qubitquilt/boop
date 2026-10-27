package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestBOOP431_FindingsPostToPriorFindingsWire(t *testing.T) {
	srv, st := newBOOP374Fixture(t) // includes a legacy row without a snippet
	h := &Handler{cfg: Config{JobTokenSecret: "test-job-token-secret"}, store: st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	snippet := "\tif x {\r\n\t  return nil\r\n\t}"
	body, err := json.Marshal(map[string]any{"findings": []map[string]any{
		{"id": "F1", "lens": "correctness", "severity": "high", "path": "b.go", "line": 20,
			"snippet": snippet, "headline": "nil return", "rationale": "wrong result", "posted": true},
		{"id": "F2", "lens": "style", "severity": "low", "path": "c.go", "line": 30,
			"snippet": "rejected", "headline": "rejected", "rationale": "filtered", "posted": false},
	}})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/run-1/findings", bytes.NewReader(body))
	req.SetPathValue("id", "run-1")
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-1"))
	rec := httptest.NewRecorder()
	h.RecordFindings(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("findings POST: %d %s", rec.Code, rec.Body.String())
	}

	get, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-2/prior-findings", nil)
	get.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-2"))
	res, err := srv.Client().Do(get)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("prior-findings GET: %d", res.StatusCode)
	}
	var got struct {
		Findings []map[string]any `json:"findings"`
	}
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if len(got.Findings) != 2 {
		t.Fatalf("open set: %+v", got.Findings)
	}
	key := store.PRFindingKey("correctness", "b.go", snippet)
	var found, legacy bool
	for _, row := range got.Findings {
		switch row["path"] {
		case "b.go":
			found = true
			if row["snippet"] != snippet || row["identity"] != key || row["fingerprint"] != key || row["line"] != float64(20) {
				t.Errorf("snippet row: %+v", row)
			}
		case "a.go":
			legacy = true
			if _, ok := row["snippet"]; ok {
				t.Errorf("legacy row must omit snippet: %+v", row)
			}
		}
	}
	if !found || !legacy {
		t.Fatalf("missing rows: %+v", got.Findings)
	}
	// The runner's still-open result still addresses the same k2 row.
	post := boop374Post(t, srv, "run-2", map[string]any{"findings": []map[string]any{
		{"finding_id": key, "status": "still-open", "fingerprint": key},
	}})
	if post.StatusCode != http.StatusNoContent {
		t.Fatalf("classification POST: %d", post.StatusCode)
	}
	row, err := st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, key)
	if err != nil || row.State != store.PRFindingOpen || row.IgnoredCount != 1 || row.Snippet != snippet {
		t.Fatalf("classified row: %+v, %v", row, err)
	}
}
