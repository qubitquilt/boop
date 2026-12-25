package webhook

// BOOP-575 (#1085): knowledge entry endpoints for the learning
// runner.
//
// POST /api/runs/{id}/knowledge records one entry a learning run
// learned under a confirmed theme, authenticated with the per-Job
// runner token and restricted to runs executing under the learning
// profile. The tenant reads a theme's entries back through
// GET /api/tenants/{id}/themes/{themeId}/knowledge behind the
// tenant session (member role). The recording rules themselves —
// provenance floor, confirmed-only themes, evidence-backed impact,
// measured goal progress — live in store.RecordKnowledgeEntry.

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

type knowledgeEntryRequest struct {
	ThemeID      string  `json:"theme_id"`
	TicketID     string  `json:"ticket_id,omitempty"`
	CommitSHA    string  `json:"commit_sha,omitempty"`
	PRRef        string  `json:"pr_ref,omitempty"`
	Body         string  `json:"body"`
	Impact       string  `json:"impact,omitempty"`
	GoalID       string  `json:"goal_id,omitempty"`
	GoalProgress string  `json:"goal_progress,omitempty"`
	Confidence   float64 `json:"confidence"`
}

// knowledgeOpenAPI renders a stored knowledge entry for the wire.
func knowledgeOpenAPI(e store.KnowledgeEntry) openapi.KnowledgeEntry {
	out := openapi.KnowledgeEntry{
		Id:         e.ID,
		TenantId:   e.TenantID,
		ThemeId:    e.ThemeID,
		RunId:      e.RunID,
		Body:       e.Body,
		Confidence: float32(e.Confidence),
		LearnedAt:  e.LearnedAt,
	}
	if e.TicketID != "" {
		out.TicketId = &e.TicketID
	}
	if e.CommitSHA != "" {
		out.CommitSha = &e.CommitSHA
	}
	if e.PRRef != "" {
		out.PrRef = &e.PRRef
	}
	if e.Impact != "" {
		out.Impact = &e.Impact
	}
	if e.GoalID != "" {
		out.GoalId = &e.GoalID
	}
	if e.GoalProgress != "" {
		out.GoalProgress = &e.GoalProgress
	}
	return out
}

// RecordKnowledge handles POST /api/runs/{id}/knowledge.
func (h *Handler) RecordKnowledge(w http.ResponseWriter, r *http.Request) {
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
	var body knowledgeEntryRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		writeParamError(w, "body", "invalid json")
		return
	}
	if strings.TrimSpace(body.ThemeID) == "" {
		writeParamError(w, "theme_id", "is required")
		return
	}
	if strings.TrimSpace(body.Body) == "" {
		writeParamError(w, "body", "is required")
		return
	}
	if body.Confidence < 0 || body.Confidence > 1 || math.IsNaN(body.Confidence) || math.IsInf(body.Confidence, 0) {
		writeParamError(w, "confidence", "must be a finite number in [0, 1]")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record knowledge entry: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record knowledge entry: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	facet := store.FacetOrDefault(run.Facet)
	if facet != store.ProfileLearning {
		h.logger.Warn("record knowledge entry denied: non-learning run", "run", id, "facet", facet)
		http.Error(w, "forbidden: learning profile required", http.StatusForbidden)
		return
	}

	entry, err := h.store.RecordKnowledgeEntry(ctx, store.RecordKnowledgeEntryParams{
		TenantID:     run.TenantID,
		ThemeID:      body.ThemeID,
		RunID:        id,
		TicketID:     body.TicketID,
		CommitSHA:    body.CommitSHA,
		PRRef:        body.PRRef,
		Body:         body.Body,
		Impact:       body.Impact,
		GoalID:       body.GoalID,
		GoalProgress: body.GoalProgress,
		Confidence:   body.Confidence,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownTheme),
			errors.Is(err, store.ErrTicketNotFound),
			errors.Is(err, store.ErrUnknownGoal):
			http.Error(w, "theme, ticket, or goal not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrThemeNotConfirmed):
			http.Error(w, "theme is not confirmed", http.StatusConflict)
			return
		case errors.Is(err, store.ErrInvalidKnowledgeEntry),
			errors.Is(err, store.ErrInvalidGoal):
			writeValidationError(w, "body", err.Error())
			return
		default:
			h.logger.Warn("record knowledge entry", "run", id, "theme", body.ThemeID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, knowledgeOpenAPI(entry))
}

// TenantThemeKnowledgeGet handles
// GET /api/tenants/{id}/themes/{themeId}/knowledge.
func (h *Handler) TenantThemeKnowledgeGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	themeID := r.PathValue("themeId")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	entries, err := h.store.ListKnowledgeEntries(ctx, id, themeID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTheme) {
			http.Error(w, "theme not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant theme knowledge list", "tenant", id, "theme", themeID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.KnowledgeEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, knowledgeOpenAPI(e))
	}
	writeJSON(w, http.StatusOK, openapi.TenantThemeKnowledgeResponse{Entries: out})
}
