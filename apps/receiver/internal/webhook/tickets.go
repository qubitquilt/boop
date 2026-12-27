package webhook

// BOOP-560 (#1070): tenant-scoped ticket endpoints.
//
// Exposes list, detail (with append-only adoption history), and adopt under
// /api/tenants/{id}/tickets. Protected by RequireSession +
// RequireTenantRole(store.RoleMember).

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func ticketOpenAPI(t store.Ticket, verdict *store.TriageVerdict) openapi.Ticket {
	out := openapi.Ticket{
		Id:         t.ID,
		Source:     openapi.TicketSource(t.Source),
		ExternalId: t.ExternalID,
		State:      openapi.TicketState(t.State),
		Title:      t.Title,
		Body:       t.Body,
		BodyDigest: t.BodyDigest,
		Number:     t.Number,
		GoalId:     t.GoalID,
		ThemeId:    t.ThemeID,
		CreatedAt:  t.CreatedAt,
		UpdatedAt:  t.UpdatedAt,
	}
	if t.URL != "" {
		u := t.URL
		out.Url = &u
	}
	if t.Owner != "" {
		o := t.Owner
		out.Owner = &o
	}
	if t.Repo != "" {
		r := t.Repo
		out.Repo = &r
	}
	if verdict != nil {
		tv := triageVerdictOpenAPI(*verdict)
		out.TriageVerdict = &tv
	}
	return out
}

func ticketAdoptionOpenAPI(a store.TicketAdoption) openapi.TicketAdoption {
	return openapi.TicketAdoption{
		Id:        a.ID,
		TicketId:  a.TicketID,
		GoalId:    a.GoalID,
		ThemeId:   a.ThemeID,
		AdoptedBy: a.AdoptedBy,
		AdoptedAt: a.AdoptedAt,
	}
}

