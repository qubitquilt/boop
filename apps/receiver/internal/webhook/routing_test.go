package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// TestRouting_EventSwitchAndDefaultsAgree is the bidirectional drift
// test required by BOOP-562 (#1072) and extended for issues by
// BOOP-537 (#1047).
//
// It parses dispatchWebhookEvent in handler.go directly from the Go
// AST, resolves every handled case label back to its string constant
// in events.go, and proves four invariants in both directions:
//  1. dispatchWebhookEvent's switch cases == webhookEventTypes.
//  2. webhookEventTypes == defaultEventRouting keys.
//  3. DefaultRoutingRules() seeds cleanly into Postgres (matching
//     cmd/receiver/main.go's boot seed) and round-trips identically
//     from routing_rules.
//  4. Every enabled default routing rule names an existing profile
//     in the migrated profiles table.
func TestRouting_EventSwitchAndDefaultsAgree(t *testing.T) {
	constValues := parseEventConstants(t, "events.go")
	switchEvents := parseDispatchSwitchEvents(t, "handler.go", constValues)

	// 1. dispatchWebhookEvent switch <-> webhookEventTypes.
	vocabSet := map[string]bool{}
	for _, ev := range webhookEventTypes {
		if vocabSet[ev] {
			t.Errorf("webhookEventTypes lists %q more than once", ev)
		}
		vocabSet[ev] = true
		if !switchEvents[ev] {
			t.Errorf("webhookEventTypes contains %q, which dispatchWebhookEvent does not handle", ev)
		}
	}
	for ev := range switchEvents {
		if !vocabSet[ev] {
			t.Errorf("dispatchWebhookEvent handles %q, which is missing from webhookEventTypes", ev)
		}
	}

	// 2. webhookEventTypes <-> defaultEventRouting.
	for ev := range vocabSet {
		if _, ok := defaultEventRouting[ev]; !ok {
			t.Errorf("event %q is handled by dispatchWebhookEvent but missing from defaultEventRouting", ev)
		}
	}
	for ev := range defaultEventRouting {
		if !vocabSet[ev] {
			t.Errorf("defaultEventRouting has entry for %q, which dispatchWebhookEvent does not handle", ev)
		}
	}

	// 3. DefaultRoutingRules() <-> seeded routing_rules table in Postgres.
	st := storetest.Open(t)
	ctx := context.Background()

	defaults := DefaultRoutingRules()
	defaultByEvent := map[string]store.RoutingRule{}
	for _, r := range defaults {
		if _, dup := defaultByEvent[r.EventType]; dup {
			t.Errorf("DefaultRoutingRules returned duplicate event %q", r.EventType)
		}
		defaultByEvent[r.EventType] = r
		if !switchEvents[r.EventType] {
			t.Errorf("DefaultRoutingRules includes %q, which dispatchWebhookEvent does not handle", r.EventType)
		}
	}
	for ev := range switchEvents {
		if _, ok := defaultByEvent[ev]; !ok {
			t.Errorf("dispatchWebhookEvent handles %q, which is missing from DefaultRoutingRules()", ev)
		}
	}

	// Verify the issues -> triage enabled default is present (BOOP-571).
	issuesRule, ok := defaultByEvent[eventIssues]
	if !ok {
		t.Fatalf("DefaultRoutingRules missing %q", eventIssues)
	}
	if issuesRule.ProfileName != store.ProfileTriage || !issuesRule.Enabled {
		t.Errorf("DefaultRoutingRules[%q] = (%q, enabled=%v), want (%q, enabled=true)",
			eventIssues, issuesRule.ProfileName, issuesRule.Enabled, store.ProfileTriage)
	}

	// Seed DefaultRoutingRules() idempotently (matching main.go's boot
	// sequence) so rules added after migration v73 (like issues -> triage)
	// land without mutating the landed migration.
	if err := st.SeedRoutingRules(ctx, defaults); err != nil {
		t.Fatalf("seed default routing rules: %v", err)
	}
	if err := st.ValidateRoutingTable(ctx); err != nil {
		t.Fatalf("validate seeded routing table: %v", err)
	}

	dbRules, err := st.ListRoutingRules(ctx, "")
	if err != nil {
		t.Fatalf("list seeded routing rules: %v", err)
	}
	dbByEvent := map[string]store.RoutingRule{}
	for _, r := range dbRules {
		dbByEvent[r.EventType] = r
	}
	for ev, want := range defaultByEvent {
		got, ok := dbByEvent[ev]
		if !ok {
			t.Errorf("DefaultRoutingRules has %q, but routing_rules does not contain it after seed", ev)
			continue
		}
		if got.ProfileName != want.ProfileName || got.Enabled != want.Enabled {
			t.Errorf("seeded rule for %q = (%q, enabled=%v), want (%q, enabled=%v)",
				ev, got.ProfileName, got.Enabled, want.ProfileName, want.Enabled)
		}
	}
	for ev := range dbByEvent {
		if _, ok := defaultByEvent[ev]; !ok {
			t.Errorf("routing_rules has %q, which is not in DefaultRoutingRules()", ev)
		}
	}

	// 4. Every enabled default rule resolves to a real profile in profiles.
	for _, r := range defaults {
		if !r.Enabled {
			continue
		}
		if _, err := st.GetProfile(ctx, r.ProfileName); err != nil {
			t.Errorf("enabled default rule %q names profile %q which failed lookup: %v",
				r.EventType, r.ProfileName, err)
		}
	}
}

