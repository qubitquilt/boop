package webhook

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

	"github.com/michaelruelas/boop-receiver/internal/store"
)

type fakeDispatchStore struct {
	runs      map[string]store.Run
	profiles  map[string]store.Profile
	audits    []store.AuditEvent
	planCosts map[string]fakePlanCost
	// planStatuses maps plan_id to lifecycle status for the dispatch
	// approval tests (BOOP-574, #1084). A plan present only in
	// planCosts reports approved, so the BOOP-573 cost-cap fixtures
	// keep their meaning.
	planStatuses map[string]string
	runErr       error
	profErr      error
}

func (f *fakeDispatchStore) GetRun(_ context.Context, id string) (store.Run, error) {
	if f.runErr != nil {
		return store.Run{}, f.runErr
	}
	r, ok := f.runs[id]
	if !ok {
		return store.Run{}, store.ErrUnknownRun
	}
	return r, nil
}

func (f *fakeDispatchStore) GetProfile(_ context.Context, name string) (store.Profile, error) {
	if f.profErr != nil {
		return store.Profile{}, f.profErr
	}
	p, ok := f.profiles[name]
	if !ok {
		return store.Profile{}, store.ErrUnknownProfile
	}
	return p, nil
}

func (f *fakeDispatchStore) RecordAuditEvent(_ context.Context, ev store.AuditEvent) (store.AuditEvent, error) {
	ev.ID = int64(len(f.audits) + 1)
	f.audits = append(f.audits, ev)
	return ev, nil
}

// planCosts maps plan_id to (recorded, cap) for the dispatch cost-cap
// tests (BOOP-573, #1083); a missing entry reports not-found.
func (f *fakeDispatchStore) PlanCostState(_ context.Context, _ string, planID string) (float64, *float64, bool, error) {
	if f.planCosts == nil {
		return 0, nil, false, nil
	}
	entry, ok := f.planCosts[planID]
	if !ok {
		return 0, nil, false, nil
	}
	return entry.recorded, entry.capUSD, true, nil
}

// PlanApprovalState backs the BOOP-574 approval gate: an explicit
// planStatuses entry wins; a plan known to the cost-cap fixture
// reports approved.
func (f *fakeDispatchStore) PlanApprovalState(_ context.Context, _ string, planID string) (string, bool, error) {
	if f.planStatuses != nil {
		if status, ok := f.planStatuses[planID]; ok {
			return status, true, nil
		}
	}
	if f.planCosts != nil {
		if _, ok := f.planCosts[planID]; ok {
			return string(store.PlanStatusApproved), true, nil
		}
	}
	return "", false, nil
}

type fakePlanCost struct {
	recorded float64
	capUSD   *float64
}

type recordingWorkflowDispatcher struct {
	calls []struct {
		workflowID string
		intent     DispatchIntent
	}
	err error
}

func (r *recordingWorkflowDispatcher) EnqueueDispatch(_ context.Context, intent DispatchIntent) (string, error) {
	workflowID := intent.WorkflowID()
	r.calls = append(r.calls, struct {
		workflowID string
		intent     DispatchIntent
	}{workflowID: workflowID, intent: intent})
	if r.err != nil {
		return "", r.err
	}
	return workflowID, nil
}

func newDispatchTestHandler(t *testing.T, ds *fakeDispatchStore, disp WorkflowDispatcher) (*Handler, string) {
	t.Helper()
	secret := "test-job-token-secret-boop570"
	h := &Handler{
		cfg:                   Config{JobTokenSecret: secret},
		logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		dispatchStoreOverride: ds,
		workflowDispatcher:    disp,
	}
	return h, secret
}

func newDispatchHTTPRequest(t *testing.T, runID, token, body string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/dispatch", strings.NewReader(body))
	req.SetPathValue("id", runID)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	return req
}

