package webhook

// BOOP-575 (#1085): HTTP handler tests for the push trigger, the
// learning context builder, and the learning Job env stamp.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const pushTestSHA = "0123456789abcdef0123456789abcdef01234567"

func pushBody(t *testing.T, ref, after string, deleted bool, installID int64) string {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"ref":     ref,
		"before":  "0000000000000000000000000000000000000001",
		"after":   after,
		"deleted": deleted,
		"repository": map[string]any{
			"id":             464616735,
			"name":           "boop",
			"full_name":      "acme/boop",
			"default_branch": "main",
			"owner":          map[string]any{"login": "acme", "id": 55},
		},
		"head_commit": map[string]any{
			"id":      after,
			"message": "Enforce constant-time SSO callback verification\n\nBody line.",
		},
		"pusher":       map[string]any{"name": "alice", "email": "alice@example.com"},
		"sender":       map[string]any{"login": "alice", "id": 1001},
		"installation": map[string]any{"id": installID},
	})
	if err != nil {
		t.Fatalf("marshal push body: %v", err)
	}
	return string(body)
}

func postPush(t *testing.T, h *Handler, body, delivery string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body))
	req.SetPathValue("slug", "acme")
	req.Header.Set("X-GitHub-Event", eventPush)
	req.Header.Set("X-GitHub-Delivery", delivery)
	req.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body)))
	w := httptest.NewRecorder()
	h.HandleTenantWebhook(w, req)
	return w
}

func ackStatus(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var ack map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v (body=%s)", err, w.Body.String())
	}
	status, _ := ack["status"].(string)
	return status
}

func TestBOOP575_PushToBaseBranchEnqueuesOneLearningRun(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	if err := st.SeedRoutingRules(ctx, DefaultRoutingRules()); err != nil {
		t.Fatalf("seed default routing rules: %v", err)
	}
	h, enq := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
	seedBOOP526Tenant(t, st, "acme", 9910)
	recDisp := &recordingWorkflowDispatcher{}
	h.SetWorkflowDispatcher(recDisp)

	body := pushBody(t, "refs/heads/main", pushTestSHA, false, 9910)
	w := postPush(t, h, body, "delivery-push-1")
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if got := ackStatus(t, w); got != "enqueued" {
		t.Fatalf("ack status = %q, want enqueued (body=%s)", got, w.Body.String())
	}
	if len(recDisp.calls) != 1 {
		t.Fatalf("dispatched learning intents = %d, want 1", len(recDisp.calls))
	}
	intent := recDisp.calls[0].intent
	if intent.Facet != store.ProfileLearning || intent.Workflow != store.ProfileLearning {
		t.Errorf("intent facet/workflow = %q/%q, want learning/learning", intent.Facet, intent.Workflow)
	}
	if intent.AnchorType != string(store.AnchorTypeBranch) || intent.AnchorRef != "refs/heads/main" {
		t.Errorf("intent anchor = %q/%q, want branch/refs/heads/main", intent.AnchorType, intent.AnchorRef)
	}
	if intent.HeadSHA != pushTestSHA || intent.BaseRef != "main" {
		t.Errorf("intent head/base = %q/%q, want %s/main", intent.HeadSHA, intent.BaseRef, pushTestSHA)
	}
	if intent.Payload["commit_sha"] != pushTestSHA {
		t.Errorf("intent payload commit_sha = %v, want %s", intent.Payload["commit_sha"], pushTestSHA)
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued PR review workflows = %d, want 0", enq.len())
	}

	// A redelivery of the same delivery dispatches nothing new.
	w = postPush(t, h, body, "delivery-push-1")
	if len(recDisp.calls) != 1 {
		t.Fatalf("after redelivery dispatched intents = %d, want 1 (body=%s)", len(recDisp.calls), w.Body.String())
	}
}

func TestBOOP575_NonBaseAndDeletedPushesAreIgnored(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	if err := st.SeedRoutingRules(ctx, DefaultRoutingRules()); err != nil {
		t.Fatalf("seed default routing rules: %v", err)
	}
	h, _ := newBOOP526Handler(t, st, kubefake.NewSimpleClientset(), nil)
	seedBOOP526Tenant(t, st, "acme", 9910)
	recDisp := &recordingWorkflowDispatcher{}
	h.SetWorkflowDispatcher(recDisp)

	cases := []struct {
		name    string
		ref     string
		after   string
		deleted bool
	}{
		{"feature branch", "refs/heads/feature-x", pushTestSHA, false},
		{"tag", "refs/tags/v1.2.3", pushTestSHA, false},
		{"branch deletion", "refs/heads/main", "0000000000000000000000000000000000000000", true},
	}
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := pushBody(t, tc.ref, tc.after, tc.deleted, 9910)
			w := postPush(t, h, body, "delivery-push-ignored-"+tc.name)
			if got := ackStatus(t, w); got != "ignored" {
				t.Fatalf("ack status = %q, want ignored (body=%s)", got, w.Body.String())
			}
			_ = i
		})
	}
	if len(recDisp.calls) != 0 {
		t.Fatalf("dispatched learning intents = %d, want 0 for ignored pushes", len(recDisp.calls))
	}
}

