package webhook

// BOOP-551 (#1061): tenant-scoped initiative and goal endpoints.
//
// Exposes CRUD (list, create, get, update) for initiatives and goals under
// /api/tenants/{id}/initiatives and /api/tenants/{id}/goals. Protected by
// RequireSession + RequireTenantRole(store.RoleMember).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	initiativeTitleMaxLength       = 160
	initiativeDescriptionMaxLength = 1000
	goalTitleMaxLength             = 160
	goalWhyMaxLength               = 2000
	goalCriterionQuestionMaxLength = 500
)

func initiativeOpenAPI(i store.Initiative) openapi.Initiative {
	return openapi.Initiative{
		Id:          i.ID,
		ParentId:    i.ParentID,
		Title:       i.Title,
		Description: i.Description,
		CreatedAt:   i.CreatedAt,
		UpdatedAt:   i.UpdatedAt,
	}
}

func goalCriterionOpenAPI(c store.GoalCriterion) openapi.GoalCriterion {
	return openapi.GoalCriterion{
		Id:        c.ID,
		Dimension: openapi.CriterionDimension(c.Dimension),
		Question:  c.Question,
		Threshold: openapi.CriterionThreshold(c.Threshold),
		Position:  c.Position,
		CreatedAt: c.CreatedAt,
		UpdatedAt: c.UpdatedAt,
	}
}

func goalOpenAPI(g store.Goal) openapi.Goal {
	criteria := make([]openapi.GoalCriterion, 0, len(g.Criteria))
	for _, c := range g.Criteria {
		criteria = append(criteria, goalCriterionOpenAPI(c))
	}
	return openapi.Goal{
		Id:           g.ID,
		InitiativeId: g.InitiativeID,
		Title:        g.Title,
		Why:          g.Why,
		Deadline:     g.Deadline,
		State:        openapi.GoalState(g.State),
		Criteria:     criteria,
		CreatedAt:    g.CreatedAt,
		UpdatedAt:    g.UpdatedAt,
	}
}

type goalCriterionInputJSON struct {
	Dimension string   `json:"dimension"`
	Question  string   `json:"question"`
	Threshold *float64 `json:"threshold,omitempty"`
}

type createGoalRequestJSON struct {
	Title        string                   `json:"title"`
	InitiativeID *string                  `json:"initiative_id,omitempty"`
	Why          *string                  `json:"why,omitempty"`
	Deadline     *time.Time               `json:"deadline,omitempty"`
	State        *string                  `json:"state,omitempty"`
	Criteria     []goalCriterionInputJSON `json:"criteria,omitempty"`
}

type updateGoalRequestJSON struct {
	Title         *string                   `json:"title,omitempty"`
	InitiativeID  *string                   `json:"initiative_id,omitempty"`
	Why           *string                   `json:"why,omitempty"`
	Deadline      *time.Time                `json:"deadline,omitempty"`
	ClearDeadline *bool                     `json:"clear_deadline,omitempty"`
	State         *string                   `json:"state,omitempty"`
	Criteria      *[]goalCriterionInputJSON `json:"criteria,omitempty"`
}

// validateGoalCriteriaInput decodes and enforces the full goal-criteria rule
// set at the HTTP boundary (mirroring store.validateGoalCriteria), returning
// the invalid field name and message on failure.
func validateGoalCriteriaInput(raw []goalCriterionInputJSON) (criteria []store.GoalCriterionInput, field, message string) {
	out := make([]store.GoalCriterionInput, 0, len(raw))
	seen := make(map[store.CriterionDimension]struct{}, len(raw))
	for _, c := range raw {
		dim := store.CriterionDimension(strings.TrimSpace(c.Dimension))
		if !store.ValidCriterionDimension(dim) {
			return nil, "criteria", fmt.Sprintf("unknown criterion dimension %q", c.Dimension)
		}
		if _, dup := seen[dim]; dup {
			return nil, "criteria", fmt.Sprintf("duplicate criterion dimension %q; each goal allows at most one criterion per dimension", dim)
		}
		seen[dim] = struct{}{}
		q := strings.TrimSpace(c.Question)
		if q == "" {
			return nil, "criteria", fmt.Sprintf("criterion %q question is required", dim)
		}
		if utf8.RuneCountInString(q) > goalCriterionQuestionMaxLength {
			return nil, "criteria", fmt.Sprintf("criterion %q question must be at most %d characters", dim, goalCriterionQuestionMaxLength)
		}
		if c.Threshold != nil {
			if err := store.ValidateCriterionThreshold(*c.Threshold); err != nil {
				return nil, "criteria", fmt.Sprintf("criterion %q threshold: %s", dim, err.Error())
			}
		}
		out = append(out, store.GoalCriterionInput{
			Dimension: dim,
			Question:  q,
			Threshold: c.Threshold,
		})
	}
	return out, "", ""
}

