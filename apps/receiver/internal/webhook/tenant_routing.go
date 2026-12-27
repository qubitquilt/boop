package webhook

// Tenant-facing routing rules endpoints:
//
//	GET /api/tenants/{id}/routing
//	PUT /api/tenants/{id}/routing/{eventType}
//
// Merges platform default rules (tenant_id = "") with tenant overrides
// while enforcing BOOP-563 tenant override bounds in store.UpsertRoutingRule.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func buildEffectiveRoutingRule(platform, override store.RoutingRule, hasOverride bool) openapi.TenantRoutingRule {
	effective := platform
	if hasOverride {
		effective = override
	}
	canOverride := platform.ProfileName != "" && platform.Enabled
	return openapi.TenantRoutingRule{
		EventType:       platform.EventType,
		ProfileName:     effective.ProfileName,
		Enabled:         effective.Enabled,
		PlatformEnabled: platform.Enabled,
		CanOverride:     canOverride,
		Overridden:      hasOverride,
		UpdatedAt:       effective.UpdatedAt,
	}
}

// TenantRoutingList handles GET /api/tenants/{id}/routing.
func (h *Handler) TenantRoutingList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	defaults, err := h.store.ListRoutingRules(ctx, "")
	if err != nil {
		h.logger.Warn("tenant routing list defaults", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	overrides, err := h.store.ListRoutingRules(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant routing list overrides", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	overrideByEvent := make(map[string]store.RoutingRule, len(overrides))
	for _, ov := range overrides {
		overrideByEvent[ov.EventType] = ov
	}

	out := make([]openapi.TenantRoutingRule, 0, len(defaults))
	for _, def := range defaults {
		ov, hasOv := overrideByEvent[def.EventType]
		out = append(out, buildEffectiveRoutingRule(def, ov, hasOv))
	}
	writeJSON(w, http.StatusOK, openapi.TenantRoutingResponse{Rules: out})
}

// TenantRoutingPut handles PUT /api/tenants/{id}/routing/{eventType}.
func (h *Handler) TenantRoutingPut(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	eventType := strings.TrimSpace(r.PathValue("eventType"))
	if eventType == "" {
		writeParamError(w, "eventType", "is required")
		return
	}

	raw, err := readAllBounded(r.Body, 1<<14)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req openapi.PutTenantRoutingRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	saved, err := h.store.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:  tenantID,
		EventType: eventType,
		Enabled:   req.Enabled,
	})
	if err != nil {
		if errors.Is(err, store.ErrRoutingBoundViolation) || errors.Is(err, store.ErrUnknownProfile) {
			writeParamError(w, "eventType", err.Error())
			return
		}
		h.logger.Warn("tenant routing put", "tenant", tenantID, "event", eventType, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "routing.update",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"event_type": eventType, "enabled": saved.Enabled}),
	}); err != nil {
		h.logger.Warn("audit routing.update", "tenant", tenantID, "err", err)
	}

	defaults, err := h.store.ListRoutingRules(ctx, "")
	if err != nil {
		h.logger.Warn("tenant routing put defaults", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	var platform store.RoutingRule
	for _, d := range defaults {
		if d.EventType == eventType {
			platform = d
			break
		}
	}
	writeJSON(w, http.StatusOK, buildEffectiveRoutingRule(platform, saved, true))
}