func seedLearningContextStore(t *testing.T) (*store.Store, store.Theme, store.Ticket, store.Goal) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanSolo}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	theme, err := st.CreateTheme(ctx, store.Theme{
		ID: "theme-auth", TenantID: "acme", Title: "Authentication",
		Description: "SSO sign-in and OAuth callback flows",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	goal, err := st.CreateGoal(ctx, store.CreateGoalParams{
		ID:       "goal-sso",
		TenantID: "acme",
		Title:    "SSO hardening",
		Criteria: []store.GoalCriterionInput{
			{Dimension: store.CriterionDimensionTicketCompletion, Question: "Did it deliver?"},
		},
	})
	if err != nil {
		t.Fatalf("CreateGoal: %v", err)
	}
	num := 42
	ticket, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		ID: "tkt-1", TenantID: "acme", Source: store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#42", State: store.TicketStateInReview,
		Title: "Validate SSO callback state", Body: "Body.",
		Owner: "acme", Repo: "boop", Number: &num,
	})
	if err != nil {
		t.Fatalf("UpsertTicket: %v", err)
	}
	if _, _, err := st.AdoptTicket(ctx, "acme", ticket.ID, goal.ID, &theme.ID, "tester"); err != nil {
		t.Fatalf("AdoptTicket: %v", err)
	}
	commitRef := store.FormatCommitRef("acme", "boop", pushTestSHA)
	if err := st.InsertEdge(ctx, store.InsertEdgeParams{
		TenantID: "acme", FromType: store.EdgeNodePR, FromRef: "acme/boop#42",
		ToType: store.EdgeNodeCommit, ToRef: commitRef, Kind: store.EdgeKindPRHasCommit,
	}); err != nil {
		t.Fatalf("insert pr_has_commit edge: %v", err)
	}
	if err := st.InsertEdge(ctx, store.InsertEdgeParams{
		TenantID: "acme", FromType: store.EdgeNodeTicket, FromRef: ticket.ID,
		ToType: store.EdgeNodePR, ToRef: "acme/boop#42", Kind: store.EdgeKindTicketHasPR,
	}); err != nil {
		t.Fatalf("insert ticket_has_pr edge: %v", err)
	}
	return st, theme, ticket, goal
}

func TestBOOP575_BuildLearningContextJSONAssemblesCommitLineage(t *testing.T) {
	st, theme, ticket, goal := seedLearningContextStore(t)
	h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	raw, err := h.buildLearningContextJSON(context.Background(), buildLearningContextArgs{
		tenantID:      "acme",
		owner:         "acme",
		repo:          "boop",
		commitSHA:     pushTestSHA,
		baseRef:       "main",
		anchorRef:     "refs/heads/main",
		commitSubject: "Enforce constant-time verification",
	})
	if err != nil {
		t.Fatalf("buildLearningContextJSON: %v", err)
	}
	var doc learningContext
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatalf("decode learning context: %v", err)
	}
	if doc.CommitSHA != pushTestSHA || doc.CommitRef != store.FormatCommitRef("acme", "boop", pushTestSHA) {
		t.Fatalf("context commit = %q/%q", doc.CommitSHA, doc.CommitRef)
	}
	if len(doc.PRs) != 1 || doc.PRs[0].PRRef != "acme/boop#42" || doc.PRs[0].PRNumber != 42 {
		t.Fatalf("context pull requests = %+v, want acme/boop#42", doc.PRs)
	}
	if len(doc.Tickets) != 1 || doc.Tickets[0].TicketID != ticket.ID ||
		doc.Tickets[0].ThemeID != theme.ID || doc.Tickets[0].GoalID != goal.ID {
		t.Fatalf("context tickets = %+v, want the adopted ticket", doc.Tickets)
	}
	if len(doc.Themes) != 1 || doc.Themes[0].State != store.ThemeStateConfirmed {
		t.Fatalf("context themes = %+v, want the confirmed theme with its state", doc.Themes)
	}
	if len(doc.Goals) != 1 || len(doc.Goals[0].Criteria) != 1 ||
		doc.Goals[0].Criteria[0].Dimension != string(store.CriterionDimensionTicketCompletion) {
		t.Fatalf("context goals = %+v, want goal-sso with its criterion", doc.Goals)
	}
	if doc.CommitSubject != "Enforce constant-time verification" {
		t.Fatalf("context commit_subject = %q", doc.CommitSubject)
	}
}

func TestBOOP575_JobEnvStampsLearningContextJSON(t *testing.T) {
	env := reviewJobEnvVars(templateVars{
		Profile:             store.Profile{Name: store.ProfileLearning},
		LearningContextJSON: `{"commit_sha":"abc"}`,
	}, "token")
	found := map[string]string{}
	for _, e := range env {
		found[e.Name] = e.Value
	}
	if found["BOOP_LEARNING_CONTEXT_JSON"] != `{"commit_sha":"abc"}` {
		t.Fatalf("BOOP_LEARNING_CONTEXT_JSON = %q, want the stamped context", found["BOOP_LEARNING_CONTEXT_JSON"])
	}
	plain := reviewJobEnvVars(templateVars{Profile: store.Profile{Name: store.ProfileReview}}, "token")
	for _, e := range plain {
		if e.Name == "BOOP_LEARNING_CONTEXT_JSON" {
			t.Fatalf("BOOP_LEARNING_CONTEXT_JSON stamped on a non-learning run: %q", e.Value)
		}
	}
}

func TestBOOP575_ExecuteLearningDispatchRefusesMissingCommit(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	if _, err := h.executeLearningDispatch(context.Background(), DispatchIntent{
		TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfileLearning, Workflow: store.ProfileLearning,
	}); err == nil {
		t.Fatal("learning dispatch without a commit succeeded, want refusal")
	}
}