func mintValidToken(t *testing.T, secret, runID string) string {
	t.Helper()
	tok, err := mintJobToken(secret, runID, time.Now().Add(15*time.Minute))
	if err != nil {
		t.Fatalf("mintJobToken: %v", err)
	}
	return tok
}

func TestBOOP570_DispatchWorkflow_AuthFailClosed(t *testing.T) {
	runID := "boop-coding-foreman-acme-widgets-0123456789"
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {ID: runID, TenantID: "acme", Owner: "acme", Repo: "widgets", Facet: store.ProfileCodingForeman},
		},
		profiles: map[string]store.Profile{
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)

	expiredToken, err := mintJobToken(secret, runID, time.Now().Add(-1*time.Minute))
	if err != nil {
		t.Fatalf("mint expired token: %v", err)
	}
	otherJobToken := mintValidToken(t, secret, "boop-coding-foreman-acme-widgets-9999999999")

	cases := []struct {
		name  string
		token string
	}{
		{"missing token", ""},
		{"malformed token", "not-a-valid-token"},
		{"expired token", expiredToken},
		{"wrong job token", otherJobToken},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := newDispatchHTTPRequest(t, runID, tc.token, `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding"}`)
			h.DispatchWorkflow(rec, req)

			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401 (body=%s)", rec.Code, rec.Body.String())
			}
			var errBody dispatchErrorResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
				t.Fatalf("decode error response: %v", err)
			}
			if errBody.Code != "unauthorized" {
				t.Errorf("code = %q, want unauthorized", errBody.Code)
			}
		})
	}
	if len(disp.calls) != 0 {
		t.Errorf("dispatcher called %d times on unauthorized requests, want 0", len(disp.calls))
	}
}

