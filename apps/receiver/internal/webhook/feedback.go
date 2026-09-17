// BOOP-274: the receiver-side API surface the tenant UI
// calls. The handlers are grouped by feature (feedback,
// PRs, reports, audit, KPIs) so each ticket's wiring is
// contained in one file rather than scattered across the
// 2000-line handler.go.
//
// The Handler struct fields the BOOP-274 ticket lands
// (feedback / on-demand review rate limiters) live in
// handler.go. Each handler file builds on top of them
// through the same `*Handler` receiver the rest of the
// package uses.

package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"

	"golang.org/x/time/rate"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// feedbackRateLimit is the BOOP-274b per-user cap:
// 50 feedback events per hour. Sized for an active
// dashboard session (~ 2 events / minute at peak);
// anything above that is the same user hammering the
// submit button, which the dashboard's debounce should
// already handle. The burst of 10 lets a power user
// POST a batch of feedback on the same run page
// without 429ing on the first click.
const (
	feedbackRateLimit = rate.Limit(50.0 / 3600.0) // tokens per second
	feedbackRateBurst = 10
	// onDemandRateLimit is the BOOP-274c per-tenant
	// cap: 10 on-demand reviews per hour. Sized to
	// prevent abuse (a misbehaving script firing
	// jobs at the runner); a human clicking "Review
	// now" lands at most a handful per day.
	onDemandRateLimit = rate.Limit(10.0 / 3600.0)
	onDemandRateBurst = 2
)

// allowFeedback looks up (or lazily creates) the
// per-user feedback rate limiter and asks for a token.
// Returns true when the event can proceed; false when
// the user has hit the cap. A transient map miss /
// insert race is benign (rate.Limiter.Allow is itself
// thread-safe) so we use sync.Mutex around the map
// rather than sync.Map (the loader hot path is a
// single map lookup per request, and the lock cost
// is dwarfed by the SQLite reads that follow).
//
// The map is lazy-allocated under the mutex if it is
// nil so a Handler that was constructed without the
// production wiring's `make(map...)` calls still
// serves traffic — the previous shape panicked with
// "assignment to entry in nil map" on the first POST.
// NewHandler initialises the maps at boot as the
// primary path; this lazy alloc is the defence-in-depth
// fallback for Handler struct literals constructed by
// unit tests or one-off dev wiring.
func (h *Handler) allowFeedback(userID int64) bool {
	h.feedbackLimitersMu.Lock()
	if h.feedbackLimiters == nil {
		h.feedbackLimiters = make(map[int64]*rate.Limiter)
	}
	limiter, ok := h.feedbackLimiters[userID]
	if !ok {
		limiter = rate.NewLimiter(feedbackRateLimit, feedbackRateBurst)
		h.feedbackLimiters[userID] = limiter
	}
	h.feedbackLimitersMu.Unlock()
	return limiter.Allow()
}

// allowOnDemandReview is the BOOP-274c per-tenant
// variant of allowFeedback. The cap is 10/hour so a
// misbehaving dashboard cannot pin a tenant at its
// daily review limit by spamming "Review now".
//
// The nil-map lazy-init fallback mirrors allowFeedback:
// NewHandler initialises both maps at boot; this is the
// last-line defence against a Handler that lost its
// production wiring.
func (h *Handler) allowOnDemandReview(tenantID string) bool {
	h.onDemandReviewMu.Lock()
	if h.onDemandReviewLimiters == nil {
		h.onDemandReviewLimiters = make(map[string]*rate.Limiter)
	}
	limiter, ok := h.onDemandReviewLimiters[tenantID]
	if !ok {
		limiter = rate.NewLimiter(onDemandRateLimit, onDemandRateBurst)
		h.onDemandReviewLimiters[tenantID] = limiter
	}
	h.onDemandReviewMu.Unlock()
	return limiter.Allow()
}

// feedbackRequest is the POST body the run detail page's
// feedback form submits. The shape is fixed; finding_pks
// is the by-index FK the store validates against
// findings.pk (the BOOP-271 validateFindingPKsExist
// helper). An empty finding_pks is allowed — a "this
// whole review was wrong" rating with no specific
// finding targets.
type feedbackRequest struct {
	Rating     int     `json:"rating"`
	Category   string  `json:"category"`
	Comment    string  `json:"comment"`
	FindingPKs []int64 `json:"finding_pks"`
}

