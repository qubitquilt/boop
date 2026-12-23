package webhook

// BOOP-571 (#1081): runner-to-receiver persistence endpoints for
// machine-readable triage verdicts.
//
//	POST /api/runs/{id}/triage-verdict
//	     Record or update the triage verdict for run_id and transition
//	     the linked ticket's state to `triaged` or `not_run`.
//
//	GET  /api/runs/{id}/triage-verdict
//	     Retrieve the triage verdict recorded for run_id.
//
// Both endpoints are gated on the per-Job token (X-BOOP-Runner-Token).

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const triageVerdictMaxBodyBytes = 1 << 16 // 64 KiB (matches dispatchMaxBodyBytes)

type recordTriageVerdictRequest struct {
	TicketID     string   `json:"ticket_id"`
	Outcome      string   `json:"outcome"`
	Reproducible bool     `json:"reproducible"`
	IsBug        bool     `json:"is_bug"`
	IsActionable bool     `json:"is_actionable"`
	Reason       string   `json:"reason"`
	Evidence     []string `json:"evidence,omitempty"`
	NextProfile  string   `json:"next_profile,omitempty"`
}

func triageVerdictOpenAPI(v store.TriageVerdict) openapi.TriageVerdict {
	evidence := v.Evidence
	if evidence == nil {
		evidence = []string{}
	}
	out := openapi.TriageVerdict{
		Id:           v.ID,
		TicketId:     v.TicketID,
		RunId:        v.RunID,
		Outcome:      openapi.TriageOutcome(v.Outcome),
		Reproducible: v.Reproducible,
		IsBug:        v.IsBug,
		IsActionable: v.IsActionable,
		Reason:       v.Reason,
		Evidence:     evidence,
		RecordedAt:   v.RecordedAt,
	}
	if v.NextProfile != "" {
		np := v.NextProfile
		out.NextProfile = &np
	}
	return out
}

// RecordTriageVerdict handles POST /api/runs/{id}/triage-verdict.
func (h *Handler) RecordTriageVerdict(w http.ResponseWriter, r *http.Request) {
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
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, triageVerdictMaxBodyBytes))
	dec.DisallowUnknownFields()
	var body recordTriageVerdictRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record triage verdict: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record triage verdict: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if facet := store.FacetOrDefault(run.Facet); facet != store.ProfileTriage {
		h.logger.Warn("record triage verdict denied: non-triage run",
			"run", id, "facet", facet)
		http.Error(w, "forbidden: triage profile required", http.StatusForbidden)
		return
	}

	ticketID := strings.TrimSpace(body.TicketID)
	if ticketID == "" && run.AnchorType == string(store.AnchorTypeTicket) {
		ticketID = strings.TrimSpace(run.AnchorRef)
	}
	if ticketID == "" {
		http.Error(w, "ticket_id is required", http.StatusBadRequest)
		return
	}
	if !store.ValidTriageOutcome(body.Outcome) {
		http.Error(w, "outcome must be triaged or not_run", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(body.Reason) == "" {
		http.Error(w, "reason is required", http.StatusBadRequest)
		return
	}

	stored, err := h.store.RecordTriageVerdict(ctx, store.TriageVerdict{
		TenantID:     run.TenantID,
		TicketID:     ticketID,
		RunID:        id,
		Outcome:      body.Outcome,
		Reproducible: body.Reproducible,
		IsBug:        body.IsBug,
		IsActionable: body.IsActionable,
		Reason:       body.Reason,
		Evidence:     body.Evidence,
		NextProfile:  body.NextProfile,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrTicketNotFound):
			http.Error(w, "ticket not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrInvalidTriageVerdict):
			h.logger.Warn("record triage verdict: invalid payload", "run", id, "ticket", ticketID, "err", err)
			http.Error(w, "invalid triage verdict", http.StatusBadRequest)
			return
		default:
			h.logger.Warn("record triage verdict", "run", id, "ticket", ticketID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, triageVerdictOpenAPI(stored))
}

// GetTriageVerdict handles GET /api/runs/{id}/triage-verdict.
func (h *Handler) GetTriageVerdict(w http.ResponseWriter, r *http.Request) {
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
	verdict, err := h.store.GetTriageVerdictByRunID(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTriageVerdict) {
			http.Error(w, "triage verdict not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("get triage verdict", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, triageVerdictOpenAPI(verdict))
}
