package webhook

// BOOP-574 (#1084): the coding foreman's receiver-side contracts.
//
// The foreman workflow (internal/workflow/foreman.go) owns the
// sequencing on the receiver; this file carries the shared shapes it
// and the handler agree on through the webhook package (the same
// pattern as DispatchIntent): the workflow input, the durable signal
// vocabulary that wakes the workflow, the stage-slice inputs stamped
// onto foreman Jobs, and the dispatch executor that stands coder and
// foreman runs up.
//
// Signals are single strings on one topic per plan, FIFO per topic:
// approval, coder completion (done with a pull request, or failed at
// its test gate), review verdicts, slice results, and merge outcomes.
// They are wake-ups, not state: the workflow re-reads the durable
// plan, verdict, and merge records after every wake, so a lost signal
// (a notify racing workflow start) costs a re-check, never a wrong
// action — the records are the truth, per the trust envelope.
import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// ForemanInput is the durable foreman workflow's input: one approved
// plan to shepherd from coder dispatch to merge.
type ForemanInput struct {
	PlanID      string `json:"plan_id"`
	TenantID    string `json:"tenant_id"`
	Owner       string `json:"owner"`
	Repo        string `json:"repo"`
	BaseRef     string `json:"base_ref"`
	HeadSHA     string `json:"head_sha"`
	CallerRunID string `json:"caller_run_id"`
}

// ForemanWorkflowID is the deterministic DBOS workflow id for a plan's
// foreman workflow: one per plan, so a duplicated dispatch or a
// re-notified signal never stands up a second shepherd.
func ForemanWorkflowID(planID string) string {
	return "foreman:" + planID
}

// ForemanSignalTopic is the durable receive topic every foreman signal
// for a plan lands on.
func ForemanSignalTopic(planID string) string {
	return ForemanWorkflowID(planID) + ":events"
}

// Foreman signal messages. The item-scoped signals name the plan item
// they concern; slice and merge signals carry their outcome.
func ForemanSignalApproval() string { return "approval" }

func ForemanSignalCoderDone(itemID string) string { return "coder:done:" + itemID }

func ForemanSignalCoderFailed(itemID string) string { return "coder:failed:" + itemID }

func ForemanSignalVerdict(itemID string) string { return "verdict:" + itemID }

func ForemanSignalSlice(outcome string) string { return "slice:" + outcome }

func ForemanSignalMerge(outcome string) string { return "merge:" + outcome }

// foremanEnqueuer is the orchestrator edge the dispatch executor
// hands a coding-foreman dispatch to. *workflow.Orchestrator
// satisfies it; the assertion keeps the webhook package free of a
// workflow import.
type foremanEnqueuer interface {
	EnqueueForeman(ctx context.Context, in ForemanInput) (string, error)
}

// foremanNotifier is the orchestrator edge that wakes a parked
// foreman workflow. Notification is best-effort by design: the
// durable records are the truth and the workflow re-reads them.
type foremanNotifier interface {
	NotifyForemanSignal(ctx context.Context, planID, message string) error
}

// ForemanEnqueuer and ForemanNotifier are the exported names of the
// two edges above for the workflow package's compile-time assertions
// (*workflow.Orchestrator satisfies both).
type ForemanEnqueuer = foremanEnqueuer

type ForemanNotifier = foremanNotifier

// ForemanSender is the combined edge a full orchestrator offers.
type ForemanSender interface {
	foremanEnqueuer
	foremanNotifier
}

// notifyForeman best-effort signals a plan's foreman workflow. A
// missing orchestrator or a workflow that has not started yet is
// logged and ignored: the workflow loads current state on every wake
// and on entry, so a missed signal delays nothing it would not
// re-read anyway.
func (h *Handler) notifyForeman(planID, message string) {
	if h.workflowDispatcher == nil || strings.TrimSpace(planID) == "" {
		return
	}
	notifier, ok := h.workflowDispatcher.(foremanNotifier)
	if !ok {
		return
	}
	if err := notifier.NotifyForemanSignal(context.Background(), planID, message); err != nil {
		h.logger.Warn("foreman signal not delivered", "plan", planID, "signal", message, "err", err)
	}
}