func TestBOOP570_DispatchWorkflow_ScopeEnforcementAndAudit(t *testing.T) {
	reviewRunID := "boop-review-acme-widgets-1111111111"
	unknownProfRunID := "boop-unknown-acme-widgets-2222222222"
	foremanRunID := "boop-coding-foreman-acme-widgets-3333333333"

	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			reviewRunID:      {ID: reviewRunID, TenantID: "acme", Owner: "acme", Repo: "widgets", Facet: store.ProfileReview},
			unknownProfRunID: {ID: unknownProfRunID, TenantID: "acme", Owner: "acme", Repo: "widgets", Facet: "nonexistent"},
			foremanRunID:     {ID: foremanRunID, TenantID: "acme", Owner: "acme", Repo: "widgets", Facet: store.ProfileCodingForeman},
		},
		profiles: map[string]store.Profile{
			store.ProfileReview: {
				Name:            store.ProfileReview,
				RepositoryScope: "repo",
				EnabledTools:    nil, // empty does NOT grant dispatch scope
			},
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)

	// 1. Standard review runner lacks dispatch scope -> 403 + audit event
	rec := httptest.NewRecorder()
	req := newDispatchHTTPRequest(t, reviewRunID, mintValidToken(t, secret, reviewRunID),
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding"}`)
	h.DispatchWorkflow(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("review profile status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	var errBody dispatchErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if errBody.Code != "dispatch_scope_required" {
		t.Errorf("code = %q, want dispatch_scope_required", errBody.Code)
	}

	// 2. Unknown profile fails closed -> 403 + audit event
	rec2 := httptest.NewRecorder()
	req2 := newDispatchHTTPRequest(t, unknownProfRunID, mintValidToken(t, secret, unknownProfRunID),
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding"}`)
	h.DispatchWorkflow(rec2, req2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("unknown profile status = %d, want 403 (body=%s)", rec2.Code, rec2.Body.String())
	}

	// 3. Repo-scoped foreman trying to dispatch to another repo -> 403 + audit event
	rec3 := httptest.NewRecorder()
	req3 := newDispatchHTTPRequest(t, foremanRunID, mintValidToken(t, secret, foremanRunID),
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding","owner":"acme","repo":"other-repo"}`)
	h.DispatchWorkflow(rec3, req3)
	if rec3.Code != http.StatusForbidden {
		t.Fatalf("cross-repo status = %d, want 403 (body=%s)", rec3.Code, rec3.Body.String())
	}
	var errBody3 dispatchErrorResponse
	if err := json.Unmarshal(rec3.Body.Bytes(), &errBody3); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if errBody3.Code != "repo_scope_exceeded" {
		t.Errorf("code = %q, want repo_scope_exceeded", errBody3.Code)
	}

	if len(disp.calls) != 0 {
		t.Errorf("dispatcher called %d times on forbidden requests, want 0", len(disp.calls))
	}
	if len(ds.audits) != 3 {
		t.Fatalf("audit events = %d, want 3", len(ds.audits))
	}
	for i, ev := range ds.audits {
		if ev.Action != "workflow.dispatch.denied" {
			t.Errorf("audit[%d].Action = %q, want workflow.dispatch.denied", i, ev.Action)
		}
	}
}

func TestBOOP570_DispatchWorkflow_IdempotentAcceptAndValidation(t *testing.T) {
	runID := "boop-coding-foreman-acme-widgets-4444444444"
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {
				ID:             runID,
				TenantID:       "acme",
				InstallationID: 77,
				Owner:          "acme",
				Repo:           "widgets",
				CommitSHA:      "deadbeef1234567890",
				BaseRef:        "main",
				Facet:          store.ProfileCodingForeman,
				WorkflowID:     "dispatch:parent-wf",
			},
		},
		profiles: map[string]store.Profile{
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)
	tok := mintValidToken(t, secret, runID)

	payload := `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding","payload":{"subtask":"api"}}`

	// First dispatch -> 202 Accepted
	rec1 := httptest.NewRecorder()
	h.DispatchWorkflow(rec1, newDispatchHTTPRequest(t, runID, tok, payload))
	if rec1.Code != http.StatusAccepted {
		t.Fatalf("first status = %d, want 202 (body=%s)", rec1.Code, rec1.Body.String())
	}
	var resp1 dispatchResponse
	if err := json.Unmarshal(rec1.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("decode first response: %v", err)
	}
	if resp1.WorkflowID == "" || resp1.RunID == "" || resp1.Status != "accepted" {
		t.Fatalf("unexpected first response: %+v", resp1)
	}

	// Retry with identical request -> same deterministic workflow_id and run_id
	rec2 := httptest.NewRecorder()
	h.DispatchWorkflow(rec2, newDispatchHTTPRequest(t, runID, tok, payload))
	if rec2.Code != http.StatusAccepted {
		t.Fatalf("retry status = %d, want 202 (body=%s)", rec2.Code, rec2.Body.String())
	}
	var resp2 dispatchResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("decode retry response: %v", err)
	}
	if resp2.WorkflowID != resp1.WorkflowID || resp2.RunID != resp1.RunID {
		t.Errorf("retry returned %+v, want identical workflow_id/run_id as %+v", resp2, resp1)
	}

	// Distinct subject produces a distinct workflow_id
	rec3 := httptest.NewRecorder()
	h.DispatchWorkflow(rec3, newDispatchHTTPRequest(t, runID, tok,
		`{"anchor_type":"ticket","anchor_ref":"BOOP-571","facet":"coding"}`))
	if rec3.Code != http.StatusAccepted {
		t.Fatalf("distinct subject status = %d, want 202", rec3.Code)
	}
	var resp3 dispatchResponse
	if err := json.Unmarshal(rec3.Body.Bytes(), &resp3); err != nil {
		t.Fatalf("decode third response: %v", err)
	}
	if resp3.WorkflowID == resp1.WorkflowID {
		t.Errorf("distinct subject collided on workflow_id %q", resp3.WorkflowID)
	}

	// Verify tenant + caller metadata inherited on the enqueued intent
	gotIntent := disp.calls[0].intent
	if gotIntent.TenantID != "acme" || gotIntent.InstallationID != 77 || gotIntent.CallerRunID != runID {
		t.Errorf("inherited caller context mismatch: %+v", gotIntent)
	}
	if gotIntent.Payload["subtask"] != "api" {
		t.Errorf("payload not forwarded: %+v", gotIntent.Payload)
	}

	// Validation failure cases -> 400 with structured field error + audit event
	badBodies := []struct {
		name      string
		body      string
		wantField string
	}{
		{"missing anchor_type", `{"anchor_ref":"BOOP-570","facet":"coding"}`, "anchor_type"},
		{"invalid anchor_type", `{"anchor_type":"issue","anchor_ref":"BOOP-570","facet":"coding"}`, "anchor_type"},
		{"missing anchor_ref", `{"anchor_type":"ticket","facet":"coding"}`, "anchor_ref"},
		{"unknown facet", `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"bogus"}`, "facet"},
		{"mismatched facet and profile", `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding","profile":"triage"}`, "facet"},
		{"owner without repo", `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"coding","owner":"acme"}`, "owner"},
	}
	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, tc.body))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
			}
			var errBody dispatchErrorResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
				t.Fatalf("decode error: %v", err)
			}
			if errBody.Field != tc.wantField {
				t.Errorf("field = %q, want %q", errBody.Field, tc.wantField)
			}
		})
	}
}

