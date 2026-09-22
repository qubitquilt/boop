package webhook

// BOOP-275: the admin API surface the platform-admin UI
// (BOOP-287) calls. Read-only aggregations + a bulk audit
// read + the admin-side tenant config override. Every
// handler composes behind
// RequireSession(RequirePlatformAdmin(...)) in main.go —
// one gate for the whole /api/admin/* prefix (BOOP-325) —
// so these files carry no per-handler auth checks.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/tenantconfig"
)

// AdminMetrics serves GET /api/admin/metrics (BOOP-275a).
// Returns the platform KPI block:
// {active_tenants, runs_today, success_rate, cost_today,
// mrr, error_budget_pct}.
func (h *Handler) AdminMetricsKpi(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	kpis, err := h.store.PlatformKPIs(ctx)
	if err != nil {
		h.logger.Warn("admin metrics kpis", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, kpis)
}

// AdminMetricsSeriesResponse is the body of
// GET /api/admin/metrics/series (BOOP-275b).
type AdminMetricsSeriesResponse struct {
	BucketSize string                      `json:"bucket"`
	From       time.Time                   `json:"from"`
	To         time.Time                   `json:"to"`
	Points     []store.PlatformSeriesPoint `json:"points"`
}

// AdminMetricsSeries serves GET /api/admin/metrics/series
// (BOOP-275b). Filters: from, to (RFC3339), bucket
// (hour|day|week; default day). A malformed bucket or
// unparseable bound is a 400 — same field+reason shape the
// tenant API's 400s use.
func (h *Handler) AdminMetricsSeries(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			from = t
		} else {
			writeListParamError(w, "from", "must be RFC3339")
			return
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			to = t
		} else {
			writeListParamError(w, "to", "must be RFC3339")
			return
		}
	}
	if to.Before(from) {
		http.Error(w, "to < from", http.StatusBadRequest)
		return
	}
	bucket := store.BucketDay
	if s := q.Get("bucket"); s != "" {
		bucket = store.StatsBucket(s)
		switch bucket {
		case store.BucketHour, store.BucketDay, store.BucketWeek:
		default:
			writeListParamError(w, "bucket", "must be one of: hour, day, week")
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	points, err := h.store.PlatformSeries(ctx, from, to, bucket)
	if err != nil {
		h.logger.Warn("admin metrics series", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if points == nil {
		points = []store.PlatformSeriesPoint{}
	}
	writeJSON(w, http.StatusOK, AdminMetricsSeriesResponse{
		BucketSize: string(bucket),
		From:       from,
		To:         to,
		Points:     points,
	})
}

// AdminByTenantSort is the ?sort= vocabulary on the
// by-tenant leaderboard.
type AdminByTenantSort string

// AdminMetricsByTenantResponse is the body of
// GET /api/admin/metrics/by-tenant (BOOP-275c).
type AdminMetricsByTenantResponse struct {
	Window struct {
		From time.Time `json:"from"`
		To   time.Time `json:"to"`
	} `json:"window"`
	Tenants []store.PlatformTenantRollup `json:"tenants"`
}

// AdminMetricsByTenant serves GET /api/admin/metrics/
// by-tenant (BOOP-275c). Filters: from, to (RFC3339),
// sort (runs|cost|errors; default runs).
func (h *Handler) AdminMetricsByTenant(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			from = t
		} else {
			writeListParamError(w, "from", "must be RFC3339")
			return
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			to = t
		} else {
			writeListParamError(w, "to", "must be RFC3339")
			return
		}
	}
	if to.Before(from) {
		http.Error(w, "to < from", http.StatusBadRequest)
		return
	}
	sortKey := store.ByTenantSortRuns
	if s := q.Get("sort"); s != "" {
		switch store.PlatformByTenantSort(s) {
		case store.ByTenantSortRuns, store.ByTenantSortCost, store.ByTenantSortErrors:
			sortKey = store.PlatformByTenantSort(s)
		default:
			writeListParamError(w, "sort", "must be one of: runs, cost, errors")
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.PlatformByTenant(ctx, from, to, sortKey)
	if err != nil {
		h.logger.Warn("admin metrics by-tenant", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	resp := AdminMetricsByTenantResponse{
		Tenants: rows,
	}
	resp.Window.From = from
	resp.Window.To = to
	writeJSON(w, http.StatusOK, resp)
}

// AdminGetTenantConfig serves GET /api/admin/tenants/<id>/config
// (BOOP-275f). Same shape as BOOP-273's tenant-side
// endpoint — the admin UI's config tab renders the same
// settings JSON the tenant sees.
func (h *Handler) AdminGetTenantConfig(w http.ResponseWriter, r *http.Request) {
	h.GetTenantConfig(w, r)
}

// AdminPatchTenantConfigField serves
// PATCH /api/admin/tenants/<id>/config/<field>
// (BOOP-275f). Bodies and validation are the tenant-side
// PATCH's (BOOP-273); the audit row carries the
// `admin.config.<field>.override` action instead of
// `config.<field>.update`, plus the required
// `override_reason`. The reason is read from the JSON
// body's "override_reason" key so the caller uses one
// POST shape for document + why.
func (h *Handler) AdminPatchTenantConfigField(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	fieldName := r.PathValue("field")
	if fieldName == "" {
		http.Error(w, "missing field", http.StatusBadRequest)
		return
	}
	// Same body cap the tenant-side PATCH uses (the
	// persona + agents.yaml documents are the biggest).
	body, err := readAllBounded(r.Body, tenantConfigBodyMax)
	if err != nil {
		http.Error(w, fmt.Sprintf("read body: %s", err.Error()), http.StatusBadRequest)
		return
	}
	if len(body) == 0 {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "empty document")
		return
	}
	if !json.Valid(body) {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "body is not valid JSON")
		return
	}

	// Extract the required override_reason from the body's
	// sibling field. The envelope is {doc, override_reason}
	// where doc is the raw field document — the same doc
	// shape the tenant PATCH accepts, carried under one key
	// so the reason does not leak into the merge.
	var envelope struct {
		Doc            json.RawMessage `json:"doc"`
		OverrideReason string          `json:"override_reason"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "body must be {doc, override_reason}")
		return
	}
	if len(envelope.Doc) == 0 {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "doc missing from body")
		return
	}
	if envelope.OverrideReason == "" {
		writeValidationError(w, tenantconfig.FieldName(fieldName), "override_reason is required on the admin override path")
		return
	}

	if err := tenantconfig.ValidateField(tenantconfig.FieldName(fieldName), envelope.Doc); err != nil {
		if ve, ok := tenantconfig.IsValidationError(err); ok {
			writeValidationError(w, ve.Field, ve.Message)
			h.logger.Info("admin config override validation",
				"tenant", tenantID, "field", fieldName, "reason", ve.Message)
			return
		}
		h.logger.Warn("admin config override unknown validation error",
			"tenant", tenantID, "field", fieldName, "err", err)
		http.Error(w, "validation error", http.StatusUnprocessableEntity)
		return
	}

	actor := sessionActor(r)
	ip := clientIP(r)
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	var cfg store.TenantConfig
	if store.TenantConfigField(fieldName) == store.FieldPersona {
		// BOOP-291: the persona override targets the new
		// columns via PatchTenantPersona (the audit action
		// below stays the admin one), not the legacy blob.
		var pick struct {
			PersonaID       string          `json:"persona_id"`
			PersonaAddendum json.RawMessage `json:"persona_addendum"`
		}
		if err := json.Unmarshal(envelope.Doc, &pick); err != nil {
			writeValidationError(w, tenantconfig.FieldName(fieldName), "persona doc must be {persona_id, persona_addendum}")
			return
		}
		cfg, err = h.store.PatchTenantPersonaWithAction(ctx, tenantID, pick.PersonaID, pick.PersonaAddendum, actor, ip, "admin.config.persona.override", map[string]any{"override_reason": envelope.OverrideReason})
	} else {
		cfg, err = h.store.PatchTenantConfigFieldOverride(ctx, tenantID, store.TenantConfigField(fieldName), envelope.Doc, actor, ip, envelope.OverrideReason)
	}
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantConfig) {
			http.Error(w, "tenant config not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin config override patch", "tenant", tenantID, "field", fieldName, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	h.logger.Info("admin config override applied",
		"tenant", tenantID, "field", fieldName, "actor", actor, "ip", ip)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(cfg)
}
