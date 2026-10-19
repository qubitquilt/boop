package webhook

// Risk areas persistence (BOOP-326).
//
// The runner posts risk areas when a bug fix is merged; the
// dashboard can query risk areas for a repo or find areas touching
// a given path/line range. Runner endpoints are job-token gated.
// Dashboard endpoints are session-gated with tenant in path.

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const riskAreaMaxBytes = 1 << 18 // 256 KiB

type riskAreaRequest struct {
	Owner          string `json:"owner"`
	Repo           string `json:"repo"`
	Path           string `json:"path"`
	LineStart      int64  `json:"line_start"`
	LineEnd        int64  `json:"line_end"`
	FixingPR       string `json:"fixing_pr"`
	BugKind        string `json:"bug_kind"`        // memory-safety | concurrency | linkage | logic | security | performance | other
	SeverityAtFix  string `json:"severity_at_fix"` // blocking | follow-up | optional | info
}

type riskAreaWire struct {
	TenantID       string `json:"tenant_id"`
	Owner          string `json:"owner"`
	Repo           string `json:"repo"`
	Path           string `json:"path"`
	LineStart      int64  `json:"line_start"`
	LineEnd        int64  `json:"line_end"`
	FixingPR       string `json:"fixing_pr"`
	BugKind        string `json:"bug_kind"`
	SeverityAtFix  string `json:"severity_at_fix"`
	CreatedAt      string `json:"created_at"`
}

func (h *Handler) riskAreaToWire(r store.RiskArea) riskAreaWire {
	return riskAreaWire{
		TenantID:      r.TenantID,
		Owner:         r.Owner,
		Repo:          r.Repo,
		Path:          r.Path,
		LineStart:     r.LineStart,
		LineEnd:       r.LineEnd,
		FixingPR:      r.FixingPR,
		BugKind:       r.BugKind,
		SeverityAtFix: r.SeverityAtFix,
		CreatedAt:     r.CreatedAt.Format(http.TimeFormat),
	}
}