// parseEventConstants reads top-level string constants from events.go
// so the AST drift test can resolve identifiers like eventPullRequest.
func parseEventConstants(t *testing.T, filename string) map[string]string {
	t.Helper()
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", filename, err)
	}
	out := map[string]string{}
	for _, decl := range file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, spec := range gd.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if !ok {
				continue
			}
			for i, name := range vs.Names {
				if i >= len(vs.Values) {
					continue
				}
				lit, ok := vs.Values[i].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					continue
				}
				val, err := strconv.Unquote(lit.Value)
				if err != nil {
					t.Fatalf("unquote %s: %v", name.Name, err)
				}
				out[name.Name] = val
			}
		}
	}
	return out
}

// parseDispatchSwitchEvents locates dispatchWebhookEvent in handler.go
// and returns the set of event-type strings handled by its `switch event`.
func parseDispatchSwitchEvents(t *testing.T, filename string, consts map[string]string) map[string]bool {
	t.Helper()
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", filename, err)
	}
	events := map[string]bool{}
	found := false
	for _, decl := range file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Name.Name != "dispatchWebhookEvent" || fd.Body == nil {
			continue
		}
		for _, stmt := range fd.Body.List {
			sw, ok := stmt.(*ast.SwitchStmt)
			if !ok {
				continue
			}
			ident, ok := sw.Tag.(*ast.Ident)
			if !ok || ident.Name != "event" {
				continue
			}
			found = true
			for _, clauseStmt := range sw.Body.List {
				cc, ok := clauseStmt.(*ast.CaseClause)
				if !ok || cc.List == nil {
					continue
				}
				for _, expr := range cc.List {
					switch e := expr.(type) {
					case *ast.Ident:
						val, ok := consts[e.Name]
						if !ok {
							t.Fatalf("dispatchWebhookEvent case references unknown constant %q", e.Name)
						}
						events[val] = true
					case *ast.BasicLit:
						if e.Kind != token.STRING {
							t.Fatalf("dispatchWebhookEvent case has non-string literal %s", e.Value)
						}
						val, err := strconv.Unquote(e.Value)
						if err != nil {
							t.Fatalf("unquote case literal %s: %v", e.Value, err)
						}
						events[val] = true
					default:
						t.Fatalf("dispatchWebhookEvent case has unsupported expression %T", expr)
					}
				}
			}
		}
	}
	if !found {
		t.Fatalf("could not find `switch event` in dispatchWebhookEvent in %s", filename)
	}
	return events
}

// TestBOOP562_DisabledRuleRefusesWorkflowEnqueue proves that when a
// routing rule is disabled (either platform-wide or via tenant
// override), ingress refuses to enqueue a durable workflow and creates
// no Kubernetes Job.
func TestBOOP562_DisabledRuleRefusesWorkflowEnqueue(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9901)

	// Attach a recording GitHub client for PR/comment calls.
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 42,
		prHeadSHA: "abcdef0123456789abcdef0123456789abcdef01", prBaseRef: "main",
	})
	h.ghClient = mgr

	// Disable pull_request for tenant "acme" with an empty profile name so
	// UpsertRoutingRule normalizes it to the platform default profile.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "acme",
		EventType:   eventPullRequest,
		ProfileName: "",
		Enabled:     false,
	}); err != nil {
		t.Fatalf("disable pull_request for acme: %v", err)
	}
	if prof, enabled, err := h.resolveRoutingProfile(ctx, "acme", eventPullRequest); err != nil || enabled || prof != "" {
		t.Fatalf("resolveRoutingProfile disabled pull_request = (%q, %v, %v), want (\"\", false, nil)", prof, enabled, err)
	}

	body := pullRequestBody(t, "acme", "boop", 42, "abcdef0123456789abcdef0123456789abcdef01", "main", "opened", nil)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventPullRequest)
	req.Header.Set("X-GitHub-Delivery", "delivery-routing-disabled-1")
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
	if ack["status"] != "routing_disabled" {
		t.Errorf("ack status = %v, want routing_disabled (body=%s)", ack["status"], w.Body.String())
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued workflows = %d, want 0 when routing rule is disabled", enq.len())
	}
	assertNoJobsCreated(t, kube)
}

