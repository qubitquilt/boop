package webhook

// BOOP-251: the tenant API surface the RBAC middleware
// gates. BOOP-251b's matrix names eleven /api/tenants/<id>/*
// endpoints; most carry payloads that belong to the UI-data
// wave (BOOP-273 tenant config, BOOP-274 feedback + PRs +
// reports). This file lands the three read endpoints the
// BOOP-251 exit criterion exercises end-to-end — tenant
// summary, tenant-scoped runs, platform metrics — with the
// exact shapes the later tickets extend. The RBAC gate is
// NOT applied here; main.go composes it:
//
//	auth.RequireSession(auth.RequireTenantRole(store.RoleMember, h.TenantSummary))
//
// so the middleware stays the single place that answers
// "may this caller act on this tenant?".

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// storeQueryTimeout bounds each tenant-API read. The other
// /api handlers inherit the request's server timeout; the
// tenant surface is browser-facing, so an explicit (tight)
// ceiling keeps a slow SQLite read from holding a dashboard
// fetch open.
const storeQueryTimeout = 5 * time.Second

// TenantSummaryResponse is the body of GET /api/tenants/{id}
// (BOOP-251b matrix row 1, member role). The shape is the
// read-side slice of the tenants row the settings pages
// (BOOP-283/284) will edit; fields the caller cannot act on
// at member level (encrypted blobs, budget) are
// deliberately absent. The BOOP-260c plan-limit block
// (priority class, quotas, caps) is what the billing page
// (/t/<slug>/billing, BOOP-285c) renders — no separate
// billing endpoint needed.
type TenantSummaryResponse struct {
	ID          string     `json:"id"`
	DisplayName string     `json:"display_name"`
	Plan        string     `json:"plan"`
	PlanLimits  PlanLimits `json:"plan_limits"`
	Paused      bool       `json:"paused"`
	RepoCount   int        `json:"repo_count"`
	CreatedAt   time.Time  `json:"created_at"`
}

// PlanLimits is the BOOP-260c slice of the tenant row: the
// per-plan limits the receiver enforces, verbatim from the
// columns the plan ladder stamped at onboarding / seed
// time. The billing page renders these against actual
// usage; the numbers themselves come from
// internal/store/pricing.go via the tenants row, so a plan
// change made by the operator flows through without an API
// change.
type PlanLimits struct {
	PriorityClass      string `json:"priority_class"`
	StorageQuotaGB     int    `json:"storage_quota_gb"`
	DailyReviewLimit   int    `json:"daily_review_limit"`
	MonthlyReviewLimit int    `json:"monthly_review_limit"`
}

// TenantSummary handles GET /api/tenants/{id}. The RBAC
// middleware has already verified the caller is at least a
// member of {id}; the handler reads the row and the repo
// count.
func (h *Handler) TenantSummary(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	t, err := h.store.GetTenant(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			// Unreachable through main.go's wiring (a
			// membership row implies a tenant row),
			// but the endpoint stays honest for
			// direct callers.
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant summary", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	repos, err := h.store.ListTenantRepos(ctx, id)
	if err != nil {
		h.logger.Warn("tenant summary repos", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, TenantSummaryResponse{
		ID:          t.ID,
		DisplayName: t.DisplayName,
		Plan:        string(t.Plan),
		PlanLimits: PlanLimits{
			PriorityClass:      t.PriorityClass,
			StorageQuotaGB:     t.StorageQuotaGB,
			DailyReviewLimit:   t.DailyReviewLimit,
			MonthlyReviewLimit: t.MonthlyReviewLimit,
		},
		Paused:    t.Paused,
		RepoCount: len(repos),
		CreatedAt: t.CreatedAt,
	})
}

// TenantRuns handles GET /api/tenants/{id}/runs (BOOP-251b
// matrix row 2, member role; BOOP-274a adds the from/to/
// mine/triggered_by filters). The tenant filter is not a
// query param the caller can influence — the {id} segment
// flows straight into ListRunsFilter.TenantID, so a member
// of tenant A cannot widen the page with ?tenant=b (and the
// RBAC middleware above this handler has already pinned the
// caller to {id} anyway). Filter keys match
// GET /api/runs; the response shape is the same
// ListRunsResponse so the tenant UI's runs table
// (BOOP-281) reuses the same rendering contract.
func (h *Handler) TenantRuns(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	q := r.URL.Query()
	f := store.ListRunsFilter{
		TenantID: id,
		Owner:    q.Get("owner"),
		Repo:     q.Get("repo"),
		Cursor:   q.Get("cursor"),
	}
	if s := q.Get("status"); s != "" {
		f.Status = store.RunStatus(s)
	}
	if s := q.Get("limit"); s != "" {
		if n, err := strconv.Atoi(s); err == nil {
			f.Limit = n
		}
	}
	if s := q.Get("from"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			http.Error(w, "from must be RFC3339", http.StatusBadRequest)
			return
		}
		f.From = t
	}
	if s := q.Get("to"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			http.Error(w, "to must be RFC3339", http.StatusBadRequest)
			return
		}
		f.To = t
	}
	if !f.To.IsZero() && !f.From.IsZero() && f.To.Before(f.From) {
		http.Error(w, "to < from", http.StatusBadRequest)
		return
	}
	if s := q.Get("mine"); s == "true" || s == "1" {
		claims, ok := auth.ClaimsFromContext(r.Context())
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		uid, err := strconv.ParseInt(claims.Subject, 10, 64)
		if err != nil || uid == 0 {
			http.Error(w, "invalid subject", http.StatusUnauthorized)
			return
		}
		f.AuthorUserID = uid
	}
	if s := q.Get("triggered_by"); s == "true" || s == "1" {
		claims, ok := auth.ClaimsFromContext(r.Context())
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		uid, err := strconv.ParseInt(claims.Subject, 10, 64)
		if err != nil || uid == 0 {
			http.Error(w, "invalid subject", http.StatusUnauthorized)
			return
		}
		f.TriggeredByUserID = uid
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	page, err := h.store.ListRunsWithTelemetry(ctx, f)
	if err != nil {
		h.logger.Warn("tenant runs", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]RunWithTelemetry, 0, len(page.Runs))
	for _, rt := range page.Runs {
		out = append(out, RunWithTelemetry{Run: rt.Run, Telemetry: rt.Telemetry})
	}
	writeJSON(w, http.StatusOK, ListRunsResponse{
		Runs:       out,
		NextCursor: page.NextCursor,
	})
}

// AdminMetricsResponse is the body of GET /api/admin/metrics
// (BOOP-251d's platform-admin surface). This is the
// minimal platform view — raw counts — that BOOP-275
// grows into the full metrics + audit + billing surface.
type AdminMetricsResponse struct {
	Tenants     int       `json:"tenants"`
	Runs        int64     `json:"runs"`
	Telemetry   int64     `json:"telemetry"`
	GeneratedAt time.Time `json:"generated_at"`
}

// AdminMetrics handles GET /api/admin/metrics. Every caller
// that reaches the handler carries a verified platform_admin
// claim (RequirePlatformAdmin in main.go's composition); the
// handler itself only reads counts.
func (h *Handler) AdminMetrics(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	stats, err := h.store.Stats(ctx)
	if err != nil {
		h.logger.Warn("admin metrics stats", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	tenants, err := h.store.ListTenants(ctx)
	if err != nil {
		h.logger.Warn("admin metrics tenants", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminMetricsResponse{
		Tenants:     len(tenants),
		Runs:        stats.Runs,
		Telemetry:   stats.Telemetry,
		GeneratedAt: time.Now().UTC(),
	})
}