// RiskAreasListForRepo handles GET /api/runs/{id}/risk-areas/repo
// Runner endpoint: job-token gated, owner+repo in query.
func (h *Handler) RiskAreasListForRepo(w http.ResponseWriter, r *http.Request) {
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
		h.logger.Warn("list risk areas for repo: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	owner := r.URL.Query().Get("owner")
	repo := r.URL.Query().Get("repo")
	if owner == "" || repo == "" {
		http.Error(w, "owner and repo required", http.StatusBadRequest)
		return
	}

	areas, err := h.store.ListRiskAreasForRepo(r.Context(), run.TenantID, owner, repo)
	if err != nil {
		h.logger.Warn("list risk areas for repo", "tenant", run.TenantID, "repo", owner+"/"+repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RiskAreasListForTenant handles GET /api/runs/{id}/risk-areas/tenant
// Runner endpoint: job-token gated, lists all for the run's tenant.
func (h *Handler) RiskAreasListForTenant(w http.ResponseWriter, r *http.Request) {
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
		h.logger.Warn("list risk areas for tenant: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	areas, err := h.store.ListRiskAreasForTenant(r.Context(), run.TenantID)
	if err != nil {
		h.logger.Warn("list risk areas for tenant", "tenant", run.TenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RiskAreasFindTouching handles GET /api/runs/{id}/risk-areas/find
// Runner endpoint: job-token gated, finds areas touching a path/line range.
func (h *Handler) RiskAreasFindTouching(w http.ResponseWriter, r *http.Request) {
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
		h.logger.Warn("find risk areas touching path: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	owner := r.URL.Query().Get("owner")
	repo := r.URL.Query().Get("repo")
	path := r.URL.Query().Get("path")
	lineStartStr := r.URL.Query().Get("line_start")
	lineEndStr := r.URL.Query().Get("line_end")

	if owner == "" || repo == "" || path == "" || lineStartStr == "" || lineEndStr == "" {
		http.Error(w, "owner, repo, path, line_start, line_end required", http.StatusBadRequest)
		return
	}

	lineStart, err := strconv.ParseInt(lineStartStr, 10, 64)
	if err != nil || lineStart <= 0 {
		http.Error(w, "invalid line_start", http.StatusBadRequest)
		return
	}
	lineEnd, err := strconv.ParseInt(lineEndStr, 10, 64)
	if err != nil || lineEnd < lineStart {
		http.Error(w, "invalid line_end", http.StatusBadRequest)
		return
	}

	areas, err := h.store.FindRiskAreasTouchingPath(r.Context(), run.TenantID, owner, repo, path, lineStart, lineEnd)
	if err != nil {
		h.logger.Warn("find risk areas touching path", "tenant", run.TenantID, "repo", owner+"/"+repo, "path", path, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RiskAreasCreate handles POST /api/runs/{id}/risk-areas
// Runner endpoint: job-token gated, creates a risk area.
func (h *Handler) RiskAreasCreate(w http.ResponseWriter, r *http.Request) {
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

	var body riskAreaRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, riskAreaMaxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	if body.Owner == "" || body.Repo == "" || body.Path == "" ||
		body.LineStart <= 0 || body.LineEnd < body.LineStart ||
		body.FixingPR == "" || body.BugKind == "" || body.SeverityAtFix == "" {
		http.Error(w, "all fields required", http.StatusBadRequest)
		return
	}
	validBugKinds := map[string]bool{
		"memory-safety": true, "concurrency": true, "linkage": true,
		"logic": true, "security": true, "performance": true, "other": true,
	}
	validSeverities := map[string]bool{
		"blocking": true, "follow-up": true, "optional": true, "info": true,
	}
	if !validBugKinds[body.BugKind] {
		http.Error(w, "invalid bug_kind", http.StatusBadRequest)
		return
	}
	if !validSeverities[body.SeverityAtFix] {
		http.Error(w, "invalid severity_at_fix", http.StatusBadRequest)
		return
	}

	run, err := h.store.GetRun(r.Context(), runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("risk areas create: get run", "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if run.TenantID == "" {
		http.Error(w, "run has no tenant scope", http.StatusBadRequest)
		return
	}

	saved, err := h.store.CreateRiskArea(r.Context(), store.RiskArea{
		TenantID:      run.TenantID,
		Owner:         body.Owner,
		Repo:          body.Repo,
		Path:          body.Path,
		LineStart:     body.LineStart,
		LineEnd:       body.LineEnd,
		FixingPR:      body.FixingPR,
		BugKind:       body.BugKind,
		SeverityAtFix: body.SeverityAtFix,
	})
	if err != nil {
		h.logger.Warn("create risk area", "tenant", run.TenantID, "repo", body.Owner+"/"+body.Repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("risk area created", "tenant", run.TenantID, "repo", body.Owner+"/"+body.Repo, "path", body.Path)
	writeJSON(w, http.StatusCreated, h.riskAreaToWire(saved))
}

// RiskAreasDashboardListForRepo handles GET /api/admin/tenants/{tenantId}/risk-areas/repo
// Dashboard admin endpoint: session + platform admin gated.
func (h *Handler) RiskAreasDashboardListForRepo(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	owner := r.URL.Query().Get("owner")
	repo := r.URL.Query().Get("repo")
	if tenantID == "" || owner == "" || repo == "" {
		http.Error(w, "tenant_id, owner, repo required", http.StatusBadRequest)
		return
	}

	areas, err := h.store.ListRiskAreasForRepo(r.Context(), tenantID, owner, repo)
	if err != nil {
		h.logger.Warn("list risk areas for repo (admin)", "tenant", tenantID, "repo", owner+"/"+repo, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RiskAreasDashboardListForTenant handles GET /api/admin/tenants/{tenantId}/risk-areas/tenant
// Dashboard admin endpoint: session + platform admin gated.
func (h *Handler) RiskAreasDashboardListForTenant(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}

	areas, err := h.store.ListRiskAreasForTenant(r.Context(), tenantID)
	if err != nil {
		h.logger.Warn("list risk areas for tenant (admin)", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}

// RiskAreasDashboardFindTouching handles GET /api/admin/tenants/{tenantId}/risk-areas/find
// Dashboard admin endpoint: session + platform admin gated.
func (h *Handler) RiskAreasDashboardFindTouching(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("tenantId")
	owner := r.URL.Query().Get("owner")
	repo := r.URL.Query().Get("repo")
	path := r.URL.Query().Get("path")
	lineStartStr := r.URL.Query().Get("line_start")
	lineEndStr := r.URL.Query().Get("line_end")

	if tenantID == "" || owner == "" || repo == "" || path == "" || lineStartStr == "" || lineEndStr == "" {
		http.Error(w, "tenant_id, owner, repo, path, line_start, line_end required", http.StatusBadRequest)
		return
	}

	lineStart, err := strconv.ParseInt(lineStartStr, 10, 64)
	if err != nil || lineStart <= 0 {
		http.Error(w, "invalid line_start", http.StatusBadRequest)
		return
	}
	lineEnd, err := strconv.ParseInt(lineEndStr, 10, 64)
	if err != nil || lineEnd < lineStart {
		http.Error(w, "invalid line_end", http.StatusBadRequest)
		return
	}

	areas, err := h.store.FindRiskAreasTouchingPath(r.Context(), tenantID, owner, repo, path, lineStart, lineEnd)
	if err != nil {
		h.logger.Warn("find risk areas touching path (admin)", "tenant", tenantID, "repo", owner+"/"+repo, "path", path, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	wire := make([]riskAreaWire, len(areas))
	for i, a := range areas {
		wire[i] = h.riskAreaToWire(a)
	}
	writeJSON(w, http.StatusOK, wire)
}