// ForemanSliceItem is one plan item as a stage slice receives it.
type ForemanSliceItem struct {
	ID               string `json:"id"`
	ThemeID          string `json:"theme_id"`
	TicketID         string `json:"ticket_id"`
	Title            string `json:"title"`
	Branch           string `json:"branch"`
	Scope            string `json:"scope"`
	DefinitionOfDone string `json:"definition_of_done"`
	State            string `json:"state"`
	PRNumber         int    `json:"pr_number"`
	PRURL            string `json:"pr_url"`
}

// ForemanSliceDimension is one verdict dimension as persisted.
type ForemanSliceDimension struct {
	Met       bool    `json:"met"`
	Score     float64 `json:"score"`
	Threshold float64 `json:"threshold"`
}

// ForemanSliceVerdict is the persisted two-dimension review verdict
// for one pull request head.
type ForemanSliceVerdict struct {
	Outcome          string                `json:"outcome"`
	TicketCompletion ForemanSliceDimension `json:"ticket_completion"`
	CodeCorrectness  ForemanSliceDimension `json:"code_correctness"`
}

// ForemanSliceGoalCriterion is one tenant goal criterion the merge
// gate measures against the verdict's dimension scores.
type ForemanSliceGoalCriterion struct {
	Dimension string  `json:"dimension"`
	Threshold float64 `json:"threshold"`
}

// ForemanSliceAssessment pairs one item's pull request with the
// latest review verdict given on its head.
type ForemanSliceAssessment struct {
	ItemID          string               `json:"item_id"`
	PRNumber        int                  `json:"pr_number"`
	PRURL           string               `json:"pr_url"`
	ReviewedHeadSHA string               `json:"reviewed_head_sha"`
	Verdict         *ForemanSliceVerdict `json:"verdict,omitempty"`
}

// ForemanSlice is one stage slice's complete input, stamped onto the
// foreman Job as BOOP_FOREMAN_SLICE_JSON. The workflow assembles it
// from the durable records; the runner's foreman stages judge from it
// and report back through the slice-result and merge-record
// endpoints.
type ForemanSlice struct {
	Slice         string                      `json:"slice"`
	PlanID        string                      `json:"plan_id"`
	TenantID      string                      `json:"tenant_id"`
	GoalID        string                      `json:"goal_id"`
	Owner         string                      `json:"owner"`
	Repo          string                      `json:"repo"`
	BaseRef       string                      `json:"base_ref"`
	HeadSHA       string                      `json:"head_sha"`
	PlanStatus    string                      `json:"plan_status"`
	Items         []ForemanSliceItem          `json:"items"`
	FailedItemIDs []string                    `json:"failed_item_ids,omitempty"`
	Assessments   []ForemanSliceAssessment    `json:"assessments,omitempty"`
	GoalCriteria  []ForemanSliceGoalCriterion `json:"goal_criteria,omitempty"`
}

// ExecuteDispatch is the dispatch workflow's step 1 for the factory
// facets this ticket wires (BOOP-574):
//
//   - coding-foreman: hand the plan to the durable foreman workflow
//     (enqueued by plan id, so retries converge on one shepherd);
//   - coding: stand up the coder Job with the plan item it must
//     implement stamped into its environment — the env-filling the
//     coder's input contract reads, built here from the store row the
//     dispatch payload names, never from the request body;
//   - anything else: the acceptance-only default (the run id is
//     named, no Job is launched), unchanged from the substrate.
//
// The foreman dispatches coders through the dispatch endpoint and
// this executor; neither builds a Job itself.
func (h *Handler) ExecuteDispatch(ctx context.Context, intent DispatchIntent) (DispatchSubmission, error) {
	switch store.FacetOrDefault(intent.Facet) {
	case store.ProfileCodingForeman:
		return h.executeForemanDispatch(ctx, intent)
	case store.ProfileCoding:
		return h.executeCodingDispatch(ctx, intent)
	default:
		return DispatchSubmission{RunID: intent.RunID()}, nil
	}
}