func TestBOOP570_DispatchWorkflow_OrchestratorUnavailableAndEnqueueError(t *testing.T) {
	runID := "boop-triage-acme-widgets-5555555555"
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {ID: runID, TenantID: "acme", Owner: "acme", Repo: "widgets", Facet: store.ProfileTriage},
		},
		profiles: map[string]store.Profile{
			store.ProfileTriage: {
				Name:            store.ProfileTriage,
				RepositoryScope: "full",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
	}

	// Nil orchestrator -> 503 + audit event
	hNil, secret := newDispatchTestHandler(t, ds, nil)
	tok := mintValidToken(t, secret, runID)
	rec := httptest.NewRecorder()
	hNil.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok,
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"planning"}`))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil orchestrator status = %d, want 503 (body=%s)", rec.Code, rec.Body.String())
	}
	var errBody dispatchErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if errBody.Code != "orchestrator_unavailable" {
		t.Errorf("code = %q, want orchestrator_unavailable", errBody.Code)
	}

	// Enqueue failure -> 500 + audit event
	failingDisp := &recordingWorkflowDispatcher{err: errors.New("dbos connection lost")}
	hFail, secretFail := newDispatchTestHandler(t, ds, failingDisp)
	rec2 := httptest.NewRecorder()
	hFail.DispatchWorkflow(rec2, newDispatchHTTPRequest(t, runID, mintValidToken(t, secretFail, runID),
		`{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"planning"}`))
	if rec2.Code != http.StatusInternalServerError {
		t.Fatalf("enqueue error status = %d, want 500 (body=%s)", rec2.Code, rec2.Body.String())
	}
	var errBody2 dispatchErrorResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &errBody2); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if errBody2.Code != "enqueue_failed" {
		t.Errorf("code = %q, want enqueue_failed", errBody2.Code)
	}

	// Body over 64 KiB -> 413
	huge := `{"anchor_type":"ticket","anchor_ref":"BOOP-570","facet":"planning","payload":{"blob":"` +
		string(bytes.Repeat([]byte("a"), dispatchMaxBodyBytes+128)) + `"}}`
	rec3 := httptest.NewRecorder()
	hFail.DispatchWorkflow(rec3, newDispatchHTTPRequest(t, runID, mintValidToken(t, secretFail, runID), huge))
	if rec3.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413 (body=%s)", rec3.Code, rec3.Body.String())
	}

	if len(ds.audits) != 3 {
		t.Fatalf("audit events = %d, want 3", len(ds.audits))
	}
	for i, ev := range ds.audits {
		if ev.Action != "workflow.dispatch.failed" {
			t.Errorf("audit[%d].Action = %q, want workflow.dispatch.failed", i, ev.Action)
		}
	}
}

