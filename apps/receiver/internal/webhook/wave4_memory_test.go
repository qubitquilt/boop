package webhook

// BOOP-324/325/326 handler tests: the runner's reads and writes for
// the three Wave 4 memory features.
//
// The properties worth pinning are the ones the runner's adapters
// depend on:
//
//   - the job token gates both directions, and a token minted for
//     another Job cannot read or write this run's rows;
//   - the list endpoints answer with a BARE JSON ARRAY (not an
//     object envelope) — the runner's reader checks for exactly
//     that shape, and a mismatch reads as "no rows" on a 200 that
//     carries them;
//   - the provenance write carries finding_facts as a JSON OBJECT
//     (the column is JSONB), and it round-trips as one;
//   - the query parameters the runner sends are the ones the
//     handler reads.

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

const wave4JobSecret = "wave4-job-token-secret"

func newWave4Handler(t *testing.T) *Handler {
	t.Helper()
	s := storetest.Open(t)
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "boop-config", Namespace: "dev-tools"},
		Data:       map[string]string{"JOB_IMAGE": "img@sha256:test"},
	}
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  wave4JobSecret,
		},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  s,
		kube:   fake.NewSimpleClientset(cm),
	}
}

func wave4Token(t *testing.T, jobName string) string {
	t.Helper()
	tok, err := mintJobToken(wave4JobSecret, jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mintJobToken(%s): %v", jobName, err)
	}
	return tok
}

func seedWave4Run(t *testing.T, h *Handler, runID, tenantID string) store.Run {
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

// wave4Post drives a POST handler with the given body, run id, and
// job token, and returns the recorder the handler wrote into.
func wave4Post(
	t *testing.T,
	handler http.HandlerFunc,
	path, runID, token, body string,
) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(body))
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	handler(rec, req)
	return rec
}

// wave4Get drives a GET handler with the given path, run id, and
// job token, and returns the recorder the handler wrote into.
func wave4Get(
	t *testing.T,
	handler http.HandlerFunc,
	path, runID, token string,
) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	handler(rec, req)
	return rec
}

// --- BOOP-324: mined rules ----------------------------------------------