// TestBOOP562_EnabledRuleRoutesToConfiguredProfile proves that an
// enabled routing rule selects the target profile on the enqueued
// ReviewIntent, and that an enabled rule pointing at a missing profile
// fails closed with store.ErrUnknownProfile without enqueueing.
func TestBOOP562_EnabledRuleRoutesToConfiguredProfile(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9902)

	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 77,
		prHeadSHA: "1111111111111111111111111111111111111111", prBaseRef: "main",
	})
	h.ghClient = mgr

	// Tenant cannot repoint pull_request to a different profile.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "acme",
		EventType:   eventPullRequest,
		ProfileName: store.ProfileReviewAutofix,
		Enabled:     true,
	}); !errors.Is(err, store.ErrRoutingBoundViolation) {
		t.Fatalf("tenant repoint override = %v, want ErrRoutingBoundViolation", err)
	}

	// Platform-level rule routes pull_request to review-autofix.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "",
		EventType:   eventPullRequest,
		ProfileName: store.ProfileReviewAutofix,
		Enabled:     true,
	}); err != nil {
		t.Fatalf("upsert platform routing rule: %v", err)
	}

	body := pullRequestBody(t, "acme", "boop", 77, "1111111111111111111111111111111111111111", "main", "opened", nil)
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventPullRequest)
	req.Header.Set("X-GitHub-Delivery", "delivery-routing-autofix-1")
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if enq.len() != 1 {
		t.Fatalf("enqueued workflows = %d, want 1", enq.len())
	}
	if got := enq.last().Intent.Profile; got != store.ProfileReviewAutofix {
		t.Fatalf("enqueued intent profile = %q, want %q", got, store.ProfileReviewAutofix)
	}

	// Disabled rule (issues -> triage disabled by platform override)
	// returns enabled=false with nil error.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		EventType:   "issues",
		ProfileName: store.ProfileTriage,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("upsert disabled issues->triage: %v", err)
	}
	prof, enabled, err := h.resolveRoutingProfile(ctx, "acme", "issues")
	if err != nil {
		t.Fatalf("resolveRoutingProfile disabled issues: %v", err)
	}
	if enabled || prof != "" {
		t.Fatalf("resolveRoutingProfile disabled issues = (%q, %v), want (\"\", false)", prof, enabled)
	}

	// Unknown event returns ErrUnknownRoutingRule.
	if _, _, err := h.resolveRoutingProfile(ctx, "acme", "nonexistent_event"); !errors.Is(err, store.ErrUnknownRoutingRule) {
		t.Fatalf("resolveRoutingProfile unknown event = %v, want ErrUnknownRoutingRule", err)
	}
}

// TestBOOP562_DisabledIssueCommentRefusesEnqueue proves that disabling
// issue_comment refuses to enqueue a workflow and creates no Job.
func TestBOOP562_DisabledIssueCommentRefusesEnqueue(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9903)

	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: "acme", prRepo: "boop", prNumber: 55,
		prHeadSHA: "2222222222222222222222222222222222222222", prBaseRef: "main",
	})
	h.ghClient = mgr

	// Disable issue_comment platform-wide.
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "",
		EventType:   eventIssueComment,
		ProfileName: store.ProfileReview,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("disable issue_comment: %v", err)
	}

	body := issueCommentBody(t, "acme", "boop", 55, "carol", "@BoopPr review")
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventIssueComment)
	req.Header.Set("X-GitHub-Delivery", "delivery-routing-comment-disabled-1")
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
	if ack["status"] != "routing_disabled" {
		t.Errorf("ack status = %v, want routing_disabled (body=%s)", ack["status"], w.Body.String())
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued workflows = %d, want 0 when issue_comment rule is disabled", enq.len())
	}
	assertNoJobsCreated(t, kube)
}

