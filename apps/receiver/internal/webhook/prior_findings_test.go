package webhook

// BOOP-347 handler tests: the prior_findings write path.
//
// The properties worth pinning are the ones the runner's delivery contract
// depends on — a token minted for Job A cannot write Job B, a re-POST does
// not duplicate, and a not-yet-visible run gets 202 rather than a dropped
// write.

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

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const boop341JobSecret = "test-job-token-secret"

func newBOOP341Handler(t *testing.T) *Handler {
	t.Helper()
	s := storetest.Open(t)
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "boop-config", Namespace: "dev-tools"},
		Data:       map[string]string{"JOB_IMAGE": "img@sha256:test"},
	}
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			RunnerToken:     "test-runner-token",
			JobTokenSecret:  boop341JobSecret,
		},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  s,
		kube:   fake.NewSimpleClientset(cm),
	}
}

func boop341Token(t *testing.T, jobName string) string {
	t.Helper()
	tok, err := mintJobToken(boop341JobSecret, jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mintJobToken(%s): %v", jobName, err)
	}
	return tok
}

func boop341Post(t *testing.T, h *Handler, runID, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(body); err != nil {
		t.Fatalf("encode: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/prior_findings", &buf)
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.PriorFindingsPost(rec, req)
	return rec
}

func TestBOOP341_PriorFindingsPostThenGet(t *testing.T) {
	h := newBOOP341Handler(t)
	ctx := context.Background()
	seedTestRun(t, h, store.StatusSucceeded)

	body := map[string]any{
		"findings": []map[string]any{
			{"finding_id": "OLD-1", "status": "fixed", "rationale": "file removed at HEAD"},
			{"finding_id": "OLD-2", "status": "still-open", "rationale": "anchor window unchanged"},
			{"finding_id": "OLD-3", "status": "not-verifiable", "rationale": "diff touched ±5 near anchor"},
		},
		"summary": map[string]int{"total": 3, "fixed": 1, "still_open": 1, "not_verifiable": 1},
	}
	rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", boop341Token(t, "boop-a-b-1-aaaaaaa"), body)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("POST = %d, want 204 (body %s)", rec.Code, rec.Body.String())
	}

	req := httptest.NewRequest(http.MethodGet, "/api/runs/boop-a-b-1-aaaaaaa/prior_findings", nil)
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	getRec := httptest.NewRecorder()
	h.PriorFindingsGet(getRec, req)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET = %d, want 200", getRec.Code)
	}
	var out struct {
		Findings []store.PriorFinding       `json:"findings"`
		Summary  store.PriorFindingsSummary `json:"summary"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(out.Findings) != 3 {
		t.Fatalf("want 3 rows back, got %d", len(out.Findings))
	}
	// The summary is recomputed from the rows, so it cannot drift.
	if out.Summary.Fixed != 1 || out.Summary.StillOpen != 1 || out.Summary.NotVerifiable != 1 {
		t.Errorf("unexpected summary: %+v", out.Summary)
	}
	_ = ctx
}

// The runner retries a 202. The re-POST must not duplicate rows.
func TestBOOP341_PriorFindingsPostIsIdempotent(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	tok := boop341Token(t, "boop-a-b-1-aaaaaaa")
	body := map[string]any{
		"findings": []map[string]any{{"finding_id": "OLD-1", "status": "fixed"}},
	}
	for i := 0; i < 3; i++ {
		if rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", tok, body); rec.Code != http.StatusNoContent {
			t.Fatalf("POST %d = %d", i, rec.Code)
		}
	}
	got, err := h.store.PriorFindingsForRun(context.Background(), "boop-a-b-1-aaaaaaa")
	if err != nil {
		t.Fatalf("PriorFindingsForRun: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("want 1 row after 3 POSTs, got %d", len(got))
	}
}

// The HMAC anchors on the URL :id, so Job A's token cannot write Job B.
func TestBOOP341_PriorFindingsPostRejectsForeignToken(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	otherToken := boop341Token(t, "some-other-job")
	rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", otherToken, map[string]any{
		"findings": []map[string]any{{"finding_id": "X", "status": "fixed"}},
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("want 401, got %d", rec.Code)
	}
	got, _ := h.store.PriorFindingsForRun(context.Background(), "boop-a-b-1-aaaaaaa")
	if len(got) != 0 {
		t.Fatalf("an unauthorized POST wrote %d rows", len(got))
	}
}

// A POST racing a not-yet-visible run must be retried, not lost.
func TestBOOP341_PriorFindingsPostUnknownRunIs202(t *testing.T) {
	h := newBOOP341Handler(t)
	rec := boop341Post(t, h, "never-created", boop341Token(t, "never-created"), map[string]any{
		"findings": []map[string]any{{"finding_id": "X", "status": "fixed"}},
	})
	if rec.Code != http.StatusAccepted {
		t.Fatalf("want 202 so the runner retries, got %d", rec.Code)
	}
}

func TestBOOP341_PriorFindingsPostRejectsMissingFindingID(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", boop341Token(t, "boop-a-b-1-aaaaaaa"), map[string]any{
		"findings": []map[string]any{{"status": "fixed"}},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400, got %d", rec.Code)
	}
}

// One bad row must not lose the good ones — the other discipline from
// parseFeatureFlags in the runner.
func TestBOOP341_PriorFindingsPostDropsUnknownStatusButKeepsTheRest(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", boop341Token(t, "boop-a-b-1-aaaaaaa"), map[string]any{
		"findings": []map[string]any{
			{"finding_id": "OLD-1", "status": "fixed"},
			{"finding_id": "OLD-2", "status": "closed-by-magic"},
		},
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("want 204, got %d", rec.Code)
	}
	got, _ := h.store.PriorFindingsForRun(context.Background(), "boop-a-b-1-aaaaaaa")
	if len(got) != 1 || got[0].FindingID != "OLD-1" {
		t.Fatalf("want only OLD-1, got %+v", got)
	}
}

// A body over the cap is rejected and writes nothing.
func TestBOOP341_PriorFindingsPostRejectsOversizedBody(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	huge := make([]byte, 0, 70*1024)
	for len(huge) < 70*1024 {
		huge = append(huge, 'x')
	}
	req := httptest.NewRequest(http.MethodPost,
		"/api/runs/boop-a-b-1-aaaaaaa/prior_findings", bytes.NewReader(huge))
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	req.Header.Set("X-BOOP-Runner-Token", boop341Token(t, "boop-a-b-1-aaaaaaa"))
	rec := httptest.NewRecorder()
	h.PriorFindingsPost(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400 on an oversized body, got %d", rec.Code)
	}
	got, _ := h.store.PriorFindingsForRun(context.Background(), "boop-a-b-1-aaaaaaa")
	if len(got) != 0 {
		t.Fatalf("oversized body wrote %d rows", len(got))
	}
}

func TestBOOP341_PriorFindingsGetNoStoreIs503(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	req := httptest.NewRequest(http.MethodGet, "/api/runs/x/prior_findings", nil)
	req.SetPathValue("id", "x")
	rec := httptest.NewRecorder()
	h.PriorFindingsGet(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("want 503, got %d", rec.Code)
	}
}

// The two paths are one character apart and mean opposite halves. Pin them
// so a future "normalisation" of one to the other is caught.
func TestBOOP341_SeedAndClassificationPathsAreDistinct(t *testing.T) {
	h := newBOOP341Handler(t)
	seedTestRun(t, h, store.StatusSucceeded)
	tok := boop341Token(t, "boop-a-b-1-aaaaaaa")
	// POST to the underscored (classification) path writes rows.
	if rec := boop341Post(t, h, "boop-a-b-1-aaaaaaa", tok, map[string]any{
		"findings": []map[string]any{{"finding_id": "OLD-1", "status": "fixed"}},
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("classification POST = %d", rec.Code)
	}
	// GET the hyphenated (seed) path returns prior RUNS' findings — which
	// is none, because this run has no prior run.
	req := httptest.NewRequest(http.MethodGet, "/api/runs/boop-a-b-1-aaaaaaa/prior-findings", nil)
	req.SetPathValue("id", "boop-a-b-1-aaaaaaa")
	req.Header.Set("X-BOOP-Runner-Token", tok)
	rec := httptest.NewRecorder()
	h.PriorFindings(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("seed GET = %d", rec.Code)
	}
	var seed struct {
		Findings []store.Finding `json:"findings"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &seed); err != nil {
		t.Fatalf("unmarshal seed: %v", err)
	}
	if len(seed.Findings) != 0 {
		t.Errorf("the seed path returned %d findings; it must not read the classification table",
			len(seed.Findings))
	}
}
