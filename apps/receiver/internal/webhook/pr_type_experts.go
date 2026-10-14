package webhook

// pr_type_experts (BOOP-292d): the PR-type → default-skill-pool
// table. The submit-time resolver threads the table to the Job as
// BOOP_PR_TYPE_EXPERTS_JSON; the admin GET/PATCH let an operator
// override the runner's static pools. Admin routes are platform-
// admin gated in main.go, matching the skills CRUD.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// resolvePRTypeExpertsJSON marshals the table for the Job env.
// A disabled store or an empty table yields "" (the runner's
// static map applies); a store error degrades the same way so a
// transient blip cannot hard-fail a webhook — the runner keeps
// working on its built-in defaults.
func (h *Handler) resolvePRTypeExpertsJSON(ctx context.Context) string {
	if h.store == nil {
		return ""
	}
	raw, err := h.store.PRTypeExpertsJSON(ctx)
	if err != nil {
		h.logger.Warn("pr_type_experts resolve", "err", err)
		return ""
	}
	return raw
}

// AdminListPRTypeExperts serves GET /api/admin/pr_type_experts.
func (h *Handler) AdminListPRTypeExperts(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	pools, err := h.store.ListPRTypeExperts(r.Context())
	if err != nil {
		h.logger.Warn("list pr_type_experts", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pr_type_experts": pools})
}

// adminPRTypeExpertsPatchRequest is the PATCH body. A single
// field: the replacement pool, named by skill slug.
type adminPRTypeExpertsPatchRequest struct {
	SkillNames *[]string `json:"skill_names"`
}

// AdminPatchPRTypeExpert serves
// PATCH /api/admin/pr_type_experts/{pr_type}. Audited as
// pr_type_experts.<type>.update. Every named skill must exist in
// the skills catalog — a typo would otherwise thread a pool the
// runner silently drops at dispatch time (fail closed, not
// silent).
func (h *Handler) AdminPatchPRTypeExpert(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	prType := r.PathValue("pr_type")
	var req adminPRTypeExpertsPatchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if req.SkillNames == nil {
		http.Error(w, "skill_names is required", http.StatusBadRequest)
		return
	}
	names := *req.SkillNames
	if len(names) == 0 {
		http.Error(w, "skill_names must not be empty", http.StatusBadRequest)
		return
	}
	if len(names) > 20 {
		http.Error(w, "skill_names must have at most 20 entries", http.StatusBadRequest)
		return
	}
	known, err := h.skillNameSet(r.Context())
	if err != nil {
		h.logger.Warn("pr_type_experts skill lookup", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	for _, name := range names {
		if !known[name] {
			http.Error(w, "unknown skill: "+name, http.StatusBadRequest)
			return
		}
	}
	saved, err := h.store.PatchPRTypeExpert(r.Context(), prType, names)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPRType) {
			http.Error(w, "unknown pr_type", http.StatusNotFound)
			return
		}
		h.logger.Warn("patch pr_type_experts", "pr_type", prType, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, aerr := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
		Action:   "pr_type_experts." + prType + ".update",
		Actor:    adminActorFrom(r),
		TargetID: prType,
		Details:  auditDetailsJSON(map[string]any{"skill_names": saved.SkillNames}),
	}); aerr != nil {
		h.logger.Warn("patch pr_type_experts audit", "pr_type", prType, "err", aerr)
		http.Error(w, "audit failed", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

// skillNameSet returns the set of catalog skill names, for
// validating a pool before it is written.
func (h *Handler) skillNameSet(ctx context.Context) (map[string]bool, error) {
	all, err := h.store.ListSkills(ctx)
	if err != nil {
		return nil, err
	}
	set := make(map[string]bool, len(all))
	for _, sk := range all {
		set[sk.Name] = true
	}
	return set, nil
}
