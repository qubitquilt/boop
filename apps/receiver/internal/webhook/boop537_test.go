package webhook

// BOOP-537 (#1047): GitHub `issues` webhook ingress.
//
// Proves that X-GitHub-Event: issues deliveries are:
//   - HMAC-verified (bad signatures 401 without recording);
//   - recorded durably in webhook_events with issue subject
//     coordinates (subject_type="issue", subject_ref="<number>",
//     pr_number=nil);
//   - routed through routing_rules to the disabled issues -> triage
//     default rule, acked 202 with status "routing_disabled", without
//     enqueuing a workflow, creating a K8s Job, or writing a prs row;
//   - failed closed (500) if an enabled rule points at a missing
//     profile.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func issuesBody(t *testing.T, owner, repo string, number int, action, title string, installationID int64) string {
	t.Helper()
	payload := map[string]any{
		"action": action,
		"issue": map[string]any{
			"number": number,
			"title":  title,
			"state":  "open",
			"labels": []map[string]any{{"name": "bug"}},
		},
		"repository": map[string]any{
			"name":  repo,
			"owner": map[string]any{"login": owner},
		},
		"sender": map[string]any{
			"login": "alice",
			"id":    42,
		},
		"installation": map[string]any{
			"id": installationID,
		},
	}
	b, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal issues payload: %v", err)
	}
	return string(b)
}

