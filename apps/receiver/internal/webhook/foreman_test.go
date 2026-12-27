package webhook

// BOOP-574 (#1084): dispatch executor and Job-env tests for the
// coding-foreman wiring.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// recordingForemanDispatcher is a WorkflowDispatcher fake that also
// records foreman enqueues and signals.
type recordingForemanDispatcher struct {
	foremanInputs []ForemanInput
	signals       []string
	err           error
}

func (f *recordingForemanDispatcher) EnqueueDispatch(_ context.Context, _ DispatchIntent) (string, error) {
	return "", f.err
}

func (f *recordingForemanDispatcher) EnqueueForeman(_ context.Context, in ForemanInput) (string, error) {
	f.foremanInputs = append(f.foremanInputs, in)
	return ForemanWorkflowID(in.PlanID), f.err
}

func (f *recordingForemanDispatcher) NotifyForemanSignal(_ context.Context, planID, message string) error {
	f.signals = append(f.signals, planID+":"+message)
	return f.err
}

func TestBOOP574_CodingPlanItemJSONShape(t *testing.T) {
	plan := store.Plan{ID: "plan-1"}
	item := store.PlanItem{
		ID: "item-1", PlanID: "plan-1", TicketID: "tkt-1", Title: "Do thing",
		Branch: "boop/thing", Scope: "Scope text", DefinitionOfDone: "Done text",
		State: store.PlanItemStatePlanned,
	}
	raw, err := codingPlanItemJSON(plan, item, "")
	if err != nil {
		t.Fatalf("codingPlanItemJSON: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatalf("decode item json: %v", err)
	}
	for key, want := range map[string]any{
		"id":                 "item-1",
		"plan_id":            "plan-1",
		"ticket_id":          "tkt-1",
		"title":              "Do thing",
		"branch":             "boop/thing",
		"scope":              "Scope text",
		"definition_of_done": "Done text",
	} {
		if doc[key] != want {
			t.Errorf("item json %s = %v, want %v (full=%s)", key, doc[key], want, raw)
		}
	}
	if _, present := doc["feedback"]; present {
		t.Errorf("feedback key present with empty feedback: %s", raw)
	}

	raw, err = codingPlanItemJSON(plan, item, "reviewer: state param not checked on error path")
	if err != nil {
		t.Fatalf("codingPlanItemJSON with feedback: %v", err)
	}
	if !strings.Contains(raw, "state param not checked") {
		t.Fatalf("feedback missing from item json: %s", raw)
	}
}

func TestBOOP574_JobEnvStampsCodingAndForemanJSON(t *testing.T) {
	env := reviewJobEnvVars(templateVars{
		Profile:            store.Profile{Name: store.ProfileCoding},
		CodingPlanItemJSON: `{"id":"item-1"}`,
		ForemanSliceJSON:   `{"slice":"dispatch"}`,
	}, "token")
	found := map[string]string{}
	for _, e := range env {
		found[e.Name] = e.Value
	}
	if found["BOOP_CODING_PLAN_ITEM_JSON"] != `{"id":"item-1"}` {
		t.Fatalf("BOOP_CODING_PLAN_ITEM_JSON = %q, want the stamped item", found["BOOP_CODING_PLAN_ITEM_JSON"])
	}
	if found["BOOP_FOREMAN_SLICE_JSON"] != `{"slice":"dispatch"}` {
		t.Fatalf("BOOP_FOREMAN_SLICE_JSON = %q, want the stamped slice", found["BOOP_FOREMAN_SLICE_JSON"])
	}

	plain := reviewJobEnvVars(templateVars{Profile: store.Profile{Name: store.ProfileReview}}, "token")
	for _, e := range plain {
		if e.Name == "BOOP_CODING_PLAN_ITEM_JSON" || e.Name == "BOOP_FOREMAN_SLICE_JSON" {
			t.Fatalf("%s stamped on a run without slice inputs: %q", e.Name, e.Value)
		}
	}
}

func TestBOOP574_ExecuteDispatchForemanAndCodingBranches(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()
	plan, itemID := seedForemanPlan(t, fx, planningRunID)
	disp := &recordingForemanDispatcher{}
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  fx.st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	h.SetWorkflowDispatcher(disp)

	// Explicit plan_id in the payload.
	intent := DispatchIntent{
		CallerRunID:    planningRunID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		AnchorType:     "ticket",
		AnchorRef:      fx.ticket.ID,
		Facet:          store.ProfileCodingForeman,
		Workflow:       store.ProfileCodingForeman,
		HeadSHA:        "deadbeef1234567890",
		BaseRef:        "main",
		InstallationID: 77,
		Payload:        map[string]any{"plan_id": plan.ID},
	}
	sub, err := h.ExecuteDispatch(ctx, intent)
	if err != nil {
		t.Fatalf("ExecuteDispatch foreman: %v", err)
	}
	if sub.RunID != intent.RunID() {
		t.Fatalf("foreman submission run id = %q, want intent run id %q", sub.RunID, intent.RunID())
	}
	if len(disp.foremanInputs) != 1 || disp.foremanInputs[0].PlanID != plan.ID || disp.foremanInputs[0].TenantID != "acme" {
		t.Fatalf("foreman inputs = %+v, want one enqueue for plan %s", disp.foremanInputs, plan.ID)
	}

	// No plan_id: derived from the caller run that recorded the plan.
	intent.Payload = map[string]any{}
	if _, err := h.ExecuteDispatch(ctx, intent); err != nil {
		t.Fatalf("ExecuteDispatch foreman derived: %v", err)
	}
	if len(disp.foremanInputs) != 2 || disp.foremanInputs[1].PlanID != plan.ID {
		t.Fatalf("derived foreman inputs = %+v, want plan %s derived from caller run", disp.foremanInputs, plan.ID)
	}

	// Coding branch without a matching item fails closed before any
	// Job submission.
	codingIntent := DispatchIntent{
		CallerRunID:    foremanRunIDForTest,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		AnchorType:     "ticket",
		AnchorRef:      "no-such-item",
		Facet:          store.ProfileCoding,
		Workflow:       store.ProfileCoding,
		HeadSHA:        "deadbeef1234567890",
		BaseRef:        "main",
		InstallationID: 77,
		Payload:        map[string]any{"plan_id": plan.ID, "plan_item_id": "no-such-item"},
	}
	if _, err := h.ExecuteDispatch(ctx, codingIntent); !errors.Is(err, store.ErrUnknownPlanItem) {
		t.Fatalf("coding dispatch unknown item err = %v, want ErrUnknownPlanItem", err)
	}
	codingIntent.Payload = map[string]any{"plan_id": plan.ID}
	if _, err := h.ExecuteDispatch(ctx, codingIntent); err == nil {
		t.Fatalf("coding dispatch without plan_item_id succeeded, want refusal")
	}
	_ = itemID

	// Default branch: acceptance only, no enqueue.
	other := intent
	other.Facet = store.ProfileTriage
	other.Workflow = store.ProfileTriage
	before := len(disp.foremanInputs)
	sub, err = h.ExecuteDispatch(ctx, other)
	if err != nil {
		t.Fatalf("ExecuteDispatch default: %v", err)
	}
	if sub.RunID != other.RunID() || len(disp.foremanInputs) != before {
		t.Fatalf("default dispatch = run %q enqueued %d foreman inputs, want acceptance only", sub.RunID, len(disp.foremanInputs))
	}
}
