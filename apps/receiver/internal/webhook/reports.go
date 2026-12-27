package webhook

// BOOP-31: the tenant reports endpoints.
//
// One endpoint per dimension:
//
//   GET /api/tenants/<id>/reports/by-model
//   GET /api/tenants/<id>/reports/by-skill
//   GET /api/tenants/<id>/reports/by-user
//   GET /api/tenants/<id>/reports/by-repo
//
// Each returns a per-bucket time series the dashboard
// renders as a stacked-bar / table / line graph. The
// query parameters mirror /api/stats (from / to /
// bucket). Default window is the last 30 days, day
// bucketed.
//
// RBAC: tenant member. The dimension argument is in
// the path, not a query param — the URL shape is the
// stable contract the dashboard's <NavLink> targets
// consume.

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantReportsResponseByModel is the wire shape for
// /api/tenants/<id>/reports/by-model. The dashboard
// renders this as a stacked-bar chart keyed by model.
// BucketSize echoes the resolved granularity so the
// date-range picker can round-trip the request.
// Dimension is the OpenAPI discriminator for the
// reports oneOf (#1542): const per endpoint, echoing
// the path dimension so consumers can branch on the
// payload alone.
type TenantReportsResponseByModel struct {
	Dimension  string                      `json:"dimension"`
	BucketSize string                      `json:"bucket"`
	From       time.Time                   `json:"from"`
	To         time.Time                   `json:"to"`
	Buckets    []store.TenantReportByModel `json:"buckets"`
}

// TenantReportsResponseBySkill is the lens-side mirror.
type TenantReportsResponseBySkill struct {
	Dimension  string                      `json:"dimension"`
	BucketSize string                      `json:"bucket"`
	From       time.Time                   `json:"from"`
	To         time.Time                   `json:"to"`
	Buckets    []store.TenantReportBySkill `json:"buckets"`
}

// TenantReportsResponseByUser is the user-side mirror.
type TenantReportsResponseByUser struct {
	Dimension  string                     `json:"dimension"`
	BucketSize string                     `json:"bucket"`
	From       time.Time                  `json:"from"`
	To         time.Time                  `json:"to"`
	Buckets    []store.TenantReportByUser `json:"buckets"`
}

// TenantReportsResponseByRepo is the repo-side mirror.
type TenantReportsResponseByRepo struct {
	Dimension  string                     `json:"dimension"`
	BucketSize string                     `json:"bucket"`
	From       time.Time                  `json:"from"`
	To         time.Time                  `json:"to"`
	Buckets    []store.TenantReportByRepo `json:"buckets"`
}

// TenantReportsByModel serves GET
// /api/tenants/<id>/reports/by-model. Default window:
// last 30 days, day-bucketed.
func (h *Handler) TenantReportsByModel(w http.ResponseWriter, r *http.Request) {
	h.serveTenantReport(w, r,
		func(ctx context.Context, tenantID string, from, to time.Time, bucket store.ReportBucket) (any, error) {
			rows, err := h.store.TenantReportByModelSeries(ctx, tenantID, from, to, bucket)
			if err != nil {
				return nil, err
			}
			if rows == nil {
				rows = []store.TenantReportByModel{}
			}
			return TenantReportsResponseByModel{
				Dimension:  "by-model",
				BucketSize: string(bucket),
				From:       from,
				To:         to,
				Buckets:    rows,
			}, nil
		})
}

// TenantReportsBySkill serves GET
// /api/tenants/<id>/reports/by-skill.
func (h *Handler) TenantReportsBySkill(w http.ResponseWriter, r *http.Request) {
	h.serveTenantReport(w, r,
		func(ctx context.Context, tenantID string, from, to time.Time, bucket store.ReportBucket) (any, error) {
			rows, err := h.store.TenantReportBySkillSeries(ctx, tenantID, from, to, bucket)
			if err != nil {
				return nil, err
			}
			if rows == nil {
				rows = []store.TenantReportBySkill{}
			}
			return TenantReportsResponseBySkill{
				Dimension:  "by-skill",
				BucketSize: string(bucket),
				From:       from,
				To:         to,
				Buckets:    rows,
			}, nil
		})
}

// TenantReportsByUser serves GET
// /api/tenants/<id>/reports/by-user.
func (h *Handler) TenantReportsByUser(w http.ResponseWriter, r *http.Request) {
	h.serveTenantReport(w, r,
		func(ctx context.Context, tenantID string, from, to time.Time, bucket store.ReportBucket) (any, error) {
			rows, err := h.store.TenantReportByUserSeries(ctx, tenantID, from, to, bucket)
			if err != nil {
				return nil, err
			}
			if rows == nil {
				rows = []store.TenantReportByUser{}
			}
			return TenantReportsResponseByUser{
				Dimension:  "by-user",
				BucketSize: string(bucket),
				From:       from,
				To:         to,
				Buckets:    rows,
			}, nil
		})
}

// TenantReportsByRepo serves GET
// /api/tenants/<id>/reports/by-repo.
func (h *Handler) TenantReportsByRepo(w http.ResponseWriter, r *http.Request) {
	h.serveTenantReport(w, r,
		func(ctx context.Context, tenantID string, from, to time.Time, bucket store.ReportBucket) (any, error) {
			rows, err := h.store.TenantReportByRepoSeries(ctx, tenantID, from, to, bucket)
			if err != nil {
				return nil, err
			}
			if rows == nil {
				rows = []store.TenantReportByRepo{}
			}
			return TenantReportsResponseByRepo{
				Dimension:  "by-repo",
				BucketSize: string(bucket),
				From:       from,
				To:         to,
				Buckets:    rows,
			}, nil
		})
}

// serveTenantReport is the shared body of the four
// dimension endpoints. It parses the (from, to, bucket)
// query string, calls the dimension-specific store
// helper through the per-endpoint fetch closure, and
// writes the JSON response. A malformed bucket
// returns 400 so a typo in the URL surfaces cleanly
// instead of silently landing on the day default.
func (h *Handler) serveTenantReport(
	w http.ResponseWriter,
	r *http.Request,
	fetch func(ctx context.Context, tenantID string, from, to time.Time, bucket store.ReportBucket) (any, error),
) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			from = t
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			to = t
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
			http.Error(w, "invalid bucket", http.StatusBadRequest)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	resp, err := fetch(ctx, tenantID, from, to, bucket)
	if err != nil {
		h.logger.Warn("tenant report", "tenant", tenantID, "err", err)
		// The series helpers never return
		// ErrUnknownTenant today (they join runs /
		// telemetry / lens_telemetry on tenant_id and
		// return an empty series for a missing
		// tenant). A future per-action surface might,
		// so we keep the branch — it costs nothing
		// and a 404 is the right answer if the FK
		// ever fails.
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}