func TestBOOP537_IssuesWebhookRecordedAndAckedDisabled(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	if err := st.SeedRoutingRules(ctx, DefaultRoutingRules()); err != nil {
		t.Fatalf("seed default routing rules: %v", err)
	}

	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9910)

	// Confirm the seeded default row is issues -> triage (enabled = true, BOOP-571).
	rule, err := st.GetRoutingRule(ctx, "", eventIssues)
	if err != nil {
		t.Fatalf("get default issues routing rule: %v", err)
	}
	if rule.ProfileName != store.ProfileTriage || !rule.Enabled {
		t.Fatalf("default issues rule = (%q, enabled=%v), want (%q, enabled=true)",
			rule.ProfileName, rule.Enabled, store.ProfileTriage)
	}

	// Attach a recording workflow dispatcher so we verify the enabled default
	// upserts the ticket BEFORE enqueueing triage and no longer refuses.
	recDisp := &recordingWorkflowDispatcher{}
	h.SetWorkflowDispatcher(recDisp)

	body := issuesBody(t, "acme", "boop", 314, "opened", "Webhook triage test", 9910)
	const deliveryID = "delivery-boop537-issues-1"
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssues)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	var ack map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack["status"] != "enqueued" {
		t.Errorf("ack status = %v, want enqueued (body=%s)", ack["status"], w.Body.String())
	}
	if ack["delivery"] != deliveryID {
		t.Errorf("ack delivery = %v, want %q", ack["delivery"], deliveryID)
	}

	// Ticket must be recorded BEFORE triage starts.
	tk, err := st.GetTicketByExternalID(ctx, "acme", store.TicketSourceGitHubIssue, "acme/boop#314")
	if err != nil {
		t.Fatalf("ticket was not recorded before triage dispatch: %v", err)
	}
	if tk.State != store.TicketStateNew {
		t.Errorf("ticket state = %q, want %q", tk.State, store.TicketStateNew)
	}

	// Exactly one triage workflow dispatched, anchored to the ticket.
	if len(recDisp.calls) != 1 {
		t.Fatalf("dispatched triage intents = %d, want 1", len(recDisp.calls))
	}
	gotIntent := recDisp.calls[0].intent
	if gotIntent.Facet != store.ProfileTriage || gotIntent.Workflow != store.ProfileTriage {
		t.Errorf("intent facet/workflow = %q/%q, want triage/triage", gotIntent.Facet, gotIntent.Workflow)
	}
	if gotIntent.AnchorType != string(store.AnchorTypeTicket) || gotIntent.AnchorRef != tk.ID {
		t.Errorf("intent anchor = %q/%q, want ticket/%q", gotIntent.AnchorType, gotIntent.AnchorRef, tk.ID)
	}

	// No PR review workflow enqueued and no K8s Job created directly.
	if enq.len() != 0 {
		t.Fatalf("enqueued PR review workflows = %d, want 0", enq.len())
	}
	assertNoJobsCreated(t, kube)

	// No prs row written for an issues delivery.
	if _, err := st.GetPR(ctx, "acme", "acme", "boop", 314); !errors.Is(err, store.ErrUnknownPR) {
		t.Fatalf("GetPR for issues delivery = %v, want ErrUnknownPR", err)
	}

	// `edited` refreshes the ticket record and body_digest without enqueueing
	// another triage run.
	editedBody := issuesBodyWithContent(
		t, "acme", "boop", 314, "edited",
		"Webhook triage test (edited)",
		"Updated body text after edit.",
		"https://github.com/acme/boop/issues/314",
		9910,
	)
	reqEdit := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(editedBody))
	reqEdit.SetPathValue("slug", "acme")
	reqEdit.Header.Set("X-GitHub-Event", eventIssues)
	reqEdit.Header.Set("X-GitHub-Delivery", "delivery-boop537-issues-edited")
	reqEdit.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(editedBody)))
	wEdit := httptest.NewRecorder()
	h.HandleTenantWebhook(wEdit, reqEdit)
	if wEdit.Code != http.StatusAccepted {
		t.Fatalf("edited status = %d, want 202; body = %s", wEdit.Code, wEdit.Body.String())
	}
	var ackEdit map[string]any
	if err := json.Unmarshal(wEdit.Body.Bytes(), &ackEdit); err != nil {
		t.Fatalf("decode edited ack: %v", err)
	}
	if ackEdit["status"] != "ticket_updated" {
		t.Errorf("edited ack status = %v, want ticket_updated", ackEdit["status"])
	}
	if len(recDisp.calls) != 1 {
		t.Fatalf("edited delivery should not enqueue triage: got %d calls, want 1", len(recDisp.calls))
	}
	tkAfterEdit, err := st.GetTicket(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("get ticket after edit: %v", err)
	}
	if tkAfterEdit.BodyDigest != store.ComputeTicketBodyDigest("Updated body text after edit.") {
		t.Errorf("body_digest not updated on edit: got %q", tkAfterEdit.BodyDigest)
	}

	// `reopened` enqueues triage again.
	reopenBody := issuesBody(t, "acme", "boop", 314, "reopened", "Webhook triage test (edited)", 9910)
	reqReopen := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(reopenBody))
	reqReopen.SetPathValue("slug", "acme")
	reqReopen.Header.Set("X-GitHub-Event", eventIssues)
	reqReopen.Header.Set("X-GitHub-Delivery", "delivery-boop537-issues-reopened")
	reqReopen.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(reopenBody)))
	wReopen := httptest.NewRecorder()
	h.HandleTenantWebhook(wReopen, reqReopen)
	if wReopen.Code != http.StatusAccepted {
		t.Fatalf("reopened status = %d, want 202; body = %s", wReopen.Code, wReopen.Body.String())
	}
	if len(recDisp.calls) != 2 {
		t.Fatalf("reopened delivery should enqueue triage: got %d calls, want 2", len(recDisp.calls))
	}

	// Tenant override disabling issues still refuses cleanly with routing_disabled.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "acme",
		EventType:   eventIssues,
		ProfileName: store.ProfileTriage,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("disable issues for acme: %v", err)
	}
	disabledBody := issuesBody(t, "acme", "boop", 318, "opened", "Tenant disabled issues", 9910)
	reqDis := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(disabledBody))
	reqDis.SetPathValue("slug", "acme")
	reqDis.Header.Set("X-GitHub-Event", eventIssues)
	reqDis.Header.Set("X-GitHub-Delivery", "delivery-boop537-issues-disabled")
	reqDis.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(disabledBody)))
	wDis := httptest.NewRecorder()
	h.HandleTenantWebhook(wDis, reqDis)
	if wDis.Code != http.StatusAccepted {
		t.Fatalf("disabled status = %d, want 202; body = %s", wDis.Code, wDis.Body.String())
	}
	var ackDis map[string]any
	if err := json.Unmarshal(wDis.Body.Bytes(), &ackDis); err != nil {
		t.Fatalf("decode disabled ack: %v", err)
	}
	if ackDis["status"] != "routing_disabled" {
		t.Errorf("disabled ack status = %v, want routing_disabled", ackDis["status"])
	}
	if len(recDisp.calls) != 2 {
		t.Fatalf("disabled route dispatched an extra triage workflow: got %d", len(recDisp.calls))
	}
	tkDis, err := st.GetTicketByExternalID(ctx, "acme", store.TicketSourceGitHubIssue, "acme/boop#318")
	if err != nil {
		t.Fatalf("disabled route ticket: %v", err)
	}
	if tkDis.State != store.TicketStateNotRun {
		t.Errorf("disabled route ticket state = %q, want %q", tkDis.State, store.TicketStateNotRun)
	}

	// Durable webhook_events row recorded with issue subject coordinates.
	ev, err := st.GetWebhookEvent(ctx, deliveryID)
	if err != nil {
		t.Fatalf("get webhook event: %v", err)
	}
	if ev.EventType != eventIssues {
		t.Errorf("event_type = %q, want %q", ev.EventType, eventIssues)
	}
	if ev.TenantID != "acme" {
		t.Errorf("tenant_id = %q, want acme", ev.TenantID)
	}
	if ev.InstallationID != 9910 {
		t.Errorf("installation_id = %d, want 9910", ev.InstallationID)
	}
	if ev.SubjectType != "issue" || ev.SubjectRef != "314" {
		t.Errorf("subject = %q/%q, want issue/314", ev.SubjectType, ev.SubjectRef)
	}
	if ev.PRNumber != nil {
		t.Errorf("pr_number = %v, want nil for issues event", *ev.PRNumber)
	}
	if ev.HeadSHA != "" || ev.CommentParent != "" {
		t.Errorf("unexpected PR/comment coords: head_sha=%q comment_parent=%q", ev.HeadSHA, ev.CommentParent)
	}
	if ev.HMACOutcome != store.WebhookHMACVerified {
		t.Errorf("hmac_outcome = %q, want %q", ev.HMACOutcome, store.WebhookHMACVerified)
	}
	if ev.Outcome != store.WebhookEventCompleted {
		t.Errorf("outcome = %q, want %q", ev.Outcome, store.WebhookEventCompleted)
	}
	if ev.Payload == "" {
		t.Errorf("payload was not recorded")
	}

	// Redelivery with the same delivery ID is acked as duplicate.
	req2 := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req2.SetPathValue("slug", "acme")
	req2.Header.Set("X-GitHub-Event", eventIssues)
	req2.Header.Set("X-GitHub-Delivery", deliveryID)
	req2.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w2 := httptest.NewRecorder()
	h.HandleTenantWebhook(w2, req2)

	if w2.Code != http.StatusAccepted {
		t.Fatalf("redelivery status = %d, want 202; body = %s", w2.Code, w2.Body.String())
	}
	var ack2 map[string]any
	if err := json.Unmarshal(w2.Body.Bytes(), &ack2); err != nil {
		t.Fatalf("decode redelivery ack: %v", err)
	}
	if ack2["status"] != "duplicate" {
		t.Errorf("redelivery ack status = %v, want duplicate", ack2["status"])
	}
}