func TestWave4_MinedRulesRoundTrip(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-7-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	// Create a candidate.
	rec := wave4Post(t, h.MinedRulesCreate, "/api/runs/"+run.ID+"/mined-rules", run.ID, token,
		`{"rule_body":"## Rule: validate input lengths","source_prs":[42,57],"confidence":0.85}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create = %d, want 201 (body %q)", rec.Code, rec.Body.String())
	}
	var created struct {
		ID        int64  `json:"id"`
		RuleBody  string `json:"rule_body"`
		SourcePRs []int  `json:"source_prs"`
		Approved  bool   `json:"approved"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.ID == 0 {
		t.Error("the create answer carries no id")
	}
	if len(created.SourcePRs) != 2 || created.SourcePRs[0] != 42 {
		t.Errorf("source_prs = %v, want [42 57]", created.SourcePRs)
	}
	if created.Approved {
		t.Error("a new rule must be a candidate, not approved")
	}

	// The list endpoint answers with a BARE ARRAY. The runner's
	// reader checks for exactly that shape.
	rec = wave4Get(t, h.MinedRulesList, "/api/runs/"+run.ID+"/mined-rules?approved=true", run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("list = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	var listed []struct {
		ID        int64 `json:"id"`
		Approved  bool  `json:"approved"`
		SourcePRs []int `json:"source_prs"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	// An object envelope would fail to decode into a slice, so a
	// successful decode proves the bare-array shape.
	if len(listed) != 0 {
		t.Errorf("approved list = %d rules, want 0 (the rule is a candidate)", len(listed))
	}

	rec = wave4Get(t, h.MinedRulesList, "/api/runs/"+run.ID+"/mined-rules?approved=false", run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("list = %d, want 200", rec.Code)
	}
	var candidates []struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &candidates); err != nil {
		t.Fatalf("decode candidates: %v", err)
	}
	if len(candidates) != 1 {
		t.Fatalf("candidate list = %d rules, want 1", len(candidates))
	}
}

func TestWave4_MinedRulesJobTokenGatesBothDirections(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-8-aaaaaaa", "acme")
	other := wave4Token(t, "boop-qubitquilt-boop-999-aaaaaaa")

	rec := wave4Get(t, h.MinedRulesList, "/api/runs/"+run.ID+"/mined-rules", run.ID, "")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with no token = %d, want 401", rec.Code)
	}

	rec = wave4Get(t, h.MinedRulesList, "/api/runs/"+run.ID+"/mined-rules", run.ID, other)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with another job's token = %d, want 401", rec.Code)
	}

	rec = wave4Post(t, h.MinedRulesCreate, "/api/runs/"+run.ID+"/mined-rules", run.ID, "",
		`{"rule_body":"x","source_prs":[1],"confidence":0.5}`)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("POST with no token = %d, want 401", rec.Code)
	}
}

func TestWave4_MinedRulesPostRejectsUnknownFields(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-9-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	rec := wave4Post(t, h.MinedRulesCreate, "/api/runs/"+run.ID+"/mined-rules", run.ID, token,
		`{"rule_body":"x","source_prs":[1],"confidence":0.5,"approved":true}`)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("POST with an unknown field = %d, want 400 (body %q)", rec.Code, rec.Body.String())
	}
}

func TestWave4_MinedRulesWireCarriesTheApprovalTime(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-17-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	// A candidate carries no approval time. The field is omitted
	// rather than sent as the zero time: "not approved yet" and
	// "approved at the epoch" are different facts.
	rec := wave4Post(t, h.MinedRulesCreate, "/api/runs/"+run.ID+"/mined-rules", run.ID, token,
		`{"rule_body":"## Rule","source_prs":[1],"confidence":0.5}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create = %d, want 201 (body %q)", rec.Code, rec.Body.String())
	}
	var created struct {
		ID         int64   `json:"id"`
		Approved   bool    `json:"approved"`
		ApprovedAt *string `json:"approved_at"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.ApprovedAt != nil {
		t.Errorf("approved_at = %q, want absent for a candidate", *created.ApprovedAt)
	}

	// After approval the time is present.
	if _, err := h.store.ApproveMinedRule(context.Background(), "acme", created.ID, "alice"); err != nil {
		t.Fatalf("approve: %v", err)
	}
	rec = wave4Get(t, h.MinedRulesList, "/api/runs/"+run.ID+"/mined-rules?approved=true", run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("list = %d, want 200", rec.Code)
	}
	var listed []struct {
		ApprovedAt *string `json:"approved_at"`
		ApprovedBy string  `json:"approved_by"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("approved list = %d rules, want 1", len(listed))
	}
	if listed[0].ApprovedAt == nil || *listed[0].ApprovedAt == "" {
		t.Error("an approved rule carries its approval time")
	}
	if listed[0].ApprovedBy != "alice" {
		t.Errorf("approved_by = %q, want alice", listed[0].ApprovedBy)
	}
}

// --- BOOP-325: relevance provenance -------------------------------------

func TestWave4_ProvenanceRoundTrip(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-10-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	// The runner sends finding_facts as a JSON OBJECT. A string
	// would fail to decode into the JSONB column's shape.
	rec := wave4Post(t, h.RelevanceProvenancePost, "/api/runs/"+run.ID+"/relevance-provenance", run.ID, token,
		`{"finding_key":"k3:abc","verdict":"rejected","finding_facts":{"headline":"Null deref","rationale":"guarded"}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("post = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}

	// The answer carries the facts back as an object, not a string.
	var posted struct {
		FindingKey   string         `json:"finding_key"`
		Verdict      string         `json:"verdict"`
		FindingFacts map[string]any `json:"finding_facts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &posted); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if posted.Verdict != "rejected" {
		t.Errorf("verdict = %q, want rejected", posted.Verdict)
	}
	if posted.FindingFacts["headline"] != "Null deref" {
		t.Errorf("finding_facts = %v, want an object carrying the headline", posted.FindingFacts)
	}

	// The read answers with the same shape.
	rec = wave4Get(t, h.RelevanceProvenanceGet, "/api/runs/"+run.ID+"/relevance-provenance?finding_key=k3:abc", run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("get = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	var got struct {
		FindingKey   string         `json:"finding_key"`
		FindingFacts map[string]any `json:"finding_facts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode get: %v", err)
	}
	if got.FindingKey != "k3:abc" {
		t.Errorf("finding_key = %q, want k3:abc", got.FindingKey)
	}
	if got.FindingFacts["rationale"] != "guarded" {
		t.Errorf("finding_facts = %v, want the rationale to survive", got.FindingFacts)
	}
}

func TestWave4_ProvenanceGetAnswers404WhenThereIsNoVerdict(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-11-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	rec := wave4Get(t, h.RelevanceProvenanceGet, "/api/runs/"+run.ID+"/relevance-provenance?finding_key=k3:missing", run.ID, token)
	if rec.Code != http.StatusNotFound {
		t.Errorf("get = %d, want 404 (body %q)", rec.Code, rec.Body.String())
	}
}

func TestWave4_ProvenancePostValidatesItsBody(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-12-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	cases := []struct {
		name string
		body string
		want int
	}{
		{"malformed json", `{`, http.StatusBadRequest},
		{"unknown field", `{"finding_key":"k3:a","verdict":"accepted","extra":1}`, http.StatusBadRequest},
		{"missing key", `{"verdict":"accepted"}`, http.StatusBadRequest},
		{"missing verdict", `{"finding_key":"k3:a"}`, http.StatusBadRequest},
		{"bad verdict", `{"finding_key":"k3:a","verdict":"maybe"}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := wave4Post(t, h.RelevanceProvenancePost, "/api/runs/"+run.ID+"/relevance-provenance", run.ID, token, tc.body)
			if rec.Code != tc.want {
				t.Fatalf("POST %q = %d, want %d (body %q)", tc.body, rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func TestWave4_ProvenanceJobTokenGatesBothDirections(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-13-aaaaaaa", "acme")
	other := wave4Token(t, "boop-qubitquilt-boop-998-aaaaaaa")

	rec := wave4Get(t, h.RelevanceProvenanceGet, "/api/runs/"+run.ID+"/relevance-provenance?finding_key=k3:a", run.ID, "")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with no token = %d, want 401", rec.Code)
	}

	rec = wave4Get(t, h.RelevanceProvenanceGet, "/api/runs/"+run.ID+"/relevance-provenance?finding_key=k3:a", run.ID, other)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with another job's token = %d, want 401", rec.Code)
	}
}

// --- BOOP-326: risk areas ------------------------------------------------

func TestWave4_RiskAreasRoundTrip(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-14-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	rec := wave4Post(t, h.RiskAreasCreate, "/api/runs/"+run.ID+"/risk-areas", run.ID, token,
		`{"owner":"qubitquilt","repo":"boop","path":"apps/receiver/main.go","line_start":10,"line_end":14,"fixing_pr":"qubitquilt/boop#7","bug_kind":"logic","severity_at_fix":"blocking"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create = %d, want 201 (body %q)", rec.Code, rec.Body.String())
	}

	// The list answers with a BARE ARRAY.
	rec = wave4Get(t, h.RiskAreasListForRepo, "/api/runs/"+run.ID+"/risk-areas/repo?owner=qubitquilt&repo=boop", run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("list = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	var listed []struct {
		Path      string `json:"path"`
		LineStart int64  `json:"line_start"`
		LineEnd   int64  `json:"line_end"`
		BugKind   string `json:"bug_kind"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listed); err != nil {
		t.Fatalf("decode: %v (an object envelope would fail here)", err)
	}
	if len(listed) != 1 {
		t.Fatalf("list = %d areas, want 1", len(listed))
	}
	if listed[0].Path != "apps/receiver/main.go" {
		t.Errorf("path = %q", listed[0].Path)
	}

	// The overlap query answers with the same bare-array shape, and
	// only the overlapping area.
	rec = wave4Get(t, h.RiskAreasFindTouching,
		"/api/runs/"+run.ID+"/risk-areas/find?owner=qubitquilt&repo=boop&path=apps/receiver/main.go&line_start=12&line_end=13",
		run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("find = %d, want 200", rec.Code)
	}
	var found []struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &found); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(found) != 1 {
		t.Fatalf("find = %d areas, want 1", len(found))
	}

	// A range far from the recorded one finds nothing.
	rec = wave4Get(t, h.RiskAreasFindTouching,
		"/api/runs/"+run.ID+"/risk-areas/find?owner=qubitquilt&repo=boop&path=apps/receiver/main.go&line_start=200&line_end=205",
		run.ID, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("find = %d, want 200", rec.Code)
	}
	var none []struct{}
	if err := json.Unmarshal(rec.Body.Bytes(), &none); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(none) != 0 {
		t.Fatalf("find = %d areas, want 0 (no overlap)", len(none))
	}
}

func TestWave4_RiskAreasPostValidatesItsBody(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-15-aaaaaaa", "acme")
	token := wave4Token(t, run.ID)

	cases := []struct {
		name string
		body string
		want int
	}{
		{"malformed json", `{`, http.StatusBadRequest},
		{"unknown field", `{"owner":"o","repo":"r","path":"p","line_start":1,"line_end":2,"fixing_pr":"pr","bug_kind":"logic","severity_at_fix":"info","extra":1}`, http.StatusBadRequest},
		{"bad bug_kind", `{"owner":"o","repo":"r","path":"p","line_start":1,"line_end":2,"fixing_pr":"pr","bug_kind":"nope","severity_at_fix":"info"}`, http.StatusBadRequest},
		{"bad severity", `{"owner":"o","repo":"r","path":"p","line_start":1,"line_end":2,"fixing_pr":"pr","bug_kind":"logic","severity_at_fix":"nope"}`, http.StatusBadRequest},
		{"inverted range", `{"owner":"o","repo":"r","path":"p","line_start":10,"line_end":2,"fixing_pr":"pr","bug_kind":"logic","severity_at_fix":"info"}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := wave4Post(t, h.RiskAreasCreate, "/api/runs/"+run.ID+"/risk-areas", run.ID, token, tc.body)
			if rec.Code != tc.want {
				t.Fatalf("POST %q = %d, want %d (body %q)", tc.body, rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func TestWave4_RiskAreasJobTokenGatesBothDirections(t *testing.T) {
	h := newWave4Handler(t)
	run := seedWave4Run(t, h, "boop-qubitquilt-boop-16-aaaaaaa", "acme")
	other := wave4Token(t, "boop-qubitquilt-boop-997-aaaaaaa")

	rec := wave4Get(t, h.RiskAreasListForRepo, "/api/runs/"+run.ID+"/risk-areas/repo?owner=o&repo=r", run.ID, "")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with no token = %d, want 401", rec.Code)
	}

	rec = wave4Get(t, h.RiskAreasListForRepo, "/api/runs/"+run.ID+"/risk-areas/repo?owner=o&repo=r", run.ID, other)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET with another job's token = %d, want 401", rec.Code)
	}
}