// TenantInitiativesList handles GET /api/tenants/{id}/initiatives.
func (h *Handler) TenantInitiativesList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	initiatives, err := h.store.ListInitiatives(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant initiatives list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.Initiative, 0, len(initiatives))
	for _, init := range initiatives {
		out = append(out, initiativeOpenAPI(init))
	}
	writeJSON(w, http.StatusOK, openapi.TenantInitiativesResponse{Initiatives: out})
}

// TenantInitiativeCreate handles POST /api/tenants/{id}/initiatives.
func (h *Handler) TenantInitiativeCreate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req openapi.CreateInitiativeRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeParamError(w, "title", "is required")
		return
	}
	if utf8.RuneCountInString(title) > initiativeTitleMaxLength {
		writeParamError(w, "title", fmt.Sprintf("must be at most %d characters", initiativeTitleMaxLength))
		return
	}
	desc := ""
	if req.Description != nil {
		desc = strings.TrimSpace(*req.Description)
		if utf8.RuneCountInString(desc) > initiativeDescriptionMaxLength {
			writeParamError(w, "description", fmt.Sprintf("must be at most %d characters", initiativeDescriptionMaxLength))
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	created, err := h.store.CreateInitiative(ctx, store.CreateInitiativeParams{
		TenantID:    tenantID,
		ParentID:    req.ParentId,
		Title:       title,
		Description: desc,
	})
	if err != nil {
		if errors.Is(err, store.ErrInitiativeNestingExceeded) {
			writeParamError(w, "parent_id", "one level of nesting is allowed; choose a top-level initiative")
			return
		}
		if errors.Is(err, store.ErrInvalidInitiative) {
			field := "initiative"
			if req.ParentId != nil && strings.TrimSpace(*req.ParentId) != "" {
				field = "parent_id"
			}
			writeParamError(w, field, err.Error())
			return
		}
		h.logger.Warn("tenant initiative create", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, initiativeOpenAPI(created))
}

// TenantInitiativeGet handles GET /api/tenants/{id}/initiatives/{initiativeId}.
func (h *Handler) TenantInitiativeGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	initiativeID := r.PathValue("initiativeId")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	init, err := h.store.GetInitiative(ctx, tenantID, initiativeID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownInitiative) {
			http.Error(w, "initiative not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant initiative get", "tenant", tenantID, "initiative", initiativeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, initiativeOpenAPI(init))
}

// TenantInitiativeUpdate handles PATCH /api/tenants/{id}/initiatives/{initiativeId}.
func (h *Handler) TenantInitiativeUpdate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	initiativeID := r.PathValue("initiativeId")
	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req openapi.UpdateInitiativeRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	var params store.UpdateInitiativeParams
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" {
			writeParamError(w, "title", "is required")
			return
		}
		if utf8.RuneCountInString(title) > initiativeTitleMaxLength {
			writeParamError(w, "title", fmt.Sprintf("must be at most %d characters", initiativeTitleMaxLength))
			return
		}
		params.Title = &title
	}
	if req.Description != nil {
		desc := strings.TrimSpace(*req.Description)
		if utf8.RuneCountInString(desc) > initiativeDescriptionMaxLength {
			writeParamError(w, "description", fmt.Sprintf("must be at most %d characters", initiativeDescriptionMaxLength))
			return
		}
		params.Description = &desc
	}
	if req.ParentId != nil {
		trimmed := strings.TrimSpace(*req.ParentId)
		if trimmed == "" {
			params.ClearParent = true
		} else {
			params.ParentID = &trimmed
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	updated, err := h.store.UpdateInitiative(ctx, tenantID, initiativeID, params)
	if err != nil {
		if errors.Is(err, store.ErrUnknownInitiative) {
			http.Error(w, "initiative not found", http.StatusNotFound)
			return
		}
		if errors.Is(err, store.ErrInitiativeNestingExceeded) {
			writeParamError(w, "parent_id", "one level of nesting is allowed; choose a top-level initiative with no children")
			return
		}
		if errors.Is(err, store.ErrInvalidInitiative) {
			field := "initiative"
			if params.ParentID != nil {
				field = "parent_id"
			}
			writeParamError(w, field, err.Error())
			return
		}
		h.logger.Warn("tenant initiative update", "tenant", tenantID, "initiative", initiativeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, initiativeOpenAPI(updated))
}

// TenantGoalsList handles GET /api/tenants/{id}/goals.
func (h *Handler) TenantGoalsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	goals, err := h.store.ListGoals(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant goals list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.Goal, 0, len(goals))
	for _, g := range goals {
		out = append(out, goalOpenAPI(g))
	}
	writeJSON(w, http.StatusOK, openapi.TenantGoalsResponse{Goals: out})
}

// TenantGoalCreate handles POST /api/tenants/{id}/goals.
func (h *Handler) TenantGoalCreate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	body, err := readAllBounded(r.Body, 1<<17)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req createGoalRequestJSON
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeParamError(w, "title", "is required")
		return
	}
	if utf8.RuneCountInString(title) > goalTitleMaxLength {
		writeParamError(w, "title", fmt.Sprintf("must be at most %d characters", goalTitleMaxLength))
		return
	}
	why := ""
	if req.Why != nil {
		why = strings.TrimSpace(*req.Why)
		if utf8.RuneCountInString(why) > goalWhyMaxLength {
			writeParamError(w, "why", fmt.Sprintf("must be at most %d characters", goalWhyMaxLength))
			return
		}
	}
	state := store.GoalStateDraft
	if req.State != nil {
		state = store.GoalState(strings.TrimSpace(*req.State))
		if !store.ValidGoalState(state) {
			writeParamError(w, "state", "must be one of draft, active, blocked, met, abandoned")
			return
		}
	}
	criteria, badField, badMsg := validateGoalCriteriaInput(req.Criteria)
	if badField != "" {
		writeParamError(w, badField, badMsg)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	created, err := h.store.CreateGoal(ctx, store.CreateGoalParams{
		TenantID:     tenantID,
		InitiativeID: req.InitiativeID,
		Title:        title,
		Why:          why,
		Deadline:     req.Deadline,
		State:        state,
		Criteria:     criteria,
	})
	if err != nil {
		if errors.Is(err, store.ErrThresholdOutOfBounds) {
			writeParamError(w, "criteria", err.Error())
			return
		}
		if errors.Is(err, store.ErrInvalidGoal) {
			field := "goal"
			if req.InitiativeID != nil && strings.TrimSpace(*req.InitiativeID) != "" && strings.Contains(err.Error(), "initiative") {
				field = "initiative_id"
			}
			writeParamError(w, field, err.Error())
			return
		}
		h.logger.Warn("tenant goal create", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, goalOpenAPI(created))
}

// TenantGoalGet handles GET /api/tenants/{id}/goals/{goalId}.
func (h *Handler) TenantGoalGet(w http.ResponseWriter, r *http.Request) {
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
		h.logger.Warn("tenant goal get", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, goalOpenAPI(goal))
}

// TenantGoalUpdate handles PATCH /api/tenants/{id}/goals/{goalId}.
func (h *Handler) TenantGoalUpdate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	goalID := r.PathValue("goalId")
	body, err := readAllBounded(r.Body, 1<<17)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req updateGoalRequestJSON
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}

	var params store.UpdateGoalParams
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" {
			writeParamError(w, "title", "is required")
			return
		}
		if utf8.RuneCountInString(title) > goalTitleMaxLength {
			writeParamError(w, "title", fmt.Sprintf("must be at most %d characters", goalTitleMaxLength))
			return
		}
		params.Title = &title
	}
	if req.Why != nil {
		why := strings.TrimSpace(*req.Why)
		if utf8.RuneCountInString(why) > goalWhyMaxLength {
			writeParamError(w, "why", fmt.Sprintf("must be at most %d characters", goalWhyMaxLength))
			return
		}
		params.Why = &why
	}
	if req.InitiativeID != nil {
		trimmed := strings.TrimSpace(*req.InitiativeID)
		if trimmed == "" {
			params.ClearInitiative = true
		} else {
			params.InitiativeID = &trimmed
		}
	}
	if req.ClearDeadline != nil && *req.ClearDeadline {
		params.ClearDeadline = true
	} else if req.Deadline != nil {
		params.Deadline = req.Deadline
	}
	if req.State != nil {
		st := store.GoalState(strings.TrimSpace(*req.State))
		if !store.ValidGoalState(st) {
			writeParamError(w, "state", "must be one of draft, active, blocked, met, abandoned")
			return
		}
		params.State = &st
	}
	if req.Criteria != nil {
		criteria, badField, badMsg := validateGoalCriteriaInput(*req.Criteria)
		if badField != "" {
			writeParamError(w, badField, badMsg)
			return
		}
		params.Criteria = &criteria
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	updated, err := h.store.UpdateGoal(ctx, tenantID, goalID, params)
	if err != nil {
		if errors.Is(err, store.ErrUnknownGoal) {
			http.Error(w, "goal not found", http.StatusNotFound)
			return
		}
		if errors.Is(err, store.ErrThresholdOutOfBounds) {
			writeParamError(w, "criteria", err.Error())
			return
		}
		if errors.Is(err, store.ErrInvalidGoal) {
			field := "goal"
			if params.InitiativeID != nil && strings.Contains(err.Error(), "initiative") {
				field = "initiative_id"
			}
			writeParamError(w, field, err.Error())
			return
		}
		h.logger.Warn("tenant goal update", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, goalOpenAPI(updated))
}
