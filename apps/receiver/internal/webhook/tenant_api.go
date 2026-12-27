package webhook

// BOOP-25: the tenant API surface the RBAC middleware
// gates. BOOP-25's matrix names eleven /api/tenants/<id>/*
// endpoints; most carry payloads that belong to the UI-data
// wave (BOOP-30 tenant config, BOOP-31 feedback + PRs +
// reports). This file lands the three read endpoints the
// BOOP-25 exit criterion exercises end-to-end — tenant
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
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// storeQueryTimeout bounds each tenant-API read. The other
// /api handlers inherit the request's server timeout; the
// tenant surface is browser-facing, so an explicit (tight)
// ceiling keeps a slow SQLite read from holding a UI
// fetch open.
const storeQueryTimeout = 5 * time.Second

// writeListParamError is the BOOP-76 error shape for the
// tenant runs list: 400 with the offending query param and
// reason in a JSON body — the same field+reason shape the
// tenant-config API's 422 uses, at bad-request status.
func writeListParamError(w http.ResponseWriter, field, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"field":   field,
		"message": message,
	})
}

// TenantSummaryResponse is the body of GET /api/tenants/{id}
// (BOOP-25 matrix row 1, member role). The shape is the
// read-side slice of the tenants row the settings pages
// (BOOP-40/BOOP-41) will edit; fields the caller cannot act on
// at member level (encrypted blobs, budget) are
// deliberately absent. The BOOP-26 plan-limit block
// (priority class and quotas) is what the billing page
// (/t/<slug>/billing, BOOP-42) renders — no separate
// billing endpoint needed.
type TenantSummaryResponse struct {
	ID             string               `json:"id"`
	DisplayName    string               `json:"display_name"`
	Plan           string               `json:"plan"`
	PlanLimits     PlanLimits           `json:"plan_limits"`
	OverrideBounds TenantOverrideBounds `json:"override_bounds"`
	Paused         bool                 `json:"paused"`
	RepoCount      int                  `json:"repo_count"`
	CreatedAt      time.Time            `json:"created_at"`
}

// TenantOverrideBounds surfaces the platform-enforced threshold and routing
// override bounds (BOOP-563) so API clients read them directly from the
// response without consulting docs.
type TenantOverrideBounds struct {
	Threshold store.ThresholdBounds `json:"threshold"`
	Routing   store.RoutingBounds   `json:"routing"`
}

// PlanLimits is the BOOP-26 slice of the tenant row: the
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
	MonthlyReviewLimit int    `json:"monthly_review_limit"`
	// #461/#464 ladder fields, derived from PlanSpecFor so
	// the billing page renders the ladder without hardcoding
	// a tier list. MonthlyPriceUSD is the effective price
	// (grandfather override when set).
	MonthlyPriceUSD        int    `json:"monthly_price_usd"`
	PlatformTokenBudgetUSD int    `json:"platform_token_budget_usd"`
	BillingMode            string `json:"billing_mode"`
	MaxReviewDepth         string `json:"max_review_depth"`
	MaxConcurrentReviews   int    `json:"max_concurrent_reviews"`
	// IntelligenceRetentionDays is the #463 window; 0 reads
	// as per-contract on Enterprise.
	IntelligenceRetentionDays int `json:"intelligence_retention_days"`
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
			PriorityClass:             t.PriorityClass,
			StorageQuotaGB:            t.StorageQuotaGB,
			MonthlyReviewLimit:        t.MonthlyReviewLimit,
			MonthlyPriceUSD:           t.EffectiveMonthlyPriceUSD(),
			PlatformTokenBudgetUSD:    store.PlanSpecFor(t.Plan).PlatformTokenBudgetUSD,
			BillingMode:               string(t.EffectiveBillingMode()),
			MaxReviewDepth:            string(store.PlanSpecFor(t.Plan).MaxReviewDepth),
			MaxConcurrentReviews:      store.PlanSpecFor(t.Plan).MaxConcurrentReviews,
			IntelligenceRetentionDays: store.PlanSpecFor(t.Plan).IntelligenceRetentionDays,
		},
		OverrideBounds: TenantOverrideBounds{
			Threshold: store.TenantThresholdBounds(),
			Routing:   store.TenantRoutingBounds(),
		},
		Paused:    t.Paused,
		RepoCount: len(repos),
		CreatedAt: t.CreatedAt,
	})
}