func TestBOOP537_IssuesWebhookBadSignatureRejectedWithoutRecording(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9911)

	body := issuesBody(t, "acme", "boop", 315, "opened", "Bad sig", 9911)
	const deliveryID = "delivery-boop537-badsig"
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssues)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("wrong-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401; body = %s", w.Code, w.Body.String())
	}
	if _, err := st.GetWebhookEvent(ctx, deliveryID); !errors.Is(err, store.ErrUnknownWebhookEvent) {
		t.Fatalf("bad-signature delivery was recorded: %v", err)
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued workflows = %d, want 0", enq.len())
	}
	assertNoJobsCreated(t, kube)
}

func TestBOOP537_IssuesWebhookMalformedPayloadReturns400AndStaysRetryable(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9912)

	body := fmt.Sprintf(`{"action":"opened","installation":{"id":%d}}`, 9912)
	const deliveryID = "delivery-boop537-malformed"
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssues)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", w.Code, w.Body.String())
	}
	ev, err := st.GetWebhookEvent(ctx, deliveryID)
	if err != nil {
		t.Fatalf("get webhook event: %v", err)
	}
	if ev.Outcome != store.WebhookEventFailed {
		t.Errorf("outcome = %q, want %q", ev.Outcome, store.WebhookEventFailed)
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued workflows = %d, want 0", enq.len())
	}
	assertNoJobsCreated(t, kube)
}

