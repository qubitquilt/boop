package webhook

// BOOP-572 (#1082): durable development plan endpoints for runner reporting
// and tenant goal inspection.
//
//	POST /api/runs/{id}/plan
//	     Record or idempotently update (`run_id`) a development plan for a
//	     planning or coding-foreman run. Refuses any plan item without a
//	     confirmed tenant theme.
//
//	GET  /api/runs/{id}/plan
//	     Retrieve the development plan recorded for run_id.
//
//	GET  /api/tenants/{id}/goals/{goalId}/plan
//	     Read the latest durable plan for a tenant goal (`plan: null` when
//	     no plan exists yet; 404 when the goal does not exist in the tenant).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const planMaxBodyBytes = 1 << 16 // 64 KiB (matches triageVerdictMaxBodyBytes)

type recordPlanItemJSON struct {
	ID               string `json:"id,omitempty"`
	ThemeID          string `json:"theme_id"`
	TicketID         string `json:"ticket_id"`
	Title            string `json:"title"`
	Branch           string `json:"branch,omitempty"`
	PRNumber         int    `json:"pr_number,omitempty"`
	PRURL            string `json:"pr_url,omitempty"`
	Scope            string `json:"scope"`
	DefinitionOfDone string `json:"definition_of_done"`
	State            string `json:"state,omitempty"`
}

