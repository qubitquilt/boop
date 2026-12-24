package webhook

// BOOP-574 (#1084): the coding dispatch executor and the plan-item
// environment contract it stamps onto coder Jobs.
//
// Split out of foreman.go (round-1 review F2): ExecuteDispatch's
// facet switch stays with the foreman handoff, while the coding
// executor — loading the durable plan item the dispatch payload
// names and rendering the JSON the coder's environment contract
// reads — lives beside the dispatch edge it serves. The item JSON is
// built from the store row, never from the request body, so a
// dispatch cannot invent scope the plan does not carry.
import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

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
		HeadSHA:            intent.identitySHA(),
		BaseRef:            intent.BaseRef,
		InstallationID:     intent.InstallationID,
		Attempt:            intent.attempt(),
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
