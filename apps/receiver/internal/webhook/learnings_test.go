package webhook

// BOOP-299 handler tests: the runner's learnings read and write.
//
// The properties worth pinning are the ones the runner's adapter
// contract depends on — the job token gates both directions, the
// run row (not the body) decides which repo is addressed, a repo
// with no document yet reads 404 rather than 500, and a write
// derived from a stale body gets 409 so the runner keeps the
// stored document instead of retrying into a clobber.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const boop299JobSecret = "boop299-job-token-secret"

func newBOOP299Handler(t *testing.T) *Handler {
	t.Helper()
	s := storetest.Open(t)
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "boop-config", Namespace: "dev-tools"},
		Data:       map[string]string{"JOB_IMAGE": "img@sha256:test"},
	}
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  boop299JobSecret,
		},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  s,
		kube:   fake.NewSimpleClientset(cm),
	}
}

// seedBOOP299Run writes a tenant-scoped run. The learnings key is
// derived from the run row, so an empty tenant would make the
// document unaddressable — which one test pins on purpose.
func seedBOOP299Run(t *testing.T, h *Handler, runID, tenantID string) store.Run {
	t.Helper()
	if tenantID != "" {
		if _, err := h.store.UpsertTenant(context.Background(), store.Tenant{
			ID: tenantID, DisplayName: tenantID, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 10,
		}); err != nil {
			t.Fatalf("seed tenant: %v", err)
		}
	}
	now := time.Now().UTC()
	run := store.Run{
		ID: runID, Owner: "qubitquilt", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1234567", BaseRef: "main", ReviewNumber: 1,
		Reason: "pull_request.opened", InstallationID: 12345,
		Status: store.StatusSucceeded, TenantID: tenantID,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}
	if _, err := h.store.UpsertRun(context.Background(), run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	return run
}

func boop299Token(t *testing.T, jobName string) string {
	t.Helper()
	tok, err := mintJobToken(boop299JobSecret, jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mintJobToken(%s): %v", jobName, err)
	}
	return tok
}

func boop299Post(t *testing.T, h *Handler, runID, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(body); err != nil {
		t.Fatalf("encode: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/learnings", &buf)
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.RepoLearningsPost(rec, req)
	return rec
}

func boop299Get(t *testing.T, h *Handler, runID, token string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/runs/"+runID+"/learnings", nil)
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.RepoLearningsGet(rec, req)
	return rec
}

func TestBOOP299_LearningsRoundTrip(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-7-aaaaaaa", "acme")
	token := boop299Token(t, run.ID)

	// A repo on its first review has no document. 404 is the
	// runner's signal to seed an empty one; it must not read as a
	// store failure.
	if rec := boop299Get(t, h, run.ID, token); rec.Code != http.StatusNotFound {
		t.Fatalf("first GET = %d, want 404 (body %q)", rec.Code, rec.Body.String())
	}

	const doc = "# Build & test\n\n- `make -C apps/receiver test` is the slow one\n"
	if rec := boop299Post(t, h, run.ID, token, map[string]any{
		"body": doc, "base_revision": 0,
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("first POST = %d, want 204 (body %q)", rec.Code, rec.Body.String())
	}

	rec := boop299Get(t, h, run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	var got struct {
		Body     string `json:"body"`
		Revision int64  `json:"revision"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Body != doc {
		t.Errorf("body = %q, want %q", got.Body, doc)
	}
	if got.Revision != 1 {
		t.Errorf("revision = %d, want 1", got.Revision)
	}
}

func TestBOOP299_LearningsJobTokenGatesBothDirections(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-8-aaaaaaa", "acme")
	other := boop299Token(t, "boop-qubitquilt-boop-999-aaaaaaa")

	if rec := boop299Get(t, h, run.ID, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with no token = %d, want 401", rec.Code)
	}
	if rec := boop299Get(t, h, run.ID, other); rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with another job's token = %d, want 401", rec.Code)
	}
	if rec := boop299Post(t, h, run.ID, "", map[string]any{"body": "# x\n"}); rec.Code != http.StatusUnauthorized {
		t.Errorf("POST with no token = %d, want 401", rec.Code)
	}
	if rec := boop299Post(t, h, run.ID, other, map[string]any{"body": "# x\n"}); rec.Code != http.StatusUnauthorized {
		t.Errorf("POST with another job's token = %d, want 401", rec.Code)
	}
}

func TestBOOP299_LearningsPostRejectsAStaleRevision(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-9-aaaaaaa", "acme")
	token := boop299Token(t, run.ID)

	if rec := boop299Post(t, h, run.ID, token, map[string]any{
		"body": "# Build\n\n- a\n", "base_revision": 0,
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("create POST = %d, want 204", rec.Code)
	}
	// A second run on the same repo curates at revision 1.
	if rec := boop299Post(t, h, run.ID, token, map[string]any{
		"body": "# Build\n\n- a\n- b\n", "base_revision": 1,
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("update POST = %d, want 204", rec.Code)
	}
	// A third write still claiming revision 1 lost the race.
	rec := boop299Post(t, h, run.ID, token, map[string]any{
		"body": "# Build\n\n- a\n- c\n", "base_revision": 1,
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("stale POST = %d, want 409 (body %q)", rec.Code, rec.Body.String())
	}

	stored, err := h.store.GetRepoLearnings(context.Background(), "acme", "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if stored.Revision != 2 {
		t.Errorf("stored revision = %d, want 2", stored.Revision)
	}
	if stored.Body != "# Build\n\n- a\n- b\n" {
		t.Errorf("stored body = %q, want the winning write", stored.Body)
	}
}

func TestBOOP299_LearningsPostValidatesItsBody(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-10-aaaaaaa", "acme")
	token := boop299Token(t, run.ID)

	cases := []struct {
		name string
		body string
		want int
	}{
		{"malformed json", `{`, http.StatusBadRequest},
		{"unknown field", `{"body":"# x\n","revision":2}`, http.StatusBadRequest},
		{"negative base_revision", `{"body":"# x\n","base_revision":-1}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/runs/"+run.ID+"/learnings", bytes.NewBufferString(tc.body))
			req.SetPathValue("id", run.ID)
			req.Header.Set("X-BOOP-Runner-Token", token)
			rec := httptest.NewRecorder()
			h.RepoLearningsPost(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("POST %q = %d, want %d", tc.body, rec.Code, tc.want)
			}
		})
	}
}

func TestBOOP299_LearningsPostRejectsAnOversizeBody(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-12-aaaaaaa", "acme")
	token := boop299Token(t, run.ID)

	// The ceiling is an unenforced comment unless something proves it
	// bites. Without the MaxBytesReader the receiver would happily
	// store a multi-megabyte blob in a row every future run renders
	// a TOC of.
	oversize := `{"body":"# x\n` + strings.Repeat("a", repoLearningsMaxBytes) + `","base_revision":0}`
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+run.ID+"/learnings", strings.NewReader(oversize))
	req.SetPathValue("id", run.ID)
	req.Header.Set("X-BOOP-Runner-Token", token)
	rec := httptest.NewRecorder()
	h.RepoLearningsPost(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize POST = %d, want 413 (body %q)", rec.Code, rec.Body.String())
	}
	// Not "bad json": an oversize body is well-formed and the caller
	// needs to know the ceiling was the problem.
	if got := rec.Body.String(); !strings.Contains(got, "too large") {
		t.Errorf("body = %q, want a too-large reason", got)
	}

	// Nothing was written.
	if _, err := h.store.GetRepoLearnings(context.Background(), "acme", "qubitquilt", "boop"); !errors.Is(err, store.ErrUnknownRepoLearnings) {
		t.Fatalf("an oversize body must not create the row, got err = %v", err)
	}
}

func TestBOOP299_LearningsUnknownRunIsNotFound(t *testing.T) {
	h := newBOOP299Handler(t)
	token := boop299Token(t, "boop-qubitquilt-boop-404-aaaaaaa")

	// A run the receiver has not persisted yet. The runner treats a
	// 404 as "nothing to read" / "nothing to write" and moves on;
	// it never surfaces as a 500.
	if rec := boop299Get(t, h, "boop-qubitquilt-boop-404-aaaaaaa", token); rec.Code != http.StatusNotFound {
		t.Errorf("GET for an unknown run = %d, want 404", rec.Code)
	}
	if rec := boop299Post(t, h, "boop-qubitquilt-boop-404-aaaaaaa", token, map[string]any{
		"body": "# x\n",
	}); rec.Code != http.StatusNotFound {
		t.Errorf("POST for an unknown run = %d, want 404", rec.Code)
	}
}

func TestBOOP299_LearningsRunWithoutTenantScopeIsRejected(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-11-aaaaaaa", "")
	token := boop299Token(t, run.ID)

	// A legacy run with no tenant cannot address a repo document.
	// Failing loudly beats writing one tenant's knowledge under
	// another tenant's key.
	//
	// BOTH methods must say so. The GET used to answer the same
	// "no document yet" 404 a healthy first review gets, so the
	// runner seeded an empty TOC and learned the truth only when the
	// write path rejected it — one run, two answers.
	const want = "run has no tenant scope\n"
	rec := boop299Post(t, h, run.ID, token, map[string]any{"body": "# x\n"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST from an unscoped run = %d, want 400 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != want {
		t.Errorf("POST body = %q, want the tenant-scope reason", got)
	}
	got := boop299Get(t, h, run.ID, token)
	if got.Code != http.StatusBadRequest {
		t.Fatalf("GET from an unscoped run = %d, want 400 (body %q)", got.Code, got.Body.String())
	}
	if got.Body.String() != want {
		t.Errorf("GET body = %q, want the same reason the POST gives", got.Body.String())
	}
}

func TestBOOP299_LearningsTransientRunErrorIsNotAFourOhFour(t *testing.T) {
	h := newBOOP299Handler(t)
	run := seedBOOP299Run(t, h, "boop-qubitquilt-boop-13-aaaaaaa", "acme")
	token := boop299Token(t, run.ID)

	// Induce a transient store failure: the pool is closed, so GetRun
	// fails with a driver error rather than ErrUnknownRun.
	if err := h.store.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}

	// An unknown run is a 404 the runner treats as "not visible yet".
	// A TRANSIENT failure must not wear that answer: the very next
	// store call on the same request would have been a 500 for the
	// same fault, and the handler comment promises a retry. Without
	// the distinction the runner silently retries against a store it
	// cannot read at all.
	rec := boop299Get(t, h, run.ID, token)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("GET with a failing store = %d, want 500 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); !strings.Contains(got, "store error") {
		t.Errorf("body = %q, want the store-error reason", got)
	}

	post := boop299Post(t, h, run.ID, token, map[string]any{"body": "# x\n"})
	if post.Code != http.StatusInternalServerError {
		t.Fatalf("POST with a failing store = %d, want 500 (body %q)", post.Code, post.Body.String())
	}
}