func TestBOOP537_IssuesWebhookFailsClosedWhenEnabledRulePointsAtMissingProfile(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9913)

	// Confirm the store refuses to save an enabled platform rule pointing
	// at a profile that does not exist yet (every facet is seeded
	// since v82, so the case names a profile the platform does not ship).
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "",
		EventType:   eventIssues,
		ProfileName: "no-such-profile",
		Enabled:     true,
	}); !errors.Is(err, store.ErrUnknownProfile) {
		t.Fatalf("UpsertRoutingRule enabled issues->no-such-profile = %v, want ErrUnknownProfile", err)
	}
	// Confirm a tenant cannot repoint issues to another profile.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "acme",
		EventType:   eventIssues,
		ProfileName: store.ProfilePlanning,
		Enabled:     true,
	}); !errors.Is(err, store.ErrRoutingBoundViolation) {
		t.Fatalf("UpsertRoutingRule tenant repoint issues->planning = %v, want ErrRoutingBoundViolation", err)
	}

	// Simulate a dangling enabled row in Postgres pointing at a missing profile
	// and verify ingress fails closed with 500 without enqueuing or writing prs.
	if _, err := st.DB().ExecContext(ctx, `
		INSERT INTO routing_rules (tenant_id, event_type, profile_name, enabled)
		VALUES ('acme', 'issues', 'missing-profile', TRUE)
		ON CONFLICT (tenant_id, event_type) DO UPDATE SET profile_name = 'missing-profile', enabled = TRUE
	`); err != nil {
		t.Fatalf("inject dangling enabled issues->missing-profile row: %v", err)
	}

	body := issuesBody(t, "acme", "boop", 316, "opened", "Dangling profile", 9913)
	const deliveryID = "delivery-boop537-dangling"
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssues)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500; body = %s", w.Code, w.Body.String())
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued workflows = %d, want 0", enq.len())
	}
	assertNoJobsCreated(t, kube)
	if _, err := st.GetPR(ctx, "acme", "acme", "boop", 316); !errors.Is(err, store.ErrUnknownPR) {
		t.Fatalf("GetPR for failed issues delivery = %v, want ErrUnknownPR", err)
	}
	ev, err := st.GetWebhookEvent(ctx, deliveryID)
	if err != nil {
		t.Fatalf("get webhook event: %v", err)
	}
	if ev.Outcome != store.WebhookEventFailed {
		t.Errorf("outcome = %q, want %q", ev.Outcome, store.WebhookEventFailed)
	}
}

func TestBOOP537_IssuesWebhookWithoutSeedFallsBackToEnabledTriageDefault(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9914)

	body := issuesBody(t, "acme", "boop", 317, "opened", "Unseeded fallback", 9914)
	const deliveryID = "delivery-boop537-unseeded"
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssues)
	req.Header.Set("X-GitHub-Delivery", deliveryID)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	var ack map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack["status"] != "accepted" {
		t.Errorf("ack status = %v, want accepted", ack["status"])
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued PR review workflows = %d, want 0", enq.len())
	}
	assertNoJobsCreated(t, kube)
	if _, err := st.GetPR(ctx, "acme", "acme", "boop", 317); !errors.Is(err, store.ErrUnknownPR) {
		t.Fatalf("GetPR = %v, want ErrUnknownPR", err)
	}
	tk, err := st.GetTicketByExternalID(ctx, "acme", store.TicketSourceGitHubIssue, "acme/boop#317")
	if err != nil {
		t.Fatalf("ticket recorded on enabled triage default: %v", err)
	}
	if tk.State != store.TicketStateNew {
		t.Errorf("ticket state = %q, want %q", tk.State, store.TicketStateNew)
	}
}