func (h *Handler) executeForemanDispatch(ctx context.Context, intent DispatchIntent) (DispatchSubmission, error) {
	enqueuer, ok := h.workflowDispatcher.(foremanEnqueuer)
	if !ok || enqueuer == nil {
		return DispatchSubmission{}, fmt.Errorf("foreman workflow orchestrator is not configured")
	}
	planID, _ := intent.Payload["plan_id"].(string)
	planID = strings.TrimSpace(planID)
	if planID == "" {
		// Planning's downstream dispatch predates plan_id in the
		// payload; the caller's run row names the plan it recorded.
		if h.store == nil {
			return DispatchSubmission{}, fmt.Errorf("data layer disabled: cannot resolve foreman plan")
		}
		plan, err := h.store.GetPlanByRunID(ctx, intent.CallerRunID)
		if err != nil {
			return DispatchSubmission{}, fmt.Errorf("resolve foreman plan from caller run %s: %w", intent.CallerRunID, err)
		}
		planID = plan.ID
	}
	_, err := enqueuer.EnqueueForeman(ctx, ForemanInput{
		PlanID:      planID,
		TenantID:    intent.TenantID,
		Owner:       intent.Owner,
		Repo:        intent.Repo,
		BaseRef:     intent.BaseRef,
		HeadSHA:     intent.HeadSHA,
		CallerRunID: intent.CallerRunID,
	})
	if err != nil {
		return DispatchSubmission{}, fmt.Errorf("enqueue foreman workflow for plan %s: %w", planID, err)
	}
	return DispatchSubmission{RunID: intent.RunID()}, nil
}

func (h *Handler) executeCodingDispatch(ctx context.Context, intent DispatchIntent) (DispatchSubmission, error) {
	planID, _ := intent.Payload["plan_id"].(string)
	itemID, _ := intent.Payload["plan_item_id"].(string)
	planID = strings.TrimSpace(planID)
	itemID = strings.TrimSpace(itemID)
	if planID == "" || itemID == "" {
		return DispatchSubmission{}, fmt.Errorf("coding dispatch requires payload plan_id and plan_item_id")
	}
	if h.store == nil {
		return DispatchSubmission{}, fmt.Errorf("data layer disabled: cannot load coding plan item")
	}
	plan, err := h.store.GetPlanByID(ctx, intent.TenantID, planID)
	if err != nil {
		return DispatchSubmission{}, fmt.Errorf("load coding plan %s: %w", planID, err)
	}
	var item *store.PlanItem
	for i := range plan.Items {
		if plan.Items[i].ID == itemID {
			item = &plan.Items[i]
			break
		}
	}
	if item == nil {
		return DispatchSubmission{}, fmt.Errorf("%w: %q in plan %q", store.ErrUnknownPlanItem, itemID, planID)
	}
	feedback, _ := intent.Payload["feedback"].(string)
	itemJSON, err := codingPlanItemJSON(plan, *item, feedback)
	if err != nil {
		return DispatchSubmission{}, err
	}
	submission, err := h.SubmitIntent(ctx, ReviewIntent{
		TenantID:           intent.TenantID,
		Owner:              intent.Owner,
		Repo:               intent.Repo,
		Profile:            store.ProfileCoding,
		AnchorType:         "ticket",
		AnchorRef:          item.ID,
		HeadSHA:            intent.HeadSHA,
		BaseRef:            intent.BaseRef,
		InstallationID:     intent.InstallationID,
		CodingPlanItemJSON: itemJSON,
	})
	if err != nil {
		return DispatchSubmission{}, fmt.Errorf("submit coding job for plan item %s: %w", item.ID, err)
	}
	return DispatchSubmission{RunID: submission.JobName}, nil
}

// codingPlanItemJSON renders the durable plan item in the shape the
// coder's environment contract reads. feedback (review findings from
// a foreman iteration round) rides along only when present.
func codingPlanItemJSON(plan store.Plan, item store.PlanItem, feedback string) (string, error) {
	doc := map[string]any{
		"id":                 item.ID,
		"plan_id":            plan.ID,
		"title":              item.Title,
		"branch":             item.Branch,
		"scope":              item.Scope,
		"definition_of_done": item.DefinitionOfDone,
		"state":              string(item.State),
	}
	if strings.TrimSpace(item.TicketID) != "" {
		doc["ticket_id"] = item.TicketID
	}
	if strings.TrimSpace(feedback) != "" {
		doc["feedback"] = feedback
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", fmt.Errorf("marshal coding plan item %s: %w", item.ID, err)
	}
	return string(raw), nil
}