// BOOP-573 (#1083): a coding dispatch naming a plan whose recorded
// coding cost reached the plan's own cap is refused at dispatch; a
// plan under its cap, or with no cap set (record-only), dispatches.
func TestBOOP573_DispatchWorkflow_CodingCostCap(t *testing.T) {
	runID := "<redacted>"
	capUSD := 2.0
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {
				ID:             runID,
				TenantID:       "acme",
				InstallationID: 77,
				Owner:          "acme",
				Repo:           "widgets",
				CommitSHA:      "deadbeef1234567890",
				BaseRef:        "main",
				Facet:          store.ProfileCodingForeman,
				WorkflowID:     "dispatch:parent-wf",
			},
		},
		profiles: map[string]store.Profile{
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
		planCosts: map[string]fakePlanCost{
			"plan-spent":    {recorded: 2.0, capUSD: &capUSD},
			"plan-open":     {recorded: 0.5, capUSD: &capUSD},
			"plan-uncapped": {recorded: 99.0},
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)
	tok := mintValidToken(t, secret, runID)

	body := func(planID string) string {
		return `{"anchor_type":"ticket","anchor_ref":"BOOP-573","facet":"coding","payload":{"plan_id":"` + planID + `"}}`
	}

	// At cap -> refused, nothing enqueued, denial audited.
	rec := httptest.NewRecorder()
	h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body("plan-spent")))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("at-cap status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "cost_cap_exceeded") {
		t.Fatalf("at-cap body = %s, want cost_cap_exceeded", rec.Body.String())
	}
	if len(disp.calls) != 0 {
		t.Fatalf("at-cap dispatch enqueued %d calls, want 0", len(disp.calls))
	}

	// Under cap -> accepted.
	rec = httptest.NewRecorder()
	h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body("plan-open")))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("under-cap status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	if len(disp.calls) != 1 {
		t.Fatalf("under-cap dispatch enqueued %d calls, want 1", len(disp.calls))
	}

	// No cap recorded (record-only) -> accepted regardless of spend.
	rec = httptest.NewRecorder()
	h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body("plan-uncapped")))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("uncapped status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}
	if len(disp.calls) != 2 {
		t.Fatalf("uncapped dispatch enqueued %d calls total, want 2", len(disp.calls))
	}

	// Unknown plan named in the payload -> refused fail-closed (404),
	// nothing enqueued: an uncapped dispatch would spend against a
	// plan that can never record the cost (#1083 review F1).
	rec = httptest.NewRecorder()
	h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body("plan-ghost")))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown-plan status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "plan_not_found") {
		t.Fatalf("unknown-plan body = %s, want plan_not_found", rec.Body.String())
	}
	if len(disp.calls) != 2 {
		t.Fatalf("unknown-plan dispatch enqueued %d calls total, want still 2", len(disp.calls))
	}
}

