package webhook

// Relevance provenance persistence (BOOP-325).
//
// The runner's validator posts the team's verdict on a finding;
// the dashboard can query the provenance index. Runner endpoints
// are job-token gated. Dashboard endpoints are session-gated with
// tenant in path.

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const relevanceProvenanceMaxBytes = 1 << 18 // 256 KiB

type relevanceProvenanceRequest struct {
	FindingKey string `json:"finding_key"`
	Verdict    string `json:"verdict"` // accepted | rejected | revised
	// FindingFacts is the JSON document the team saw at decision
	// time — the headline, the rationale, the location. It is an
	// OBJECT on the wire (not a JSON-encoded string) and lands in a
	// JSONB column, so the runner sends an object and reads an
	// object. The decoder is strict about unknown keys, so a
	// malformed document is a 400 rather than a silently-dropped
	// field.
	FindingFacts json.RawMessage `json:"finding_facts"`
}

type relevanceProvenanceWire struct {
	TenantID     string          `json:"tenant_id"`
	FindingKey   string          `json:"finding_key"`
	Verdict      string          `json:"verdict"`
	FindingFacts json.RawMessage `json:"finding_facts"`
	DecidedBy    string          `json:"decided_by"`
	DecidedAt    string          `json:"decided_at"`
}

func (h *Handler) relevanceProvenanceToWire(r store.RelevanceProvenance) relevanceProvenanceWire {
	facts := r.FindingFacts
	if len(facts) == 0 {
		facts = json.RawMessage("{}")
	}
	return relevanceProvenanceWire{
		TenantID:     r.TenantID,
		FindingKey:   r.FindingKey,
		Verdict:      r.Verdict,
		FindingFacts: facts,
		DecidedBy:    r.DecidedBy,
		DecidedAt:    r.DecidedAt.Format(http.TimeFormat),
	}
}

// RelevanceProvenanceGet handles GET /api/runs/{id}/relevance-provenance
// Runner endpoint: job-token gated, finding_key in query.
func (h *Handler) RelevanceProvenanceGet(w http.ResponseWriter, r *http.Request) {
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

	findingKey := r.URL.Query().Get("finding_key")
	if findingKey == "" {
		http.Error(w, "finding_key required", http.StatusBadRequest)
		return
	}

	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("get relevance provenance: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	prov, err := h.store.GetRelevanceProvenance(r.Context(), run.TenantID, findingKey)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRelevanceProvenance) {
			http.Error(w, "no provenance for this finding", http.StatusNotFound)
			return
		}
		h.logger.Warn("get relevance provenance", "tenant", run.TenantID, "key", findingKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	writeJSON(w, http.StatusOK, h.relevanceProvenanceToWire(prov))
}

// RelevanceProvenanceList handles GET /api/runs/{id}/relevance-provenance/list
// Runner endpoint: job-token gated, lists all provenance for the run's tenant.
func (h *Handler) RelevanceProvenanceList(w http.ResponseWriter, r *http.Request) {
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
		h.logger.Warn("list relevance provenance: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	provs, err := h.store.ListRelevanceProvenance(r.Context(), run.TenantID)
	if err != nil {
		h.logger.Warn("list relevance provenance", "tenant", run.TenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]relevanceProvenanceWire, len(provs))
	for i, p := range provs {
		wire[i] = h.relevanceProvenanceToWire(p)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RelevanceProvenancePost handles POST /api/runs/{id}/relevance-provenance
// Runner endpoint: job-token gated, writes a provenance record.
func (h *Handler) RelevanceProvenancePost(w http.ResponseWriter, r *http.Request) {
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

	var body relevanceProvenanceRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, relevanceProvenanceMaxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.FindingKey == "" || body.Verdict == "" {
		http.Error(w, "finding_key and verdict required", http.StatusBadRequest)
		return
	}
	if body.Verdict != "accepted" && body.Verdict != "rejected" && body.Verdict != "revised" {
		http.Error(w, "verdict must be accepted, rejected, or revised", http.StatusBadRequest)
		return
	}
	// The facts document is optional; an absent one is an empty
	// object, which is what the column's default carries. A
	// present-but-malformed one is a 400 — the caller sent
	// something the column cannot hold.
	if len(body.FindingFacts) == 0 {
		body.FindingFacts = json.RawMessage("{}")
	}
	if !json.Valid(body.FindingFacts) {
		http.Error(w, "finding_facts must be a JSON document", http.StatusBadRequest)
		return
	}

	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("relevance provenance post: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	// The Run row doesn't carry author login; the PR row does.
	// For runner-posted provenance, use "runner" as the actor.
	// Dashboard-admin endpoints would use the session actor.
	decidedBy := "runner"

	saved, err := h.store.UpsertRelevanceProvenance(r.Context(), store.RelevanceProvenance{
		TenantID:     run.TenantID,
		FindingKey:   body.FindingKey,
		Verdict:      body.Verdict,
		FindingFacts: body.FindingFacts,
		DecidedBy:    decidedBy,
	})
	if err != nil {
		h.logger.Warn("upsert relevance provenance", "tenant", run.TenantID, "key", body.FindingKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("relevance provenance recorded", "tenant", run.TenantID, "key", body.FindingKey, "verdict", body.Verdict)
	writeJSON(w, http.StatusOK, h.relevanceProvenanceToWire(saved))
}

// RelevanceProvenanceDashboardGet handles GET /api/admin/tenants/{tenantId}/relevance-provenance/{findingKey}
// Dashboard admin endpoint: session + platform admin gated.
func (h *Handler) RelevanceProvenanceDashboardGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	findingKey := r.PathValue("findingKey")
	if tenantID == "" || findingKey == "" {
		http.Error(w, "tenant_id and finding_key required", http.StatusBadRequest)
		return
	}

	prov, err := h.store.GetRelevanceProvenance(r.Context(), tenantID, findingKey)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRelevanceProvenance) {
			http.Error(w, "no provenance for this finding", http.StatusNotFound)
			return
		}
		h.logger.Warn("get relevance provenance (admin)", "tenant", tenantID, "key", findingKey, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	writeJSON(w, http.StatusOK, h.relevanceProvenanceToWire(prov))
}

// RelevanceProvenanceDashboardList handles GET /api/admin/tenants/{tenantId}/relevance-provenance
// Dashboard admin endpoint: session + platform admin gated.
func (h *Handler) RelevanceProvenanceDashboardList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}

	provs, err := h.store.ListRelevanceProvenance(r.Context(), tenantID)
	if err != nil {
		h.logger.Warn("list relevance provenance (admin)", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]relevanceProvenanceWire, len(provs))
	for i, p := range provs {
		wire[i] = h.relevanceProvenanceToWire(p)
	}
	writeJSON(w, http.StatusOK, wire)
}
