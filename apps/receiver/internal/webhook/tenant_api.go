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
// GET /api/runs; the response is the member-facing
// TenantRunsResponse DTO — an explicit projection, NOT the
// store rows verbatim (2026-09-16 review, F2: reusing
// store.Run's json tags made every future column a silent
// API change on an RBAC-gated UI surface).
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
	// BOOP-326: query-param validation is uniform. Any
	// present-but-invalid ?from / ?to / ?status / ?limit is
	// a 400 that names the field — a typo'd limit must not
	// silently fall back to the store's 50-row default and
	// read as the caller's requested page size, and an
	// unknown status must not read as an empty result set.
	// Absent params keep the defaults (limit 0 → the
	// store's default; status "" → no status filter).
	if s := q.Get("status"); s != "" {
		switch store.RunStatus(s) {
		case store.StatusPending, store.StatusRunning, store.StatusSucceeded, store.StatusFailed:
			f.Status = store.RunStatus(s)
		default:
			http.Error(w, "invalid status", http.StatusBadRequest)
			return
		}
	}
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil {
			http.Error(w, "invalid limit", http.StatusBadRequest)
			return
		}
		if n <= 0 {
			http.Error(w, "limit must be > 0", http.StatusBadRequest)
			return
		}
		f.Limit = n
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
	out := make([]TenantRunResponse, 0, len(page.Runs))
	for _, rt := range page.Runs {
		out = append(out, newTenantRunResponse(rt))
	}
	writeJSON(w, http.StatusOK, TenantRunsResponse{
		Runs:       out,
		NextCursor: page.NextCursor,
	})
}

// TenantRunsResponse is the body of GET /api/tenants/{id}/runs.
type TenantRunsResponse struct {
	Runs       []TenantRunResponse `json:"runs"`
	NextCursor string              `json:"next_cursor,omitempty"`
}

// TenantRunResponse is the member-facing projection of one
// run + its telemetry. Every field is one the tenant member
// acts on or pays for: identity, outcome, timing, and the
// headline cost/token numbers the runs table renders.
// Deliberately omitted (server-side concerns): installation_id,
// last_heartbeat_at, parent_run_id / superseded_by_id (lineage
// is an operator concern), the cost prompt/completion/upstream
// split, BYOK flag, provider routing, request ids, and the raw
// error body/status-code detail. Adding a column to store.Run
// or store.Telemetry now requires a deliberate extension here —
// the API shape has an owner (2026-09-16 review, F2).
type TenantRunResponse struct {
	ID           string          `json:"id"`
	Owner        string          `json:"owner"`
	Repo         string          `json:"repo"`
	PRNumber     int             `json:"pr_number"`
	CommitSHA    string          `json:"commit_sha"`
	ReviewNumber int             `json:"review_number"`
	Reason       string          `json:"reason,omitempty"`
	Status       store.RunStatus `json:"status"`
	StartedAt    time.Time       `json:"started_at"`
	EndedAt      *time.Time      `json:"ended_at,omitempty"`
	DurationMS   *int64          `json:"duration_ms,omitempty"`
	Error        string          `json:"error,omitempty"`
	TenantID     string          `json:"tenant_id,omitempty"`
	// Telemetry slice — the member-facing spend/usage numbers.
	Model       string  `json:"model"`
	InputTokens int64   `json:"input_tokens"`
	OutputTokens int64  `json:"output_tokens"`
	TotalTokens int64   `json:"total_tokens"`
	CostUSD     float64 `json:"cost_usd"`
	StepCount   int     `json:"step_count"`
}

// newTenantRunResponse projects one joined row onto the
// member-facing DTO. The telemetry fields zero when the run
// has no telemetry row yet (a queued/running review).
func newTenantRunResponse(rt store.RunWithTelemetry) TenantRunResponse {
	return TenantRunResponse{
		ID:           rt.Run.ID,
		Owner:        rt.Run.Owner,
		Repo:         rt.Run.Repo,
		PRNumber:     rt.Run.PRNumber,
		CommitSHA:    rt.Run.CommitSHA,
		ReviewNumber: rt.Run.ReviewNumber,
		Reason:       rt.Run.Reason,
		Status:       rt.Run.Status,
		StartedAt:    rt.Run.StartedAt,
		EndedAt:      rt.Run.EndedAt,
		DurationMS:   rt.Run.DurationMS,
		Error:        rt.Run.Error,
		TenantID:     rt.Run.TenantID,
		Model:        rt.Telemetry.Model,
		InputTokens:  rt.Telemetry.InputTokens,
		OutputTokens: rt.Telemetry.OutputTokens,
		TotalTokens:  rt.Telemetry.TotalTokens,
		CostUSD:      rt.Telemetry.CostUSD,
		StepCount:    rt.Telemetry.StepCount,
	}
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