// TenantTicketsList handles GET /api/tenants/{id}/tickets.
func (h *Handler) TenantTicketsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	q := r.URL.Query()

	var f store.TicketFilter
	if raw := q.Get("adopted"); raw != "" {
		switch raw {
		case "true":
			v := true
			f.Adopted = &v
		case "false":
			v := false
			f.Adopted = &v
		default:
			writeParamError(w, "adopted", "must be true or false")
			return
		}
	}
	if raw := q.Get("state"); raw != "" {
		st := store.TicketState(raw)
		if !store.ValidTicketState(st) {
			writeParamError(w, "state", "invalid ticket state")
			return
		}
		f.State = st
	}
	if raw := q.Get("source"); raw != "" {
		src := store.TicketSource(raw)
		if !store.ValidTicketSource(src) {
			writeParamError(w, "source", "invalid ticket source")
			return
		}
		f.Source = src
	}
	if raw := q.Get("goal_id"); raw != "" {
		f.GoalID = raw
	}

	limit := 50
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 200 {
			writeParamError(w, "limit", "must be an integer between 1 and 200")
			return
		}
		limit = n
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	tickets, nextCursor, err := h.store.ListTickets(ctx, tenantID, f, q.Get("cursor"), limit)
	if err != nil {
		if errors.Is(err, store.ErrInvalidTicket) {
			writeParamError(w, "cursor", err.Error())
			return
		}
		h.logger.Warn("tenant tickets list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	ticketIDs := make([]string, 0, len(tickets))
	for _, t := range tickets {
		ticketIDs = append(ticketIDs, t.ID)
	}
	verdictsByTicket, err := h.store.GetLatestTriageVerdictsByTicketIDs(ctx, tenantID, ticketIDs)
	if err != nil {
		h.logger.Warn("tenant tickets triage verdicts", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	out := make([]openapi.Ticket, 0, len(tickets))
	for _, t := range tickets {
		var tv *store.TriageVerdict
		if v, ok := verdictsByTicket[t.ID]; ok {
			vCopy := v
			tv = &vCopy
		}
		out = append(out, ticketOpenAPI(t, tv))
	}
	resp := openapi.TenantTicketsResponse{Tickets: out}
	if nextCursor != "" {
		c := nextCursor
		resp.NextCursor = &c
	}
	writeJSON(w, http.StatusOK, resp)
}

// TenantTicketGet handles GET /api/tenants/{id}/tickets/{ticketId}.
func (h *Handler) TenantTicketGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ticketID := r.PathValue("ticketId")

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	ticket, err := h.store.GetTicket(ctx, tenantID, ticketID)
	if err != nil {
		if errors.Is(err, store.ErrTicketNotFound) {
			http.Error(w, "ticket not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant ticket get", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	adoptions, err := h.store.ListTicketAdoptions(ctx, tenantID, ticket.ID)
	if err != nil {
		h.logger.Warn("tenant ticket adoptions", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	var latestVerdict *store.TriageVerdict
	if v, err := h.store.GetLatestTriageVerdict(ctx, tenantID, ticket.ID); err == nil {
		vCopy := v
		latestVerdict = &vCopy
	} else if !errors.Is(err, store.ErrUnknownTriageVerdict) {
		h.logger.Warn("tenant ticket triage verdict", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	outAdoptions := make([]openapi.TicketAdoption, 0, len(adoptions))
	for _, a := range adoptions {
		outAdoptions = append(outAdoptions, ticketAdoptionOpenAPI(a))
	}
	var lineageSummary *openapi.TicketLineageSummary
	if lineage, err := h.store.GetTicketLineage(ctx, tenantID, ticket.ID); err == nil {
		prs := make([]string, 0, len(lineage.PRs))
		runsSeen := make(map[string]struct{})
		runs := []string{}
		for _, pr := range lineage.PRs {
			prs = append(prs, pr.PRRef)
			for _, run := range pr.Runs {
				if _, ok := runsSeen[run.RunID]; !ok {
					runsSeen[run.RunID] = struct{}{}
					runs = append(runs, run.RunID)
				}
			}
		}
		lineageSummary = &openapi.TicketLineageSummary{Prs: prs, Runs: runs}
	} else {
		h.logger.Warn("tenant ticket lineage", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	outTicket := ticketOpenAPI(ticket, latestVerdict)
	writeJSON(w, http.StatusOK, openapi.TenantTicketDetailResponse{
		Ticket:        outTicket,
		Adoptions:     outAdoptions,
		TriageVerdict: outTicket.TriageVerdict,
		Lineage:       lineageSummary,
	})
}

// TenantTicketCreate handles POST /api/tenants/{id}/tickets.
func (h *Handler) TenantTicketCreate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	raw, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req openapi.CreateTicketRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeParamError(w, "title", "is required")
		return
	}
	body := ""
	if req.Body != nil {
		body = *req.Body
	}
	owner := ""
	if req.Owner != nil {
		owner = strings.TrimSpace(*req.Owner)
	}
	repo := ""
	if req.Repo != nil {
		repo = strings.TrimSpace(*req.Repo)
	}
	goalID := ""
	if req.GoalId != nil {
		goalID = strings.TrimSpace(*req.GoalId)
	}
	var themeID *string
	if req.ThemeId != nil && strings.TrimSpace(*req.ThemeId) != "" {
		v := strings.TrimSpace(*req.ThemeId)
		themeID = &v
	}
	if themeID != nil && goalID == "" {
		writeParamError(w, "theme_id", "requires goal_id")
		return
	}
	now := time.Now().UTC()
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	if goalID != "" {
		if _, err := h.store.GetGoal(ctx, tenantID, goalID); err != nil {
			if errors.Is(err, store.ErrUnknownGoal) {
				writeParamError(w, "goal_id", "unknown goal")
				return
			}
			h.logger.Warn("tenant ticket create verify goal", "tenant", tenantID, "goal", goalID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	if themeID != nil {
		if _, err := h.store.GetTheme(ctx, tenantID, *themeID); err != nil {
			if errors.Is(err, store.ErrUnknownTheme) {
				writeParamError(w, "theme_id", "unknown theme")
				return
			}
			h.logger.Warn("tenant ticket create verify theme", "tenant", tenantID, "theme", *themeID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}

	ticket, err := h.store.UpsertTicket(ctx, store.UpsertTicketParams{
		TenantID:   tenantID,
		Source:     store.TicketSourceAuthored,
		ExternalID: "authored-" + uuid.NewString(),
		State:      store.TicketStateNew,
		Title:      title,
		Body:       body,
		Owner:      owner,
		Repo:       repo,
		CreatedAt:  now,
		UpdatedAt:  now,
	})
	if err != nil {
		if errors.Is(err, store.ErrInvalidTicket) {
			writeParamError(w, "ticket", err.Error())
			return
		}
		h.logger.Warn("tenant ticket create", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if goalID != "" {
		adopted, _, err := h.store.AdoptTicket(ctx, tenantID, ticket.ID, goalID, themeID, sessionActor(r))
		if err != nil {
			if errors.Is(err, store.ErrInvalidTicket) {
				writeParamError(w, "ticket", err.Error())
				return
			}
			h.logger.Warn("tenant ticket create adopt", "tenant", tenantID, "ticket", ticket.ID, "goal", goalID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		ticket = adopted
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "ticket.create",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"ticket_id": ticket.ID, "title": ticket.Title}),
	}); err != nil {
		h.logger.Warn("audit ticket.create", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusCreated, ticketOpenAPI(ticket, nil))
}

// TenantTicketAdopt handles POST /api/tenants/{id}/tickets/{ticketId}/adopt.
func (h *Handler) TenantTicketAdopt(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ticketID := r.PathValue("ticketId")

	body, err := readAllBounded(r.Body, 1<<16)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req openapi.TenantTicketAdoptRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	goalID := strings.TrimSpace(req.GoalId)
	if goalID == "" {
		writeParamError(w, "goal_id", "is required")
		return
	}
	var themeID *string
	if req.ThemeId != nil {
		trimmed := strings.TrimSpace(*req.ThemeId)
		if trimmed != "" {
			themeID = &trimmed
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	ticket, adoption, err := h.store.AdoptTicket(ctx, tenantID, ticketID, goalID, themeID, sessionActor(r))
	if err != nil {
		if errors.Is(err, store.ErrTicketNotFound) {
			http.Error(w, "ticket not found", http.StatusNotFound)
			return
		}
		if errors.Is(err, store.ErrInvalidTicket) {
			writeParamError(w, "ticket", err.Error())
			return
		}
		h.logger.Warn("tenant ticket adopt", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	var latestVerdict *store.TriageVerdict
	if v, err := h.store.GetLatestTriageVerdict(ctx, tenantID, ticket.ID); err == nil {
		vCopy := v
		latestVerdict = &vCopy
	} else if !errors.Is(err, store.ErrUnknownTriageVerdict) {
		h.logger.Warn("tenant ticket adopt triage verdict", "tenant", tenantID, "ticket", ticketID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, openapi.TenantTicketAdoptResponse{
		Ticket:   ticketOpenAPI(ticket, latestVerdict),
		Adoption: ticketAdoptionOpenAPI(adoption),
	})
}
