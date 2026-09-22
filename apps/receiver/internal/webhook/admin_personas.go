package webhook

// Admin persona API (BOOP-291h): platform-admin CRUD over
// the personas table plus the preview endpoint — the
// receiver half of BOOP-287f. The preview composes a fake
// walkthrough under the proposed persona + addendum and asks
// the configured model for one finding; the response is what
// the web-admin preview pane renders. Rate-limited at
// 10 calls/hour/admin (the ticket's number) because the call
// spends LLM budget on the platform key.

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/persona"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminListPersonas serves GET /api/admin/personas.
func (h *Handler) AdminListPersonas(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	rows, err := h.store.ListPersonas(r.Context())
	if err != nil {
		h.logger.Warn("list personas", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"personas": rows})
}

// AdminGetPersona serves GET /api/admin/personas/{id}.
func (h *Handler) AdminGetPersona(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	p, err := h.store.GetPersona(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, store.ErrUnknownPersona) {
			http.Error(w, "unknown persona", http.StatusNotFound)
			return
		}
		h.logger.Warn("get persona", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, p)
}

// adminPersonaPatchRequest is the PATCH body: the mutable
// persona columns.
type adminPersonaPatchRequest struct {
	DisplayName *string          `json:"display_name,omitempty"`
	Description *string          `json:"description,omitempty"`
	Body        json.RawMessage  `json:"body,omitempty"`
	TierMin     *string          `json:"tier_min,omitempty"`
}

// AdminPatchPersona serves PATCH /api/admin/personas/{id}.
// Audited as persona.<id>.update with the old/new diff.
func (h *Handler) AdminPatchPersona(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	actor := adminActorFrom(r)
	var req adminPersonaPatchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	prior, err := h.store.GetPersona(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPersona) {
			http.Error(w, "unknown persona", http.StatusNotFound)
			return
		}
		h.logger.Warn("patch persona read", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	updated := prior
	if req.DisplayName != nil {
		updated.DisplayName = *req.DisplayName
	}
	if req.Description != nil {
		updated.Description = *req.Description
	}
	if req.Body != nil {
		if !json.Valid(req.Body) {
			http.Error(w, "body must be valid JSON", http.StatusBadRequest)
			return
		}
		updated.Body = req.Body
	}
	if req.TierMin != nil {
		updated.TierMin = store.TenantPlan(*req.TierMin)
	}
	saved, err := h.store.UpsertPersona(r.Context(), updated)
	if err != nil {
		h.logger.Warn("patch persona write", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Audit the write with the old/new bodies. An audit
	// failure fails the call (same contract as the config
	// PATCH — a persona mutation without its audit row is
	// the gap the compliance view exists to catch).
	diff, _ := json.Marshal(map[string]any{
		"before": json.RawMessage(prior.Body),
		"after":  json.RawMessage(saved.Body),
		"tier_min": map[string]string{
			"before": string(prior.TierMin),
			"after":  string(saved.TierMin),
		},
	})
	if _, aerr := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
		Action:   "persona." + id + ".update",
		Actor:    actor,
		TargetID: id,
		Details:  string(diff),
	}); aerr != nil {
		h.logger.Warn("patch persona audit", "id", id, "err", aerr)
		http.Error(w, "audit failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

// adminActorFrom derives the audit actor from the session
// claims the middleware verified (the admin's GitHub user id
// or the OIDC subject for the SSO surface).
func adminActorFrom(r *http.Request) string {
	claims, ok := auth.ClaimsFromContext(r.Context())
	if !ok {
		return "admin:unknown"
	}
	if claims.Subject != "" {
		return "admin:" + claims.Subject
	}
	return "admin:unknown"
}

// personaPreviewRate is the 10/hour/admin cap the ticket
// sets (BOOP-291h): the preview spends LLM budget on the
// platform key.
var personaPreviewRate = rate.Every(time.Hour / 10)

// adminPersonaPreviewRequest is the preview body: a fake
// walkthrough (the PR the reviewer "reads") + a diff summary
// + the addendum to layer under the persona.
type adminPersonaPreviewRequest struct {
	Walkthrough  string          `json:"walkthrough"`
	DiffSummary  string          `json:"diff_summary"`
	Addendum     json.RawMessage `json:"addendum,omitempty"`
}

// AdminPersonaPreview serves POST
// /api/admin/personas/{id}/preview. 10 calls/hour/admin.
func (h *Handler) AdminPersonaPreview(w http.ResponseWriter, r *http.Request) {
	if h.cfg.OpenRouterAPIKey == "" {
		http.Error(w, "preview needs the platform OpenRouter key", http.StatusServiceUnavailable)
		return
	}
	claims, ok := auth.ClaimsFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if !h.allowPersonaPreview(claims.Subject) {
		http.Error(w, "preview rate limited (10/hour/admin)", http.StatusTooManyRequests)
		return
	}
	id := r.PathValue("id")
	var req adminPersonaPreviewRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	p, err := h.store.GetPersona(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPersona) {
			http.Error(w, "unknown persona", http.StatusNotFound)
			return
		}
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	rendered, err := persona.PreviewRender(r.Context(), h.cfg.OpenRouterAPIKey, persona.PreviewRequest{
		PersonaBody: p.Body,
		Addendum:    req.Addendum,
		Walkthrough: req.Walkthrough,
		DiffSummary: req.DiffSummary,
	})
	if err != nil {
		h.logger.Warn("persona preview", "id", id, "err", err)
		http.Error(w, "preview failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, rendered)
}

// allowPersonaPreview is the per-admin preview limiter, the
// same lazy-init shape as allowFeedback (NewHandler
// initialises the map at boot; this is the defence-in-depth
// fallback for Handler struct literals in tests).
func (h *Handler) allowPersonaPreview(admin string) bool {
	h.previewLimitersMu.Lock()
	defer h.previewLimitersMu.Unlock()
	if h.previewLimiters == nil {
		h.previewLimiters = make(map[string]*rate.Limiter)
	}
	limiter, ok := h.previewLimiters[admin]
	if !ok {
		limiter = rate.NewLimiter(personaPreviewRate, 10)
		h.previewLimiters[admin] = limiter
	}
	return limiter.Allow()
}

var _ = sync.Mutex{}

// TenantListPersonas serves GET /api/tenants/{id}/personas
// (BOOP-291 D7): the persona picker's data. Member gated by
// the route wiring; the list is tier-filtered to the
// tenant's plan so the picker never shows a persona the
// PATCH would reject.
func (h *Handler) TenantListPersonas(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	tenant, err := h.store.GetTenant(r.Context(), tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	all, err := h.store.ListPersonas(r.Context())
	if err != nil {
		h.logger.Warn("tenant persona list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	visible := make([]store.Persona, 0, len(all))
	for _, p := range all {
		if persona.ValidatePersonaChoice(string(p.TierMin), string(tenant.Plan)) == nil {
			visible = append(visible, p)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"personas": visible, "plan": string(tenant.Plan)})
}