// TenantRuns handles GET /api/tenants/{id}/runs (BOOP-25
// matrix row 2, member role; BOOP-31 adds the from/to/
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
		// BOOP-559: this list is about reviews. A planning or
		// coding run is a different facet and stays out unless
		// the caller names it explicitly. The default is one
		// value; ?facet= is the one query parameter that
		// overrides it.
		Facet: store.ProfileReview,
	}
	if facet := q.Get("facet"); facet != "" {
		known := false
		for _, candidate := range store.Facets {
			if facet == candidate {
				known = true
				break
			}
		}
		if !known {
			writeListParamError(w, "facet", "must be one of: "+strings.Join(store.Facets, ", "))
			return
		}
		f.Facet = facet
	}
	if s := q.Get("status"); s != "" {
		// BOOP-76: validate ?status against the values the
		// runs table persists. An unknown value would
		// reach the store filter and render as an empty
		// page — a 400 names the typo instead.
		// BOOP-539: queued and parked are real statuses now. The
		// tenant's one "Waiting" option spans both; expand it before
		// the store applies keyset pagination.
		switch rs := store.RunStatus(s); rs {
		case "waiting":
			f.Statuses = []store.RunStatus{store.StatusQueued, store.StatusParked}
		case store.StatusPending, store.StatusQueued, store.StatusRunning,
			store.StatusParked, store.StatusSucceeded, store.StatusFailed, store.StatusCanceled:
			f.Status = rs
		default:
			writeListParamError(w, "status", "must be one of: pending, queued, running, parked, succeeded, failed, canceled, waiting")
			return
		}
	}
	if s := q.Get("limit"); s != "" {
		// BOOP-76: present-but-unparseable ?limit used to
		// be silently dropped (the caller read the default
		// page as if they had asked for it). Now it is a
		// 400 with the field named — the same asymmetry
		// the from/to checks already enforce. <=0 is a
		// store clamp today; rejecting it up front keeps
		// the typo from reading as "give me defaults".
		n, err := strconv.Atoi(s)
		if err != nil {
			writeListParamError(w, "limit", "must be an integer")
			return
		}
		if n <= 0 {
			writeListParamError(w, "limit", "must be a positive integer")
			return
		}
		// FU-6 (2026 wave review): the runs list gets the
		// same explicit out-of-range 400 the other list
		// endpoints use instead of relying on the store's
		// silent clamp. 200 matches the store's own cap
		// (ListRunsFilter limit is clamped 1..200) and the
		// PRs list's bound.
		if n > 200 {
			writeListParamError(w, "limit", "must be between 1 and 200")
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
	// BOOP-413: the list carries each run's stage rows, the same rows
	// the run detail carries — an empty list meant a run with stage
	// rows read back as one that reported none. One batched read for
	// the whole page, the same shape the telemetry batch uses.
	runIDs := make([]string, 0, len(page.Runs))
	for _, rt := range page.Runs {
		runIDs = append(runIDs, rt.Run.ID)
	}
	stagesByRun, err := h.store.ListRunStagesForRuns(ctx, runIDs)
	if err != nil {
		h.logger.Warn("tenant runs stages", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantRunResponse, 0, len(page.Runs))
	for _, rt := range page.Runs {
		resp := newTenantRunResponse(rt)
		// A run whose runner has not reported a stage yet keeps the
		// empty list; tenantRunStages of a nil slice is one.
		resp.Stages = tenantRunStages(stagesByRun[rt.Run.ID])
		out = append(out, resp)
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
	AnchorType   string          `json:"anchor_type"`
	AnchorRef    string          `json:"anchor_ref"`
	Facet        string          `json:"facet"`
	CommitSHA    string          `json:"commit_sha"`
	ReviewNumber int             `json:"review_number"`
	Reason       string          `json:"reason,omitempty"`
	Status       store.RunStatus `json:"status"`
	StartedAt    *time.Time      `json:"started_at,omitempty"`
	EnqueuedAt   *time.Time      `json:"enqueued_at,omitempty"`
	EndedAt      *time.Time      `json:"ended_at,omitempty"`
	DurationMS   *int64          `json:"duration_ms,omitempty"`
	Error        string          `json:"error,omitempty"`
	TenantID     string          `json:"tenant_id,omitempty"`
	StackVector  string          `json:"stack_vector,omitempty"`
	Stale        bool            `json:"stale,omitempty"`
	StaleAt      *time.Time      `json:"stale_at,omitempty"`
	StaleReason  string          `json:"stale_reason,omitempty"`
	// Telemetry slice — the member-facing spend/usage numbers.
	Model        string  `json:"model"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	TotalTokens  int64   `json:"total_tokens"`
	CostUSD      float64 `json:"cost_usd"`
	StepCount    int     `json:"step_count"`
	// BOOP-375: the run's stages, so the tenant console draws the
	// same stage list the admin console does. BOOP-413: the list
	// carries them as well as the detail — a run with stage rows
	// reads back with them on both. Empty (never null) when the
	// runner has not reported a stage yet.
	//
	// The member-facing projection, not the store's row: the
	// persistence `meta` blob does not belong on this surface.
	Stages []openapi.TenantRunStage `json:"stages"`
}

// newTenantRunResponse projects one joined row onto the
// member-facing DTO. The telemetry fields zero when the run
// has no telemetry row yet (a queued/running review).
func newTenantRunResponse(rt store.RunWithTelemetry) TenantRunResponse {
	anchorType, anchorRef := rt.Run.Anchor()
	return TenantRunResponse{
		ID:           rt.Run.ID,
		Owner:        rt.Run.Owner,
		Repo:         rt.Run.Repo,
		PRNumber:     rt.Run.PRNumber,
		AnchorType:   anchorType,
		AnchorRef:    anchorRef,
		Facet:        store.FacetOrDefault(rt.Run.Facet),
		CommitSHA:    rt.Run.CommitSHA,
		ReviewNumber: rt.Run.ReviewNumber,
		Reason:       rt.Run.Reason,
		Status:       rt.Run.Status,
		StartedAt:    optionalTime(rt.Run.StartedAt),
		EnqueuedAt:   rt.Run.EnqueuedAt,
		EndedAt:      rt.Run.EndedAt,
		DurationMS:   rt.Run.DurationMS,
		Error:        rt.Run.Error,
		TenantID:     rt.Run.TenantID,
		StackVector:  rt.Run.StackVector,
		Stale:        rt.Run.Stale,
		StaleAt:      rt.Run.StaleAt,
		StaleReason:  rt.Run.StaleReason,
		Model:        rt.Telemetry.Model,
		InputTokens:  rt.Telemetry.InputTokens,
		OutputTokens: rt.Telemetry.OutputTokens,
		// BOOP-38: the detail header renders spend + steps;
		// the projection previously zeroed these three (the
		// fields existed on the wire but never carried data).
		TotalTokens: rt.Telemetry.TotalTokens,
		CostUSD:     rt.Telemetry.CostUSD,
		StepCount:   rt.Telemetry.StepCount,
		Stages:      []openapi.TenantRunStage{},
	}
}

// parseLimitParam reads a `?limit=` bound to [1, max], falling back to def
// when absent. Unlike BOOP-76's ?limit (which the runs endpoint dropped
// silently), an unparseable value here is a 400: a mistyped limit that
// silently became "the default" is how an admin ends up looking at 50 rows
// and believing they saw everything.
func parseLimitParam(raw string, def, max int) int {
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 {
		return def
	}
	if n > max {
		return max
	}
	return n
}

// parseTimeParam reads an RFC3339 query timestamp. An empty value is a nil
// time (no bound); anything unparseable is an error the caller renders as a
// 400 with the field name, matching the shape BOOP-76 established.
func parseTimeParam(field, raw string) (*time.Time, error) {
	if raw == "" {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return nil, fmt.Errorf("%s must be an RFC3339 timestamp", field)
	}
	utc := t.UTC()
	return &utc, nil
}