// BOOP-574 (#1084): the approval gate refuses coder dispatch against
// a plan the tenant has not approved (ready) or that has halted,
// fail-closed and without enqueueing; approved and in-flight plans
// dispatch.
func TestBOOP574_DispatchApprovalGate(t *testing.T) {
	runID := "boop-coding-foreman-acme-widgets-0000000574"
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {
				ID:             runID,
				TenantID:       "acme",
				InstallationID: 77,
				Owner:          "acme",
				Repo:           "widgets",
				CommitSHA:      "deadbeef1234567890",
				BaseRef:        "main",
				Facet:          store.ProfileCodingForeman,
				WorkflowID:     "dispatch:parent-wf",
			},
		},
		profiles: map[string]store.Profile{
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
		planCosts: map[string]fakePlanCost{
			"plan-ready":    {recorded: 0},
			"plan-halted":   {recorded: 0},
			"plan-approved": {recorded: 0},
			"plan-flying":   {recorded: 0},
		},
		planStatuses: map[string]string{
			"plan-ready":    string(store.PlanStatusReady),
			"plan-halted":   string(store.PlanStatusHalted),
			"plan-approved": string(store.PlanStatusApproved),
			"plan-flying":   string(store.PlanStatusInFlight),
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)
	tok := mintValidToken(t, secret, runID)
	body := func(planID string) string {
		return `{"anchor_type":"ticket","anchor_ref":"BOOP-574","facet":"coding","payload":{"plan_id":"` + planID + `","plan_item_id":"item-1"}}`
	}
	cases := []struct {
		planID string
		status int
		code   string
		calls  int
	}{
		{"plan-ready", http.StatusForbidden, "plan_not_approved", 0},
		{"plan-halted", http.StatusForbidden, "plan_halted", 0},
		{"plan-approved", http.StatusAccepted, "", 1},
		{"plan-flying", http.StatusAccepted, "", 2},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body(tc.planID)))
		if rec.Code != tc.status {
			t.Fatalf("%s status = %d, want %d (body=%s)", tc.planID, rec.Code, tc.status, rec.Body.String())
		}
		if tc.code != "" && !strings.Contains(rec.Body.String(), tc.code) {
			t.Fatalf("%s body = %s, want %s", tc.planID, rec.Body.String(), tc.code)
		}
		if len(disp.calls) != tc.calls {
			t.Fatalf("%s: enqueued %d calls total, want %d", tc.planID, len(disp.calls), tc.calls)
		}
	}
}

// BOOP-574 (round-1 F3): a dispatch carrying a per-round idempotency
// key names a new run (attempt derived deterministically from the
// key), the same key converges on the same run, and the empty-key
// legacy identity is unchanged.
func TestBOOP574_DispatchIdempotencyKeyIdentity(t *testing.T) {
	base := DispatchIntent{
		TenantID:   "acme",
		Owner:      "acme",
		Repo:       "widgets",
		AnchorType: "ticket",
		AnchorRef:  "item-1",
		Facet:      store.ProfileCoding,
		Workflow:   store.ProfileCoding,
		HeadSHA:    "aaaaaaa111111111111111111111111111111111",
	}
	if base.attempt() != 0 {
		t.Fatalf("empty-key attempt = %d, want 0 (legacy identity)", base.attempt())
	}
	legacy := base.RunID()
	wantLegacy := store.BuildJobName(store.JobIdentity{
		TenantID: "acme", Facet: store.ProfileCoding, Owner: "acme", Repo: "widgets",
		AnchorType: "ticket", AnchorRef: "item-1", SHA: base.HeadSHA, Attempt: 0,
	})
	if legacy != wantLegacy {
		t.Fatalf("empty-key RunID = %q, want legacy %q", legacy, wantLegacy)
	}

	retry1 := base
	retry1.IdempotencyKey = "retry/plan-1/item-1/aaaaaaa111111111111111111111111111111111/2"
	retry2 := base
	retry2.IdempotencyKey = "retry/plan-1/item-1/aaaaaaa111111111111111111111111111111111/3"
	if retry1.attempt() == 0 || retry2.attempt() == 0 {
		t.Fatalf("keyed attempts = %d/%d, want non-zero", retry1.attempt(), retry2.attempt())
	}
	if retry1.RunID() == legacy || retry2.RunID() == legacy {
		t.Fatalf("keyed RunID collided with the legacy run: %q %q", retry1.RunID(), retry2.RunID())
	}
	if retry1.RunID() == retry2.RunID() {
		t.Fatalf("distinct retry keys produced the same run %q", retry1.RunID())
	}
	again := retry1
	if again.RunID() != retry1.RunID() {
		t.Fatalf("same key RunID = %q, want deterministic %q", again.RunID(), retry1.RunID())
	}
	// The executor's Job identity must match the endpoint's RunID:
	// attempt-derived JobName equals RunID for the same intent.
	executorIntent := ReviewIntent{
		TenantID: base.TenantID, Owner: base.Owner, Repo: base.Repo,
		Profile: base.Facet, AnchorType: base.AnchorType, AnchorRef: base.AnchorRef,
		HeadSHA: retry1.identitySHA(), Attempt: retry1.attempt(),
	}
	if executorIntent.JobName() != retry1.RunID() {
		t.Fatalf("executor job name = %q, want dispatch run id %q", executorIntent.JobName(), retry1.RunID())
	}

	// Round-1 F1: the same key converges even when the live head
	// read differs between executions — identity inputs come from
	// the key, not the head, for RunID, WorkflowID, and JobName.
	replayed := retry1
	replayed.HeadSHA = "eeeeeee5555555555555555555555555555555"
	if replayed.RunID() != retry1.RunID() {
		t.Fatalf("same key differing head RunID = %q, want converged %q", replayed.RunID(), retry1.RunID())
	}
	if replayed.WorkflowID() != retry1.WorkflowID() {
		t.Fatalf("same key differing head WorkflowID = %q, want converged %q", replayed.WorkflowID(), retry1.WorkflowID())
	}
	replayedExecutor := executorIntent
	replayedExecutor.HeadSHA = replayed.identitySHA()
	if replayedExecutor.JobName() != retry1.RunID() {
		t.Fatalf("replayed executor job name = %q, want converged %q", replayedExecutor.JobName(), retry1.RunID())
	}
	// Unkeyed identity still follows the live head (legacy).
	unkeyed2 := base
	unkeyed2.HeadSHA = "eeeeeee5555555555555555555555555555555"
	if unkeyed2.RunID() == legacy {
		t.Fatalf("unkeyed differing head collided with legacy run %q", legacy)
	}
}