type recordPlanProposedThemeJSON struct {
	ThemeID     string `json:"theme_id,omitempty"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
}

type recordPlanRequest struct {
	GoalID            string                        `json:"goal_id"`
	Status            string                        `json:"status,omitempty"`
	InputTicketDigest string                        `json:"input_ticket_digest,omitempty"`
	InputRepoRef      string                        `json:"input_repo_ref,omitempty"`
	InputRepoSHA      string                        `json:"input_repo_sha,omitempty"`
	Items             []recordPlanItemJSON          `json:"items,omitempty"`
	ProposedThemes    []recordPlanProposedThemeJSON `json:"proposed_themes,omitempty"`
	CostCapUSD        *float64                      `json:"cost_cap_usd,omitempty"`
}

func planItemOpenAPI(item store.PlanItem) openapi.PlanItem {
	return openapi.PlanItem{
		Id:               item.ID,
		PlanId:           item.PlanID,
		ThemeId:          item.ThemeID,
		TicketId:         item.TicketID,
		Title:            item.Title,
		Branch:           item.Branch,
		PrNumber:         item.PRNumber,
		PrUrl:            item.PRURL,
		Scope:            item.Scope,
		DefinitionOfDone: item.DefinitionOfDone,
		State:            openapi.PlanItemState(item.State),
		Position:         item.Position,
		CreatedAt:        item.CreatedAt,
		UpdatedAt:        item.UpdatedAt,
	}
}

func planOpenAPI(p store.Plan) openapi.Plan {
	items := make([]openapi.PlanItem, 0, len(p.Items))
	for _, it := range p.Items {
		items = append(items, planItemOpenAPI(it))
	}
	groups := make([]openapi.PlanThemeGroup, 0, len(p.ThemeGroups))
	for _, g := range p.ThemeGroups {
		gItems := make([]openapi.PlanItem, 0, len(g.Items))
		for _, it := range g.Items {
			gItems = append(gItems, planItemOpenAPI(it))
		}
		groups = append(groups, openapi.PlanThemeGroup{
			ThemeId:     g.ThemeID,
			Title:       g.Title,
			Description: g.Description,
			Items:       gItems,
		})
	}
	proposed := make([]openapi.PlanProposedTheme, 0, len(p.ProposedThemes))
	for _, pt := range p.ProposedThemes {
		entry := openapi.PlanProposedTheme{
			Title: pt.Title,
		}
		if pt.ThemeID != "" {
			tid := pt.ThemeID
			entry.ThemeId = &tid
		}
		if pt.Description != "" {
			desc := pt.Description
			entry.Description = &desc
		}
		proposed = append(proposed, entry)
	}
	out := openapi.Plan{
		Id:                p.ID,
		GoalId:            p.GoalID,
		RunId:             p.RunID,
		Status:            openapi.PlanStatus(p.Status),
		InputTicketDigest: p.InputTicketDigest,
		InputRepoRef:      p.InputRepoRef,
		InputRepoSha:      p.InputRepoSHA,
		ThemeGroups:       groups,
		Items:             items,
		ProposedThemes:    proposed,
		CreatedAt:         p.CreatedAt,
		UpdatedAt:         p.UpdatedAt,
	}
	if p.CostCapUSD != nil {
		capFloat := float32(*p.CostCapUSD)
		out.CostCapUsd = &capFloat
	}
	codingCost := float32(p.CodingCostUSD)
	out.CodingCostUsd = &codingCost
	if p.ApprovedAt != nil {
		out.ApprovedAt = p.ApprovedAt
	}
	if p.ApprovedBy != "" {
		by := p.ApprovedBy
		out.ApprovedBy = &by
	}
	return out
}

// validatePlanInput validates a runner's POST /api/runs/{id}/plan payload at
// the HTTP boundary, returning normalized store parameters or the invalid
// field name and reason.
func validatePlanInput(tenantID, runID string, req recordPlanRequest) (params store.RecordPlanParams, field, message string) {
	goalID := strings.TrimSpace(req.GoalID)
	if goalID == "" {
		return store.RecordPlanParams{}, "goal_id", "is required"
	}
	status := store.PlanStatus(strings.TrimSpace(req.Status))
	if status == "" {
		status = store.PlanStatusReady
	}
	if !store.ValidPlanStatus(status) {
		return store.RecordPlanParams{}, "status", "must be one of ready, in_flight, completed, superseded"
	}
	if req.CostCapUSD != nil && *req.CostCapUSD < 0 {
		return store.RecordPlanParams{}, "cost_cap_usd", "must be non-negative"
	}
	if len(req.Items) == 0 && len(req.ProposedThemes) == 0 {
		return store.RecordPlanParams{}, "items", "plan must include at least one item or proposed theme"
	}

	items := make([]store.PlanItemInput, 0, len(req.Items))
	for i, raw := range req.Items {
		themeID := strings.TrimSpace(raw.ThemeID)
		if themeID == "" {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d must name a confirmed theme_id", i)
		}
		ticketID := strings.TrimSpace(raw.TicketID)
		if ticketID == "" {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d ticket_id is required", i)
		}
		title := strings.TrimSpace(raw.Title)
		if title == "" {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d title is required", i)
		}
		scope := strings.TrimSpace(raw.Scope)
		if scope == "" {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d scope is required", i)
		}
		dod := strings.TrimSpace(raw.DefinitionOfDone)
		if dod == "" {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d definition_of_done is required", i)
		}
		if raw.PRNumber < 0 {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d pr_number must be non-negative", i)
		}
		state := store.PlanItemState(strings.TrimSpace(raw.State))
		if state == "" {
			state = store.PlanItemStatePlanned
		}
		if !store.ValidPlanItemState(state) {
			return store.RecordPlanParams{}, "items", fmt.Sprintf("item %d state %q is invalid", i, raw.State)
		}
		items = append(items, store.PlanItemInput{
			ID:               strings.TrimSpace(raw.ID),
			ThemeID:          themeID,
			TicketID:         ticketID,
			Title:            title,
			Branch:           strings.TrimSpace(raw.Branch),
			PRNumber:         raw.PRNumber,
			PRURL:            strings.TrimSpace(raw.PRURL),
			Scope:            scope,
			DefinitionOfDone: dod,
			State:            state,
		})
	}

	proposed := make([]store.PlanProposedTheme, 0, len(req.ProposedThemes))
	for i, pt := range req.ProposedThemes {
		title := strings.TrimSpace(pt.Title)
		if title == "" {
			return store.RecordPlanParams{}, "proposed_themes", fmt.Sprintf("proposed theme %d title is required", i)
		}
		proposed = append(proposed, store.PlanProposedTheme{
			ThemeID:     strings.TrimSpace(pt.ThemeID),
			Title:       title,
			Description: strings.TrimSpace(pt.Description),
		})
	}

	return store.RecordPlanParams{
		TenantID:          tenantID,
		GoalID:            goalID,
		RunID:             runID,
		Status:            status,
		InputTicketDigest: strings.TrimSpace(req.InputTicketDigest),
		InputRepoRef:      strings.TrimSpace(req.InputRepoRef),
		InputRepoSHA:      strings.TrimSpace(req.InputRepoSHA),
		Items:             items,
		ProposedThemes:    proposed,
		CostCapUSD:        req.CostCapUSD,
	}, "", ""
}

// RecordPlan handles POST /api/runs/{id}/plan.
func (h *Handler) RecordPlan(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, planMaxBodyBytes))
	dec.DisallowUnknownFields()
	var body recordPlanRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		writeParamError(w, "body", "invalid json")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record plan: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record plan: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	facet := store.FacetOrDefault(run.Facet)
	if facet != store.ProfilePlanning && facet != store.ProfileCodingForeman {
		h.logger.Warn("record plan denied: non-planning run", "run", id, "facet", facet)
		http.Error(w, "forbidden: planning or coding-foreman profile required", http.StatusForbidden)
		return
	}

	params, badField, badMsg := validatePlanInput(run.TenantID, id, body)
	if badField != "" {
		writeParamError(w, badField, badMsg)
		return
	}

	stored, err := h.store.RecordPlan(ctx, params)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownGoal):
			http.Error(w, "goal not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrTicketNotFound):
			http.Error(w, "ticket not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrPlanItemThemeRequired), errors.Is(err, store.ErrThemeNotConfirmed):
			writeParamError(w, "items", err.Error())
			return
		case errors.Is(err, store.ErrInvalidPlan):
			writeParamError(w, "plan", err.Error())
			return
		default:
			h.logger.Warn("record plan", "run", id, "goal", params.GoalID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, planOpenAPI(stored))
}

// GetPlan handles GET /api/runs/{id}/plan.
func (h *Handler) GetPlan(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	plan, err := h.store.GetPlanByRunID(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPlan) {
			http.Error(w, "plan not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("get plan", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, planOpenAPI(plan))
}

// TenantGoalPlanGet handles GET /api/tenants/{id}/goals/{goalId}/plan.
func (h *Handler) TenantGoalPlanGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	goalID := r.PathValue("goalId")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	if _, err := h.store.GetGoal(ctx, tenantID, goalID); err != nil {
		if errors.Is(err, store.ErrUnknownGoal) {
			http.Error(w, "goal not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant goal plan: verify goal", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	plan, err := h.store.GetLatestPlanForGoal(ctx, tenantID, goalID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPlan) {
			writeJSON(w, http.StatusOK, openapi.TenantGoalPlanResponse{Plan: nil})
			return
		}
		h.logger.Warn("tenant goal plan: load latest", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	dto := planOpenAPI(plan)
	writeJSON(w, http.StatusOK, openapi.TenantGoalPlanResponse{Plan: &dto})
}

// TenantGoalPlanKickoff handles POST /api/tenants/{id}/goals/{goalId}/plan.
func (h *Handler) TenantGoalPlanKickoff(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	goalID := r.PathValue("goalId")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	goal, err := h.store.GetGoal(ctx, tenantID, goalID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownGoal) {
			http.Error(w, "goal not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant goal plan kickoff: verify goal", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	tickets, _, err := h.store.ListTickets(ctx, tenantID, store.TicketFilter{GoalID: goalID}, "", 10)
	if err != nil {
		h.logger.Warn("tenant goal plan kickoff: list tickets", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if len(tickets) == 0 {
		writeParamError(w, "tickets", "Link at least one ticket to this goal before generating a plan.")
		return
	}
	if h.workflowDispatcher == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"field":   "orchestrator",
			"message": "The durable planning orchestrator is not enabled on this cluster yet.",
		})
		return
	}

	anchor := tickets[0]
	intent := DispatchIntent{
		CallerProfile: "console",
		TenantID:      tenantID,
		Owner:         anchor.Owner,
		Repo:          anchor.Repo,
		AnchorType:    "ticket",
		AnchorRef:     anchor.ID,
		Facet:         "planning",
		Workflow:      "planning",
		Payload: map[string]any{
			"goal_id":   goal.ID,
			"ticket_id": anchor.ID,
			"source":    "tenant_console",
		},
	}
	wfID, err := h.workflowDispatcher.EnqueueDispatch(ctx, intent)
	if err != nil {
		h.logger.Warn("tenant goal plan kickoff: enqueue", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "failed to enqueue planning workflow", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "goal.plan.kickoff",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"goal_id": goal.ID, "workflow_id": wfID}),
	}); err != nil {
		h.logger.Warn("audit goal.plan.kickoff", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusAccepted, openapi.KickoffPlanResponse{
		Status:     openapi.KickoffPlanResponseStatus("queued"),
		WorkflowId: wfID,
		RunId:      intent.RunID(),
		GoalId:     goal.ID,
	})
}
