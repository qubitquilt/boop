package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TestBOOP431_FindingsPostToPriorFindingsWire drives the findings POST
// through SeedPRFindingsForRun and reads the same rows back on the
// prior-findings GET. The three open rows cover the wire's three
// populations (review F4): a legacy keyless row (a.go, no snippet,
// omitted on the wire), a freshly seeded snippet row (b.go), and a keyed
// row that predates the column (c.go, NULL snippet) being filled by a
// matching report on the keyed fast path. The exact key-set assertions
// pin the JSON field names the runner's PriorFindingInput decodes — the
// receiver-side half of the composition contract (review F5); the
// runner's own moved-snippet tests consume exactly this shape.
func TestBOOP431_FindingsPostToPriorFindingsWire(t *testing.T) {
	srv, st := newBOOP374Fixture(t) // includes a legacy keyless row (a.go)
	// A keyed row from before the column existed: k2 identity, NULL snippet.
	keyC := store.PRFindingKey("style", "c.go", "keep this")
	if _, err := st.UpsertPRFinding(context.Background(), store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: store.PRFindingFingerprint("style", "c.go", 30, "c headline"),
		FindingKey:  keyC, Lens: "style", Severity: "low",
		Path: "c.go", Line: 30, Headline: "c headline",
	}); err != nil {
		t.Fatal(err)
	}
	h := &Handler{cfg: Config{JobTokenSecret: "test-job-token-secret"}, store: st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	snippet := "\tif x {\r\n\t  return nil\r\n\t}"
	body, err := json.Marshal(map[string]any{"findings": []map[string]any{
		{"id": "F1", "lens": "correctness", "severity": "high", "path": "b.go", "line": 20,
			"snippet": snippet, "headline": "nil return", "rationale": "wrong result", "posted": true},
		{"id": "F3", "lens": "style", "severity": "low", "path": "c.go", "line": 30,
			"snippet": "keep this", "headline": "c headline", "rationale": "why", "posted": true},
		{"id": "F2", "lens": "style", "severity": "low", "path": "d.go", "line": 40,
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
	if len(got.Findings) != 3 {
		t.Fatalf("open set: %+v", got.Findings)
	}
	// The field names PriorFindingInput decodes: id, path, line,
	// headline, rationale, severity, lens, identity, fingerprint — plus
	// snippet when the row carries one.
	withSnippet := "fingerprint,headline,id,identity,lens,line,path,rationale,severity,snippet"
	withoutSnippet := "fingerprint,headline,id,identity,lens,line,path,rationale,severity"
	rowKeys := func(row map[string]any) string {
		out := make([]string, 0, len(row))
		for k := range row {
			out = append(out, k)
		}
		sort.Strings(out)
		return join(out)
	}
	key := store.PRFindingKey("correctness", "b.go", snippet)
	var foundB, foundC, legacy bool
	for _, row := range got.Findings {
		switch row["path"] {
		case "b.go":
			foundB = true
			if row["snippet"] != snippet || row["identity"] != key || row["fingerprint"] != key || row["line"] != float64(20) {
				t.Errorf("snippet row: %+v", row)
			}
			if ks := rowKeys(row); ks != withSnippet {
				t.Errorf("snippet row keys = %q, want %q", ks, withSnippet)
			}
		case "c.go":
			foundC = true
			if row["snippet"] != "keep this" || row["identity"] != keyC {
				t.Errorf("keyed-NULL fill row: %+v", row)
			}
			if ks := rowKeys(row); ks != withSnippet {
				t.Errorf("filled row keys = %q, want %q", ks, withSnippet)
			}
		case "a.go":
			legacy = true
			if _, ok := row["snippet"]; ok {
				t.Errorf("legacy row must omit snippet: %+v", row)
			}
			if ks := rowKeys(row); ks != withoutSnippet {
				t.Errorf("legacy row keys = %q, want %q", ks, withoutSnippet)
			}
		}
	}
	if !foundB || !foundC || !legacy {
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

func join(parts []string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += ","
		}
		out += p
	}
	return out
}