// BOOP-574 (round-1 F2): a whitespace-only idempotency_key is a 400
// validation refusal (audited like other validation denials), never
// a silent degrade to the legacy attempt-0 identity.
func TestBOOP574_DispatchBlankIdempotencyKeyRefused(t *testing.T) {
	runID := "boop-coding-foreman-acme-widgets-0000000575"
	ds := &fakeDispatchStore{
		runs: map[string]store.Run{
			runID: {
				ID:             runID,
				TenantID:       "acme",
				InstallationID: 77,
				Owner:          "acme",
				Repo:           "widgets",
				CommitSHA:      "deadbeef1234567890",
				BaseRef:        "main",
				Facet:          store.ProfileCodingForeman,
				WorkflowID:     "dispatch:parent-wf",
			},
		},
		profiles: map[string]store.Profile{
			store.ProfileCodingForeman: {
				Name:            store.ProfileCodingForeman,
				RepositoryScope: "repo",
				EnabledTools:    []string{store.ToolWorkflowDispatch},
			},
		},
	}
	disp := &recordingWorkflowDispatcher{}
	h, secret := newDispatchTestHandler(t, ds, disp)
	tok := mintValidToken(t, secret, runID)
	body := `{"anchor_type":"ticket","anchor_ref":"BOOP-574","facet":"coding","idempotency_key":"   ","payload":{"plan_id":"plan-1","plan_item_id":"item-1"}}`
	rec := httptest.NewRecorder()
	h.DispatchWorkflow(rec, newDispatchHTTPRequest(t, runID, tok, body))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("blank-key status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "idempotency_key") {
		t.Fatalf("blank-key body = %s, want idempotency_key named", rec.Body.String())
	}
	if len(disp.calls) != 0 {
		t.Fatalf("blank-key dispatch enqueued %d calls, want 0", len(disp.calls))
	}
}