// TenantFeedback serves POST
// /api/tenants/<id>/runs/<runID>/feedback (BOOP-274b).
// RBAC: tenant member (BOOP-251b matrix row 9).
//
// The handler validates the body shape, asserts the
// run row belongs to the tenant (cross-tenant
// feedback is rejected with 404 — never 201), then
// delegates to store.RecordFeedback for the
// schema-level checks (rating 1..5, closed category
// set, finding_pks scoped to this run). A feedback
// event that lands is paired with a feedback.create
// audit row.
//
// Rate limit: 50 events / hour / user. The dashboard
// debounce is the first line of defence; the limit
// caps a runaway tab. The token is consumed only on
// the validated request — an invalid body does not
// burn a token, so a user whose first submission has
// a typo is not locked out.
//
// A failed rate-limit check returns 429 with
// Retry-After. The dead ErrUnknownRun branch that
// the prior implementation carried has been
// removed: the handler-side assertRunInTenant
// catches a missing run row (returns 404), and the
// store's RecordFeedback cannot reach the missing-
// run branch on the feedback path (the FK on
// run_id surfaces as 500 if it ever does).
func (h *Handler) TenantFeedback(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing tenant id or run id", http.StatusBadRequest)
		return
	}
	claims, ok := auth.ClaimsFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	userID, err := strconv.ParseInt(claims.Subject, 10, 64)
	if err != nil || userID == 0 {
		http.Error(w, "invalid subject", http.StatusUnauthorized)
		return
	}

	// Bind run↔tenant first: a cross-tenant feedback
	// attempt is a 404. Without this guard the
	// FKs would accept the row and findings from
	// tenant-A would silently leak into tenant-B's
	// lens rollup. (Recorded in the BOOP-274 review.)
	if err := h.assertRunInTenant(r.Context(), runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found in tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("feedback run check", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, feedbackBodyMax))
	if err != nil {
		http.Error(w, fmt.Sprintf("read body: %s", err.Error()), http.StatusBadRequest)
		return
	}
	if len(body) == 0 {
		http.Error(w, "empty body", http.StatusBadRequest)
		return
	}
	var req feedbackRequest
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, fmt.Sprintf("decode: %s", err.Error()), http.StatusBadRequest)
		return
	}
	if req.Rating < 1 || req.Rating > 5 {
		http.Error(w, "rating must be 1..5", http.StatusUnprocessableEntity)
		return
	}
	category := store.FeedbackCategory(req.Category)
	if !validFeedbackCategoryPublic(category) {
		http.Error(w, "category must be one of wrong|noisy|missed|outdated|other", http.StatusUnprocessableEntity)
		return
	}

	// Consume a rate-limit token AFTER the body
	// validation so a user with a typo on submission
	// is not locked out for an hour. The token
	// consumed by RecordFeedback's transactional
	// path covers a real write.
	if !h.allowFeedback(userID) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "feedback rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	// RecordFeedback validates finding_pks against
	// this run (run-scoped — a tenant-A member cannot
	// cite a finding_pks from tenant-B's run even
	// though the findings table is global). The
	// handler's earlier assertRunInTenant has already
	// confirmed the run belongs to the tenant, so the
	// store-side check is purely about whether each
	// cited pk is a real finding on this run.
	row, err := h.store.RecordFeedback(ctx, store.ReviewFeedback{
		RunID:             runID,
		TenantID:          tenantID,
		SubmittedByUserID: userID,
		Rating:            req.Rating,
		Category:          category,
		Comment:           req.Comment,
		FindingPKs:        req.FindingPKs,
	})
	if err != nil {
		h.logger.Warn("record feedback", "tenant", tenantID, "run", runID, "err", err)
		if errors.Is(err, store.ErrFeedbackInvalidInput) {
			http.Error(w, fmt.Sprintf("record feedback: %s", err.Error()), http.StatusUnprocessableEntity)
			return
		}
		http.Error(w, fmt.Sprintf("record feedback: %s", err.Error()), http.StatusInternalServerError)
		return
	}
	// Audit row. Same shape as BOOP-273: actor + ip +
	// the patch payload (the feedback body minus
	// finding_pks, which are already in the row's
	// id column).
	if h.store != nil {
		if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
			Action:     "feedback.create",
			Actor:      "github:" + claims.Subject,
			TargetID:   runID,
			OccurredAt: row.CreatedAt,
			Details: store.MarshalDetails(map[string]any{
				"rating":      req.Rating,
				"category":    req.Category,
				"comment_len": len(req.Comment),
				"finding_pks": req.FindingPKs,
			}),
		}); err != nil {
			// 2026-09-17 review: an audit gap must be visible.
			// Silent swallow left an undetectable hole in the
			// trail for an authenticated tenant action.
			h.logger.Warn("feedback audit", "tenant", tenantID, "run", runID, "err", err)
		}
	}
	writeJSON(w, http.StatusCreated, row)
}

// feedbackBodyMax bounds the POST body. A rating +
// comment + a handful of finding pks fits in 8 KB; the
// cap is generous to leave room for verbose feedback
// comments without admitting a runaway client.
const feedbackBodyMax = 1 << 13 // 8 KB

// validFeedbackCategoryPublic mirrors
// store.validFeedbackCategory. The handler duplicates
// the check so a bad category returns 422 before the
// store round-trip; the store's check is the
// authoritative one and rejects unknown categories
// there too.
func validFeedbackCategoryPublic(c store.FeedbackCategory) bool {
	switch c {
	case store.FeedbackWrong, store.FeedbackNoisy, store.FeedbackMissed, store.FeedbackOutdated, store.FeedbackOther:
		return true
	}
	return false
}

// TenantFeedbackListResponse is the body of GET
// /api/tenants/<id>/runs/<runID>/feedback. The shape
// is the same store.ReviewFeedback row the POST
// returns; the dashboard's run-detail page renders
// the array under the "Feedback" tab so the tenant
// admin can see what members submitted. This is the
// load-bearing surface for the exit criterion's
// "tenant admin sees it in the run detail" line
// — BOOP-281 (the platform /api/runs/{id} surface)
// has not landed; this endpoint is the in-tenant
// equivalent that does.
type TenantFeedbackListResponse struct {
	RunID    string                 `json:"run_id"`
	Feedback []store.ReviewFeedback `json:"feedback"`
}

// TenantFeedbackList serves GET
// /api/tenants/<id>/runs/<runID>/feedback (BOOP-274b
// list half). RBAC: tenant member. The handler
// asserts run↔tenant (cross-tenant probe is 404)
// then delegates to store.ListFeedbackForRun.
func (h *Handler) TenantFeedbackList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing tenant id or run id", http.StatusBadRequest)
		return
	}
	if err := h.assertRunInTenant(r.Context(), runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found in tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("feedback list run check", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	events, err := h.store.ListFeedbackForRun(ctx, runID)
	if err != nil {
		h.logger.Warn("feedback list", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if events == nil {
		events = []store.ReviewFeedback{}
	}
	writeJSON(w, http.StatusOK, TenantFeedbackListResponse{
		RunID:    runID,
		Feedback: events,
	})
}
