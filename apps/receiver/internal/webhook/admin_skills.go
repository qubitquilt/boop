package webhook

// Admin skills + tier-ceiling API (BOOP-49) and the
// tenant skills list (D8). The skills table backs the
// dispatch catalog; the ceiling turns the pricing ladder
// into a feature.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// auditDetailsJSON marshals the audit envelope; a marshal
// failure yields "{}" (the log line carries the same facts).
func auditDetailsJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

// AdminListSkills serves GET /api/admin/skills?tier_min=&enabled=.
func (h *Handler) AdminListSkills(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	all, err := h.store.ListSkills(r.Context())
	if err != nil {
		h.logger.Warn("list skills", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// The filters are Go-side: the table is tens of rows and
	// the admin UI wants the full set anyway.
	out := make([]store.Skill, 0, len(all))
	for _, sk := range all {
		if t := r.URL.Query().Get("tier_min"); t != "" && string(sk.TierMin) != t {
			continue
		}
		if e := r.URL.Query().Get("enabled"); e != "" {
			want := e == "true" || e == "1"
			if sk.Enabled != want {
				continue
			}
		}
		out = append(out, sk)
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": out})
}

// AdminGetSkill serves GET /api/admin/skills/{name}.
func (h *Handler) AdminGetSkill(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	sk, err := h.store.GetSkill(r.Context(), r.PathValue("name"))
	if err != nil {
		if errors.Is(err, store.ErrUnknownSkill) {
			http.Error(w, "unknown skill", http.StatusNotFound)
			return
		}
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, sk)
}

// adminSkillPatchRequest is the PATCH body (BOOP-49).
type adminSkillPatchRequest struct {
	PromptTemplate     json.RawMessage `json:"prompt_template,omitempty"`
	ModelDefault       *string         `json:"model_default,omitempty"`
	TemperatureDefault *float64        `json:"temperature_default,omitempty"`
	TierMin            *string         `json:"tier_min,omitempty"`
	Enabled            *bool           `json:"enabled,omitempty"`
	MaxConcurrency     *int            `json:"max_concurrency,omitempty"`
}

// AdminPatchSkill serves PATCH /api/admin/skills/{name}.
// Audited as skill.<name>.update with the changed fields.
func (h *Handler) AdminPatchSkill(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	name := r.PathValue("name")
	var req adminSkillPatchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	patch := store.SkillPatch{
		ModelDefault:       req.ModelDefault,
		TemperatureDefault: req.TemperatureDefault,
		Enabled:            req.Enabled,
		MaxConcurrency:     req.MaxConcurrency,
	}
	if req.PromptTemplate != nil {
		if !json.Valid(req.PromptTemplate) {
			http.Error(w, "prompt_template must be valid JSON", http.StatusBadRequest)
			return
		}
		patch.PromptTemplate = &req.PromptTemplate
	}
	if req.TierMin != nil {
		tm := store.TenantPlan(*req.TierMin)
		patch.TierMin = &tm
	}
	saved, err := h.store.PatchSkill(r.Context(), name, patch)
	if err != nil {
		if errors.Is(err, store.ErrUnknownSkill) {
			http.Error(w, "unknown skill", http.StatusNotFound)
			return
		}
		h.logger.Warn("patch skill", "name", name, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, aerr := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
		Action:   "skill." + name + ".update",
		Actor:    adminActorFrom(r),
		TargetID: name,
		Details:  auditDetailsJSON(map[string]any{
			"enabled":         saved.Enabled,
			"tier_min":        string(saved.TierMin),
			"max_concurrency": saved.MaxConcurrency,
		}),
	}); aerr != nil {
		h.logger.Warn("patch skill audit", "name", name, "err", aerr)
		http.Error(w, "audit failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

// tierPacketQuotaResponse projects the store row onto the wire
// schema. The store struct is not the response: a store field rename
// must not ship as a silent wire change (the column rename in
// BOOP-1370 is exactly the edit that reached three generated clients
// through the json tags), so the shape comes from the generated type
// and the compiler catches a drift.
func tierPacketQuotaResponse(q store.TierPacketQuota) openapi.TierPacketQuota {
	return openapi.TierPacketQuota{
		Tier:                openapi.TierPacketQuotaTier(q.Tier),
		MaxPacketsPerReview: q.MaxPacketsPerReview,
		Description:         q.Description,
	}
}

// AdminPatchTier serves PATCH /api/admin/tiers/{tier} — the
// per-tier packet ceiling only (BOOP-49 D2: review caps
// stay with the BOOP-10/BOOP-21 gates; no duplication). The
// ceiling counts packets (BOOP-1370), not skills.
func (h *Handler) AdminPatchTier(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		MaxPacketsPerReview *int `json:"max_packets_per_review"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if req.MaxPacketsPerReview == nil || *req.MaxPacketsPerReview < 1 || *req.MaxPacketsPerReview > 100 {
		http.Error(w, "max_packets_per_review must be 1..100", http.StatusBadRequest)
		return
	}
	tier := store.TenantPlan(r.PathValue("tier"))
	q, err := h.store.UpdateTierPacketQuota(r.Context(), tier, *req.MaxPacketsPerReview)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "unknown tier", http.StatusNotFound)
			return
		}
		h.logger.Warn("patch tier", "tier", tier, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, aerr := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
		Action:   "tier." + string(tier) + ".update",
		Actor:    adminActorFrom(r),
		TargetID: string(tier),
		Details:  auditDetailsJSON(map[string]any{"max_packets_per_review": *req.MaxPacketsPerReview}),
	}); aerr != nil {
		h.logger.Warn("patch tier audit", "tier", tier, "err", aerr)
		http.Error(w, "audit failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, tierPacketQuotaResponse(q))
}

// TenantListSkills serves GET /api/tenants/{id}/skills — the
// settings page's resolved list: the tenant's eligible skills
// with the ceiling (D8: "N of M enabled · ceiling C for
// <Tier>"). The toggle PATCHes default_skill_set; this
// endpoint is read-only.
func (h *Handler) TenantListSkills(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	res, err := h.store.ResolveSkills(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant skills resolve", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	all, err := h.store.ListSkills(r.Context())
	if err != nil {
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	eligible := 0
	for _, sk := range all {
		if sk.Enabled && store.TierRank(string(sk.TierMin)) <= store.TierRank(res.Plan) {
			eligible++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"skills": res.Skills,
		"plan":   res.Plan,
		"quota":  res.Quota,
		"eligible_count": eligible,
	})
}
