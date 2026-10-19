package webhook

// Mined rules persistence (BOOP-324).
//
// The runner's rule miner writes candidate rules; the dashboard
// approves them. Runner endpoints are gated on X-BOOP-Runner-Token.
// Admin endpoints are gated on session + platform admin, with tenant
// in the URL path.

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const minedRuleMaxBytes = 1 << 20 // 1 MiB

type minedRuleRequest struct {
	RuleBody   string  `json:"rule_body"`
	SourcePRs  []int   `json:"source_prs"`
	Confidence float64 `json:"confidence"`
}

type minedRuleApproveRequest struct {
	ApprovedBy string `json:"approved_by"`
}

type minedRuleWire struct {
	ID         int64   `json:"id"`
	TenantID   string  `json:"tenant_id"`
	RuleBody   string  `json:"rule_body"`
	SourcePRs  []int   `json:"source_prs"`
	Confidence float64 `json:"confidence"`
	Approved   bool    `json:"approved"`
	ApprovedBy string  `json:"approved_by"`
	ApprovedAt string  `json:"approved_at,omitempty"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
}

func (h *Handler) minedRuleToWire(r store.MinedRule) minedRuleWire {
	wire := minedRuleWire{
		ID:         r.ID,
		TenantID:   r.TenantID,
		RuleBody:   r.RuleBody,
		SourcePRs:  parseSourcePRs(r.SourcePRs),
		Confidence: r.Confidence,
		Approved:   r.Approved,
		ApprovedBy: r.ApprovedBy,
		CreatedAt:  r.CreatedAt.Format(http.TimeFormat),
		UpdatedAt:  r.UpdatedAt.Format(http.TimeFormat),
	}
	// A candidate has never been approved, so it carries no
	// approval time. The field is omitted rather than sent as the
	// zero time — "not approved yet" and "approved at the epoch"
	// are different facts, and the omitempty keeps the absent case
	// absent.
	if r.ApprovedAt != nil {
		wire.ApprovedAt = r.ApprovedAt.Format(http.TimeFormat)
	}
	return wire
}

// parseSourcePRs decodes the JSONB source_prs column into the wire
// array. A malformed document decodes to an empty array rather than
// failing the read: the array is provenance, not the rule itself,
// and a rule whose PR list cannot be read is still a usable rule.
func parseSourcePRs(raw json.RawMessage) []int {
	if len(raw) == 0 {
		return []int{}
	}
	var prs []int
	if err := json.Unmarshal(raw, &prs); err != nil {
		return []int{}
	}
	if prs == nil {
		return []int{}
	}
	return prs
}

// MinedRulesList handles GET /api/runs/{id}/mined-rules — the
// runner's read adapter. Job-token gated.
func (h *Handler) MinedRulesList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, runID) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("list mined rules: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	approved := r.URL.Query().Get("approved")
	var rules []store.MinedRule
	if approved == "true" {
		rules, err = h.store.ListApprovedMinedRules(r.Context(), run.TenantID)
	} else if approved == "false" {
		rules, err = h.store.ListCandidateMinedRules(r.Context(), run.TenantID)
	} else {
		rules, err = h.store.ListApprovedMinedRules(r.Context(), run.TenantID)
	}
	if err != nil {
		h.logger.Warn("list mined rules", "tenant", run.TenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]minedRuleWire, len(rules))
	for i, r := range rules {
		wire[i] = h.minedRuleToWire(r)
	}
	writeJSON(w, http.StatusOK, wire)
}

// MinedRulesCreate handles POST /api/runs/{id}/mined-rules — the
// runner's write adapter. Job-token gated.
func (h *Handler) MinedRulesCreate(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	runID := r.PathValue("id")
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, runID) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	var body minedRuleRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, minedRuleMaxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("mined rules create: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	sourcePRsJSON, err := json.Marshal(body.SourcePRs)
	if err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	created, err := h.store.CreateMinedRule(r.Context(), store.MinedRule{
		TenantID:   run.TenantID,
		RuleBody:   body.RuleBody,
		SourcePRs:  sourcePRsJSON,
		Confidence: body.Confidence,
	})
	if err != nil {
		h.logger.Warn("create mined rule", "tenant", run.TenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("mined rule created", "tenant", run.TenantID, "id", created.ID)
	writeJSON(w, http.StatusCreated, h.minedRuleToWire(created))
}

// MinedRulesApprove handles POST /api/admin/tenants/{tenantId}/mined-rules/{id}/approve
// Admin endpoint: session + platform admin gated, tenant in path.
func (h *Handler) MinedRulesApprove(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}

	idStr := r.PathValue("id")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid rule id", http.StatusBadRequest)
		return
	}

	var body minedRuleApproveRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, minedRuleMaxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.ApprovedBy == "" {
		http.Error(w, "approved_by required", http.StatusBadRequest)
		return
	}

	approved, err := h.store.ApproveMinedRule(r.Context(), tenantID, id, body.ApprovedBy)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMinedRule) {
			http.Error(w, "rule not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("approve mined rule", "tenant", tenantID, "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("mined rule approved", "tenant", tenantID, "id", id, "by", body.ApprovedBy)
	writeJSON(w, http.StatusOK, h.minedRuleToWire(approved))
}

// MinedRulesDelete handles DELETE /api/admin/tenants/{tenantId}/mined-rules/{id}
// Admin endpoint: session + platform admin gated, tenant in path.
func (h *Handler) MinedRulesDelete(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}

	idStr := r.PathValue("id")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid rule id", http.StatusBadRequest)
		return
	}

	if err := h.store.DeleteMinedRule(r.Context(), tenantID, id); err != nil {
		if errors.Is(err, store.ErrUnknownMinedRule) {
			http.Error(w, "rule not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("delete mined rule", "tenant", tenantID, "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("mined rule deleted", "tenant", tenantID, "id", id)
	w.WriteHeader(http.StatusNoContent)
}