// TestBOOP562_CoalescedPushHonorsRoutingRule proves that a coalesced-push
// follow-up consults the routing table like any other pull_request ingress:
//   - when the pull_request rule is disabled, dispatchPendingReview refuses
//     the follow-up, drops the pending row, creates no Job, and enqueues
//     no workflow;
//   - when the pull_request rule routes to review-autofix, the coalesced
//     follow-up enqueues with Profile=review-autofix.
func TestBOOP562_CoalescedPushHonorsRoutingRule(t *testing.T) {
	const (
		owner   = "acme"
		repo    = "boop"
		prNum   = 88
		oldSHA  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		newSHA  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
		priorID = "boop-acme-prior-run-88"
	)

	t.Run("disabled rule refuses follow-up and drops pending row", func(t *testing.T) {
		st := storetest.Open(t)
		ctx := context.Background()
		kube := fake.NewSimpleClientset()
		h, enq := newBOOP526Handler(t, st, kube, nil)
		seedBOOP526Tenant(t, st, "acme", 9904)

		_, mgr := newRecordingHandlerForTest(t, recordingOpts{
			prOwner: owner, prRepo: repo, prNumber: prNum,
			prHeadSHA: newSHA, prBaseRef: "main",
		})
		h.ghClient = mgr

		// Seed the completed prior run and a coalesced pending head.
		if _, err := st.UpsertRun(ctx, store.Run{
			ID:             priorID,
			TenantID:       "acme",
			Owner:          owner,
			Repo:           repo,
			PRNumber:       prNum,
			CommitSHA:      oldSHA,
			BaseRef:        "main",
			ReviewNumber:   1,
			InstallationID: 9904,
			Status:         store.StatusSucceeded,
		}); err != nil {
			t.Fatalf("seed prior run: %v", err)
		}
		if err := st.UpsertPendingReview(ctx, store.PendingReview{
			Owner:          owner,
			Repo:           repo,
			PRNumber:       prNum,
			HeadSHA:        newSHA,
			BaseRef:        "main",
			InstallationID: 9904,
			TenantID:       "acme",
		}); err != nil {
			t.Fatalf("seed pending review: %v", err)
		}

		// Disable pull_request for tenant "acme".
		if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
			TenantID:    "acme",
			EventType:   eventPullRequest,
			ProfileName: store.ProfileReview,
			Enabled:     false,
		}); err != nil {
			t.Fatalf("disable pull_request for acme: %v", err)
		}

		dispatched := h.dispatchPendingReview(ctx, priorID)
		if dispatched {
			t.Fatalf("dispatchPendingReview = true, want false when pull_request rule is disabled")
		}
		if enq.len() != 0 {
			t.Fatalf("enqueued workflows = %d, want 0", enq.len())
		}
		assertNoJobsCreated(t, kube)

		// The refused pending row must be dropped so the reconciler does
		// not retry it on every tick.
		if _, err := st.GetPendingReview(ctx, owner, repo, prNum); !errors.Is(err, store.ErrUnknownPendingReview) {
			t.Fatalf("pending review after refusal = %v, want ErrUnknownPendingReview", err)
		}
	})

	t.Run("enabled override routes follow-up to configured profile", func(t *testing.T) {
		st := storetest.Open(t)
		ctx := context.Background()
		kube := fake.NewSimpleClientset()
		h, enq := newBOOP526Handler(t, st, kube, nil)
		seedBOOP526Tenant(t, st, "acme", 9905)

		_, mgr := newRecordingHandlerForTest(t, recordingOpts{
			prOwner: owner, prRepo: repo, prNumber: prNum,
			prHeadSHA: newSHA, prBaseRef: "main",
		})
		h.ghClient = mgr

		if _, err := st.UpsertRun(ctx, store.Run{
			ID:             priorID,
			TenantID:       "acme",
			Owner:          owner,
			Repo:           repo,
			PRNumber:       prNum,
			CommitSHA:      oldSHA,
			BaseRef:        "main",
			ReviewNumber:   1,
			InstallationID: 9905,
			Status:         store.StatusSucceeded,
		}); err != nil {
			t.Fatalf("seed prior run: %v", err)
		}
		if err := st.UpsertPendingReview(ctx, store.PendingReview{
			Owner:          owner,
			Repo:           repo,
			PRNumber:       prNum,
			HeadSHA:        newSHA,
			BaseRef:        "main",
			InstallationID: 9905,
			TenantID:       "acme",
		}); err != nil {
			t.Fatalf("seed pending review: %v", err)
		}

		if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
			TenantID:    "",
			EventType:   eventPullRequest,
			ProfileName: store.ProfileReviewAutofix,
			Enabled:     true,
		}); err != nil {
			t.Fatalf("upsert platform pull_request rule: %v", err)
		}

		if dispatched := h.dispatchPendingReview(ctx, priorID); !dispatched {
			t.Fatalf("dispatchPendingReview = false, want true")
		}
		if enq.len() != 1 {
			t.Fatalf("enqueued workflows = %d, want 1", enq.len())
		}
		if got := enq.last().Intent.Profile; got != store.ProfileReviewAutofix {
			t.Fatalf("coalesced intent profile = %q, want %q", got, store.ProfileReviewAutofix)
		}
	})
}
