package webhook

// Tenant-facing Knowledge Hub endpoints:
//
//	GET    /api/tenants/{id}/knowledge/learnings
//	PUT    /api/tenants/{id}/knowledge/learnings/{owner}/{repo}
//	GET    /api/tenants/{id}/knowledge/rules
//	POST   /api/tenants/{id}/knowledge/rules/{ruleId}/approve
//	DELETE /api/tenants/{id}/knowledge/rules/{ruleId}
//	GET    /api/tenants/{id}/knowledge/risk-areas
//
// Read endpoints require RoleMember; mutating endpoints require RoleAdmin.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const maxRepoLearningBodyBytes = 200_000

func repoLearningOpenAPI(l store.RepoLearnings) openapi.RepoLearning {
	return openapi.RepoLearning{
		Owner:        l.Owner,
		Repo:         l.Repo,
		Body:         l.Body,
		Revision:     l.Revision,
		UpdatedRunId: l.UpdatedRunID,
		CreatedAt:    l.CreatedAt,
		UpdatedAt:    l.UpdatedAt,
	}
}

func minedRuleOpenAPI(r store.MinedRule) openapi.MinedRule {
	return openapi.MinedRule{
		Id:         r.ID,
		RuleBody:   r.RuleBody,
		SourcePrs:  parseSourcePRs(r.SourcePRs),
		Confidence: r.Confidence,
		Approved:   r.Approved,
		ApprovedBy: r.ApprovedBy,
		ApprovedAt: r.ApprovedAt,
		CreatedAt:  r.CreatedAt,
		UpdatedAt:  r.UpdatedAt,
	}
}

func riskAreaOpenAPI(a store.RiskArea) openapi.RiskArea {
	return openapi.RiskArea{
		Owner:         a.Owner,
		Repo:          a.Repo,
		Path:          a.Path,
		LineStart:     a.LineStart,
		LineEnd:       a.LineEnd,
		FixingPr:      a.FixingPR,
		BugKind:       a.BugKind,
		SeverityAtFix: a.SeverityAtFix,
		CreatedAt:     a.CreatedAt,
	}
}

// TenantLearningsList handles GET /api/tenants/{id}/knowledge/learnings.
func (h *Handler) TenantLearningsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	rows, err := h.store.ListRepoLearningsForTenant(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant learnings list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.RepoLearning, 0, len(rows))
	for _, row := range rows {
		out = append(out, repoLearningOpenAPI(row))
	}
	writeJSON(w, http.StatusOK, openapi.TenantLearningsResponse{Learnings: out})
}

// TenantLearningPut handles PUT /api/tenants/{id}/knowledge/learnings/{owner}/{repo}.
func (h *Handler) TenantLearningPut(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	owner := strings.TrimSpace(r.PathValue("owner"))
	repo := strings.TrimSpace(r.PathValue("repo"))
	if owner == "" || repo == "" {
		writeParamError(w, "repo", "owner and repo are required")
		return
	}

	raw, err := readAllBounded(r.Body, maxRepoLearningBodyBytes+4096)
	if err != nil {
		writeParamError(w, "body", err.Error())
		return
	}
	var req struct {
		Body             string `json:"body"`
		ExpectedRevision *int64 `json:"expected_revision"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		writeParamError(w, "body", "invalid json")
		return
	}
	if len(req.Body) > maxRepoLearningBodyBytes {
		writeParamError(w, "body", "exceeds maximum length of 200000 bytes")
		return
	}

	if req.ExpectedRevision == nil {
		writeParamError(w, "expected_revision", "is required")
		return
	}
	if *req.ExpectedRevision < 0 {
		writeParamError(w, "expected_revision", "must be >= 0")
		return
	}
	expectedRev := *req.ExpectedRevision

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	saved, err := h.store.UpsertRepoLearnings(ctx, store.RepoLearnings{
		TenantID: tenantID,
		Owner:    owner,
		Repo:     repo,
		Body:     req.Body,
		Revision: expectedRev,
	})
	if err != nil {
		if errors.Is(err, store.ErrStaleLearnings) {
			writeJSON(w, http.StatusConflict, map[string]string{
				"field":   "expected_revision",
				"message": "This learnings document was updated by another review or editor. Reload before saving.",
			})
			return
		}
		h.logger.Warn("tenant learning put", "tenant", tenantID, "owner", owner, "repo", repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "knowledge.learning.update",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"owner": owner, "repo": repo, "revision": saved.Revision}),
	}); err != nil {
		h.logger.Warn("audit knowledge.learning.update", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, repoLearningOpenAPI(saved))
}

// TenantMinedRulesList handles GET /api/tenants/{id}/knowledge/rules.
func (h *Handler) TenantMinedRulesList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	approved, err := h.store.ListApprovedMinedRules(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant mined rules approved", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	candidates, err := h.store.ListCandidateMinedRules(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant mined rules candidates", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	outApproved := make([]openapi.MinedRule, 0, len(approved))
	for _, rule := range approved {
		outApproved = append(outApproved, minedRuleOpenAPI(rule))
	}
	outCandidates := make([]openapi.MinedRule, 0, len(candidates))
	for _, rule := range candidates {
		outCandidates = append(outCandidates, minedRuleOpenAPI(rule))
	}
	writeJSON(w, http.StatusOK, openapi.TenantMinedRulesResponse{
		Approved:   outApproved,
		Candidates: outCandidates,
	})
}

// TenantMinedRuleApprove handles POST /api/tenants/{id}/knowledge/rules/{ruleId}/approve.
func (h *Handler) TenantMinedRuleApprove(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ruleID, err := strconv.ParseInt(r.PathValue("ruleId"), 10, 64)
	if err != nil || ruleID <= 0 {
		writeParamError(w, "ruleId", "must be a positive integer")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	actor := sessionActor(r)
	rule, err := h.store.ApproveMinedRule(ctx, tenantID, ruleID, actor)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMinedRule) {
			http.Error(w, "mined rule not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant mined rule approve", "tenant", tenantID, "rule", ruleID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "knowledge.rule.approve",
		Actor:    actor,
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"rule_id": ruleID}),
	}); err != nil {
		h.logger.Warn("audit knowledge.rule.approve", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, minedRuleOpenAPI(rule))
}

// TenantMinedRuleDelete handles DELETE /api/tenants/{id}/knowledge/rules/{ruleId}.
func (h *Handler) TenantMinedRuleDelete(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ruleID, err := strconv.ParseInt(r.PathValue("ruleId"), 10, 64)
	if err != nil || ruleID <= 0 {
		writeParamError(w, "ruleId", "must be a positive integer")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.store.DeleteMinedRule(ctx, tenantID, ruleID); err != nil {
		if errors.Is(err, store.ErrUnknownMinedRule) {
			http.Error(w, "mined rule not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant mined rule delete", "tenant", tenantID, "rule", ruleID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "knowledge.rule.delete",
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"rule_id": ruleID}),
	}); err != nil {
		h.logger.Warn("audit knowledge.rule.delete", "tenant", tenantID, "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

// TenantRiskAreasList handles GET /api/tenants/{id}/knowledge/risk-areas.
func (h *Handler) TenantRiskAreasList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	areas, err := h.store.ListRiskAreasForTenant(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant risk areas list", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.RiskArea, 0, len(areas))
	for _, area := range areas {
		out = append(out, riskAreaOpenAPI(area))
	}
	writeJSON(w, http.StatusOK, openapi.TenantRiskAreasResponse{RiskAreas: out})
}
