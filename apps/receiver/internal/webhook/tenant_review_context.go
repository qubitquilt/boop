package webhook

// Member-accessible review context endpoint for local CLI reviews:
//
//	GET /api/tenants/{id}/review-context?owner=<owner>&repo=<repo>
//
// Returns the non-secret review configuration resolved through the same
// helpers used by submitIntent (persona, skills, models, routing,
// PR-type experts, feature flags, approved mined rules, and optional
// repo learnings). Never exposes BYOK keys, tokens, secrets, or DSNs.

import (
	"context"
	"errors"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func optionalString(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

// TenantReviewContext handles GET /api/tenants/{id}/review-context.
func (h *Handler) TenantReviewContext(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	owner := strings.TrimSpace(r.URL.Query().Get("owner"))
	repo := strings.TrimSpace(r.URL.Query().Get("repo"))

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	userID, _ := tenantSubjectUserID(r)
	inline := h.resolveTenantConfigInline(ctx, tenantID)
	runFlags := h.resolveFeatureFlagSetForSubmit(ctx, tenantID, owner, repo, userID)
	featureFlagsJSON := marshalFeatureFlags(runFlags)
	prTypeExpertsJSON := h.resolvePRTypeExpertsJSON(ctx)

	approved, err := h.store.ListApprovedMinedRules(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant review-context approved rules", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	outApproved := make([]openapi.MinedRule, 0, len(approved))
	for _, rule := range approved {
		outApproved = append(outApproved, minedRuleOpenAPI(rule))
	}

	resp := openapi.TenantReviewContextResponse{
		TenantId:            tenantID,
		PersonaJson:         optionalString(inlinePersona(inline)),
		PersonaAddendumJson: optionalString(inlinePersonaAddendum(inline)),
		PersonaSlug:         optionalString(inlinePersonaSlug(inline)),
		SkillsJson:          optionalString(inlineSkillsJSON(inline)),
		SkillQuota:          optionalString(inlineSkillQuota(inline)),
		SkillsTierMin:       optionalString(inlineSkillsTier(inline)),
		DefaultSkillSetJson: optionalString(inlineDefaultSkillSet(inline)),
		CustomSkillsJson:    optionalString(inlineCustomSkills(inline)),
		PacketSetJson:       optionalString(inlinePacketSetJSON(inline)),
		ModelsJson:          optionalString(inlineModels(inline)),
		ModelRoutingJson:    optionalString(h.cfg.ModelRoutingJSON),
		PrTypeExpertsJson:   optionalString(prTypeExpertsJSON),
		FeatureFlagsJson:    optionalString(featureFlagsJSON),
		ApprovedMinedRules:  outApproved,
	}

	if owner != "" && repo != "" {
		doc, err := h.store.GetRepoLearnings(ctx, tenantID, owner, repo)
		if err != nil && !errors.Is(err, store.ErrUnknownRepoLearnings) {
			h.logger.Warn("tenant review-context repo learnings", "tenant", tenantID, "owner", owner, "repo", repo, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		if err == nil {
			learning := repoLearningOpenAPI(doc)
			resp.RepoLearnings = &learning
		}
	}

	writeJSON(w, http.StatusOK, resp)
}
