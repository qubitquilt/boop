package webhook

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantPRResponse is the member-facing projection of one
// prs row — the TenantRunResponse precedent
// (2026-09-17 review): shipping the store row verbatim made
// every future prs column a silent API change on an
// RBAC-gated surface. Deliberately omitted: tenant_id (the URL
// path already scopes it) and base_sha (clone plumbing, not a
// feed concern). Adding a column to store.PR now
// requires a deliberate extension here — the API shape has an
// owner.
type TenantPRResponse struct {
	Owner             string               `json:"owner"`
	Repo              string               `json:"repo"`
	PRNumber          int                  `json:"pr_number"`
	HeadSHA           string               `json:"head_sha,omitempty"`
	AuthorLogin       string               `json:"author_login,omitempty"`
	AuthorUserID      int64                `json:"author_user_id,omitempty"`
	Title             string               `json:"title,omitempty"`
	State             store.PRState        `json:"state"`
	LastSeenAt        time.Time            `json:"last_seen_at"`
	LastReviewRunID   string               `json:"last_review_run_id,omitempty"`
	ReviewStatus      store.PRReviewStatus `json:"review_status"`
	TriggeredByUserID int64                `json:"triggered_by_user_id,omitempty"`
	TriggeredByLogin  string               `json:"triggered_by_login,omitempty"`
}

// newTenantPRResponse projects one store row onto the
// member-facing DTO.
func newTenantPRResponse(p store.PR) TenantPRResponse {
	return TenantPRResponse{
		Owner:             p.Owner,
		Repo:              p.Repo,
		PRNumber:          p.PRNumber,
		HeadSHA:           p.HeadSHA,
		AuthorLogin:       p.AuthorLogin,
		AuthorUserID:      p.AuthorUserID,
		Title:             p.Title,
		State:             p.State,
		LastSeenAt:        p.LastSeenAt,
		LastReviewRunID:   p.LastReviewRunID,
		ReviewStatus:      p.ReviewStatus,
		TriggeredByUserID: p.TriggeredByUserID,
		TriggeredByLogin:  p.TriggeredByLogin,
	}
}

// PRsResponse is the body of GET /api/tenants/<id>/prs
// (BOOP-31). The handler delegates to store.ListPRs
// and projects the rows onto TenantPRResponse.
// next_cursor is the same opaque keyset token the runs list
// returns.
type PRsResponse struct {
	PRs        []TenantPRResponse `json:"prs"`
	NextCursor string             `json:"next_cursor,omitempty"`
}

// TenantPRs serves GET /api/tenants/<id>/prs (BOOP-31).
// RBAC: tenant member (BOOP-25 matrix row 10). The
// supported query parameters are `repo`, `status`,
// `from`, `to`, `mine`, `triggered_by`, `cursor`,
// and `limit`. A malformed from/to (non-RFC3339) is
// rejected with 400 — silent drops hide typos.
func (h *Handler) TenantPRs(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	q := r.URL.Query()
	f := store.PRFilter{
		Repo: q.Get("repo"),
	}
	if s := q.Get("status"); s != "" {
		f.ReviewStatus = store.PRReviewStatus(s)
		if !store.ValidPRReviewStatus(f.ReviewStatus) {
			http.Error(w, "invalid status", http.StatusBadRequest)
			return
		}
	}
	if s := q.Get("mine"); s == "true" || s == "1" {
		uid, ok := tenantSubjectUserID(r)
		if !ok {
			http.Error(w, "invalid subject", http.StatusUnauthorized)
			return
		}
		f.AuthorUserID = uid
	}
	if s := q.Get("triggered_by"); s == "true" || s == "1" {
		uid, ok := tenantSubjectUserID(r)
		if !ok {
			http.Error(w, "invalid subject", http.StatusUnauthorized)
			return
		}
		f.TriggeredByUserID = uid
	}
	if s := q.Get("from"); s != "" {
		t, err := parseRFC3339(s)
		if err != nil {
			http.Error(w, "from must be RFC3339", http.StatusBadRequest)
			return
		}
		f.From = t
	}
	if s := q.Get("to"); s != "" {
		t, err := parseRFC3339(s)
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
	limit := 50
	if s := q.Get("limit"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 && n <= 200 {
			limit = n
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	prs, next, err := h.store.ListPRs(ctx, id, f, q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("tenant prs", "tenant", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantPRResponse, 0, len(prs))
	for _, p := range prs {
		out = append(out, newTenantPRResponse(p))
	}
	writeJSON(w, http.StatusOK, PRsResponse{PRs: out, NextCursor: next})
}

// onDemandReviewResponse is the body of the 202 the
// POST returns. The response carries the Job name so
// the dashboard can poll /api/runs/{id} immediately,
// and workflow_id when BOOP_ORCHESTRATOR_DBOS is enabled.
type onDemandReviewResponse struct {
	RunID      string `json:"run_id"`
	Status     string `json:"status"`
	WorkflowID string `json:"workflow_id,omitempty"`
}

// TenantOnDemandReview serves POST
// /api/tenants/<id>/prs/<owner>/<repo>/<number>/review
// (BOOP-31). RBAC: tenant member.
//
// The handler resolves the tenant from the path id
// (RBAC middleware above has verified membership),
// resolves the PR's current head SHA + base ref from
// GitHub, ensures a prs row exists for the
// "triggered_by" attribution, then submits a review
// Job via submitJobCore directly so this endpoint can
// render its own wire shape (the on-demand POST is
// the documented 202 + JSON; the webhook path renders
// the `{"status":"accepted",...}` ack).
//
// Rate limit: 10 reviews / hour / tenant. The token
// is consumed AFTER the cheap in-store checks
// (tenant exists, not paused, has installation id,
// caller is a member), the GitHub fetch, AND the
// duplicate-Job check — so a GitHub outage, an
// unknown tenant, a paused tenant, or a "Review now"
// click on a head SHA that already has a Job does
// not eat the tenant's 10/hr quota (2026-09-17
// review F3). Only a request that is about to call
// submitJobCore consumes a token, which matches the
// rate-limit's intent
// ("reviews the dashboard actually triggered"). The
// cap prevents a misbehaving dashboard from triggering
// unbounded reviews through "Review now".
//
// A tenant without a GitHub App installation id
// cannot be reviewed on-demand — the handler returns
// 404 so the dashboard can surface "this tenant has
// not been onboarded yet" (the recovery path is
// BOOP-23 re-onboarding). The same 404 is returned
// when the tenant is paused (409 here would imply
// the tenant can be re-enabled by the user, which
// only the admin can do).
func (h *Handler) TenantOnDemandReview(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	owner := r.PathValue("owner")
	repo := r.PathValue("repo")
	numberStr := r.PathValue("number")
	if tenantID == "" || owner == "" || repo == "" || numberStr == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	number, err := strconv.Atoi(numberStr)
	if err != nil || number <= 0 {
		http.Error(w, "invalid PR number", http.StatusBadRequest)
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

	// Resolve the tenant row first so we can fail
	// fast on unknown / paused / uninstalled tenants
	// without spending a GitHub API call or burning a
	// rate-limit token.
	tenant, err := h.store.GetTenant(r.Context(), tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("on-demand tenant lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if tenant.Paused {
		http.Error(w, "tenant paused", http.StatusConflict)
		return
	}
	installID := tenant.GitHubAppID
	if installID == nil {
		http.Error(w, "tenant has no GitHub installation", http.StatusNotFound)
		return
	}

	// Resolve the membership row so we know the
	// triggering user's GitHub login for the
	// "triggered_by" attribution. The login is
	// what the dashboard's "Triggered by @user"
	// cell renders; the numeric user id is the
	// join key. A missing membership row is
	// authoritative here — the middleware above
	// may have admitted the caller from its 60s
	// rbacCache after the row was deleted, so the
	// fresh lookup is the 403 gate, not just a
	// data fetch for the audit/UI shape.
	membership, err := h.store.GetMembership(r.Context(), tenantID, userID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMembership) {
			// 2026-09-17 review F4: RequireTenantRole may
			// have admitted the caller from its 60s rbacCache
			// after the membership row was deleted. A member
			// removed mid-session clicking "Review now" must
			// see forbidden, not a server error — matches
			// how the rest of the tenant surface treats an
			// unknown membership.
			http.Error(w, "not a tenant member", http.StatusForbidden)
			return
		}
		h.logger.Warn("on-demand membership lookup", "tenant", tenantID, "user", userID, "err", err)
		http.Error(w, "membership lookup failed", http.StatusInternalServerError)
		return
	}
	triggerLogin := membership.GitHubLogin

	if h.ghClient == nil {
		http.Error(w, "github client not configured", http.StatusServiceUnavailable)
		return
	}
	client := h.ghClient.ClientFor(*installID)
	// Single FetchPullRequest — both head SHA and
	// base ref come from one round-trip. A failure
	// here (GitHub outage, PR not found, etc.) does
	// NOT consume a rate-limit token: the next
	// request can retry once the outage clears.
	pr, ferr := client.FetchPullRequest(r.Context(), owner, repo, number)
	if ferr != nil {
		h.logger.Warn("on-demand fetch pr", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", ferr)
		http.Error(w, "fetch pull request: "+ferr.Error(), http.StatusBadGateway)
		return
	}
	headSHA := pr.HeadSHA
	baseRef := pr.BaseRef

	// Ensure the prs row exists so the
	// "triggered_by" attribution lands. The webhook
	// path is the canonical creator (its upsert
	// overwrites the descriptive columns); the
	// on-demand POST only fills the row in if it
	// is missing — a re-existing row keeps its
	// title/state/author intact so the "mine" filter
	// doesn't lose its subject. ON CONFLICT in the
	// store upserts the title/state from the PR
	// payload, so we set them from the GitHub fetch
	// to keep the row consistent with what the
	// dashboard's PR feed would show.
	if existing, gerr := h.store.GetPR(r.Context(), tenantID, owner, repo, number); gerr != nil {
		if !errors.Is(gerr, store.ErrUnknownPR) {
			h.logger.Warn("on-demand pr lookup", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", gerr)
		}
		// Missing or errored: insert a fresh row from
		// what we just fetched from GitHub. The
		// MarkPRTriggeredBy call inside submitJobCore
		// still stamps the attribution either way.
		if _, uerr := h.store.UpsertPR(r.Context(), store.PR{
			TenantID:          tenantID,
			Owner:             owner,
			Repo:              repo,
			PRNumber:          number,
			HeadSHA:           headSHA,
			Title:             pr.Title,
			State:             prStateFromFetched(pr.State, pr.Merged),
			TriggeredByUserID: userID,
			TriggeredByLogin:  triggerLogin,
		}); uerr != nil {
			h.logger.Warn("on-demand upsert pr", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", uerr)
		}
	} else {
		_ = existing // the row exists; submitJobCore's MarkPRTriggeredBy handles the attribution
	}

	// BOOP-524: the review number is resolved once, from the pull
	// request's runs. The GitHub call stays for the previous head
	// SHA (the runner's prior-review context).
	previousHeadSHA := ""
	if _, lastSHA, ferr := client.CountPriorReviews(r.Context(), owner, repo, number, headSHA); ferr == nil {
		previousHeadSHA = lastSHA
	} else {
		h.logger.Warn("on-demand count prior", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", ferr)
	}

	// checkJobSlot first: a Job whose head SHA
	// already exists in the K8s namespace is either
	// in flight (409, one run per SHA is the
	// invariant that keeps the rerun lineage
	// readable) or finished. A finished Job is what
	// BOOP-126 exists for: the tenant deliberately
	// re-reviews the same SHA as a lineage re-run —
	// an attempt number one past the runs already recorded for
	// the coordinate (BOOP-522),
	// parent_run_id anchored on the prior run. The
	// webhook path's dedupe is untouched: an
	// incoming pull_request event for a reviewed SHA
	// still acks duplicate via claimJobSlot; this
	// branch is the explicit user action only.
	// checkJobSlot is the non-writing sibling of
	// claimJobSlot — it returns the slot status so
	// this handler renders its own shape.
	delivery := fmt.Sprintf("on-demand-%s-%s-%s-%d-%d", tenantID, owner, repo, number, userID)
	// BOOP-522: the run identity. The tenant is part of it, so two
	// tenants on one GitHub org asking for the same pull request
	// are two runs. The facet is the profile the run will execute
	// under — review, or review-autofix when the run's resolved
	// flags carry auto_fix=true (BOOP-565; the one receiver routing
	// the flag performs).
	runFlags := h.resolveFeatureFlagSetForSubmit(r.Context(), tenantID, owner, repo, userID)
	// #465: same tier gate as the webhook path.
	autoFixEligible := h.autoFixEligibleForTenant(r.Context(), tenantID)
	if runFlags[flagAutoFix] && !autoFixEligible {
		h.logger.Info("auto_fix flag stripped: plan does not buy auto-fix",
			"tenant", tenantID)
		delete(runFlags, flagAutoFix)
	}
	canonicalFacet := profileForFlags(runFlags, autoFixEligible)
	canonicalName := store.BuildJobName(facetIdentity(tenantID, owner, repo, number, headSHA, 0, canonicalFacet))
	priorRunID := ""
	isRerun := false
	// BOOP-524: the attempt the run id takes. Zero is the
	// canonical attempt; a deliberate re-review of a head SHA that
	// was reviewed before takes the next one.
	attempt := 0
	switch slot := h.checkJobSlot(r.Context(), canonicalName); slot {
	case jobSlotActive:
		writeJSON(w, http.StatusConflict, onDemandReviewResponse{
			RunID:  canonicalName,
			Status: "duplicate",
		})
		return
	case jobSlotSucceeded:
		// BOOP-522: the re-run takes the next attempt for this
		// coordinate, so its identity and its Job name differ from
		// the canonical run's.
		count, cerr := h.store.CountRunsForCoordinate(r.Context(), tenantID, owner, repo, number, canonicalFacet)
		if cerr != nil {
			h.logger.Warn("on-demand rerun count", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", cerr)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		priorRunID = canonicalName
		isRerun = true
		attempt = count
	case jobSlotError:
		http.Error(w, "kube error", http.StatusInternalServerError)
		return
	}
	// BOOP-526: when the durable orchestrator is enabled, a review for
	// canonicalName may already be queued in runs before Step 1 creates
	// its K8s Job. Check the runs row before consuming a rate-limit token
	// so clicking "Review now" on an already-queued SHA returns 409
	// without burning the tenant's 10/hr quota.
	if h.cfg.OrchestratorDBOS && priorRunID == "" && h.store != nil {
		prior, gerr := h.store.GetRun(r.Context(), canonicalName)
		if gerr == nil && !runAllowsRerun(prior.Status) {
			writeJSON(w, http.StatusConflict, onDemandReviewResponse{
				RunID:      canonicalName,
				Status:     "duplicate",
				WorkflowID: prior.WorkflowID,
			})
			return
		}
		if gerr != nil && !errors.Is(gerr, store.ErrUnknownRun) {
			h.logger.Warn("on-demand prior run lookup", "tenant", tenantID, "run", canonicalName, "err", gerr)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}

	// Consume the rate-limit token AFTER the duplicate check
	// (2026-09-17 review F3): a "Review now" click on a head SHA
	// that already has an active/succeeded Job 409s above, and
	// that click must not eat one of the tenant's 10/hr tokens.
	// The duplicate check is cheap (one K8s list) and
	// deterministic — it sits on the free side of the token
	// alongside the tenant/membership/fetch checks. Only a
	// request that is about to call submitJobCore consumes a
	// token. The rare createJob AlreadyExists race inside
	// submitJobCore still burns one; that window is a lost
	// in-memory race, not a repeatable drain.
	if !h.allowOnDemandReview(tenantID) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "on-demand review rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	res, submitErr := h.submitJobCore(r.Context(), submitJobArgs{
		delivery:          delivery,
		owner:             owner,
		repo:              repo,
		number:            number,
		headSHA:           headSHA,
		baseRef:           baseRef,
		defaultBranch:     pr.DefaultBranch,
		previousHeadSHA:   previousHeadSHA,
		prTitle:           pr.Title,
		prBody:            pr.Body,
		prAuthorLogin:     pr.AuthorLogin,
		reason:            fmt.Sprintf("on_demand_review.by=%s", triggerLogin),
		reactionCommentID: 0,
		statusCommentID:   0,
		triggeredBy:       triggerLogin,
		triggeredByUserID: userID,
		installationID:    *installID,
		labels:            nil,
		// #462: this path fetched the pull request above, so
		// it carries the fetch's visibility answer — and
		// requires one: a fetch that did not carry
		// base.repo.private fails the Free gate closed
		// instead of reading as public.
		repoVisibility:        repoVisibilityFromPrivatePtr(pr.RepoPrivate),
		requireRepoVisibility: true,
		attempt:               attempt,
		parentRunID:           priorRunID,
		explicitRerun:         true,
		// The path tenant is the session-authorized identity for
		// this POST — the same authoritative-attribution contract
		// the webhook path gets from the HMAC-verified slug
		// tenant (2026-09-17 review F1). submitJobCore refuses a
		// delivery whose installation id resolves elsewhere.
		verifiedTenantID: tenantID,
	})
	if submitErr != nil {
		h.logger.Warn("on-demand submit failed", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", submitErr)
		// buildJob validation errors (bad base ref,
		// malformed installation id) are caller-fault
		// — the GitHub fetch must have returned
		// something we cannot use. Map to 400 to match
		// the webhook wrapper's behaviour.
		if errors.Is(submitErr, errBuildJobSpec) {
			http.Error(w, "submit job: "+submitErr.Error(), http.StatusBadRequest)
			return
		}
		if errors.Is(submitErr, errEmptySkillSet) {
			http.Error(w, submitErr.Error(), http.StatusUnprocessableEntity)
			return
		}
		http.Error(w, "submit job: "+submitErr.Error(), http.StatusInternalServerError)
		return
	}
	// BOOP-510: the submit guard names a same-SHA re-review whose
	// prior Job TTL-reaped (-r{N} plus the parent run). Read the
	// parent off the result so the response status and the audit
	// flag cover both naming paths, not only the slot check's.
	isRerun = res.ParentRunID != ""

	switch res.Outcome {
	case outcomeDuplicate:
		// A duplicate fired between claimJobSlot and
		// createJob. The webhook ack shape is the
		// wrong one here (the dashboard expects JSON),
		// so render a 409 instead.
		writeJSON(w, http.StatusConflict, onDemandReviewResponse{
			RunID:  res.JobName,
			Status: "duplicate",
		})
		return
	case outcomeRateLimited:
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, onDemandReviewResponse{
			RunID:  res.JobName,
			Status: res.ResetReason,
		})
		return
	case outcomeRefused:
		writeJSON(w, http.StatusForbidden, onDemandReviewResponse{
			Status: res.ResetReason,
		})
		return
	}
	// Audit row for the on-demand action. Same
	// shape as BOOP-30 (actor + ip + payload);
	// BOOP-126 adds the rerun flag + the prior run
	// id when this was a deliberate re-review.
	if h.store != nil {
		details := map[string]any{
			"tenant_id":  tenantID,
			"head_sha":   headSHA,
			"review_run": res.JobName,
		}
		if res.WorkflowID != "" {
			details["workflow_id"] = res.WorkflowID
		}
		if isRerun {
			details["rerun"] = true
			// BOOP-510: the resolved parent — the slot check's name
			// or the submit guard's, whichever named this run.
			details["prior_run"] = res.ParentRunID
		}
		if _, err := h.store.RecordAuditEvent(r.Context(), store.AuditEvent{
			Action:   "pr.review_now",
			Actor:    "github:" + claims.Subject,
			TargetID: fmt.Sprintf("%s/%s#%d", owner, repo, number),
			Details:  store.MarshalDetails(details),
		}); err != nil {
			// 2026-09-17 review: an audit gap must be visible.
			// Silent swallow left an undetectable hole in the
			// trail for an authenticated tenant action.
			h.logger.Warn("pr.review_now audit", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		}
	}
	status := "queued"
	if isRerun {
		status = "rerun"
	}
	writeJSON(w, http.StatusAccepted, onDemandReviewResponse{
		RunID:      res.JobName,
		Status:     status,
		WorkflowID: res.WorkflowID,
	})
}

// tenantSubjectUserID is the small helper shared by
// TenantRuns + TenantPRs: extract the GitHub user id
// from the verified session JWT's sub claim. ok=false
// means the claims context is missing (a wiring bug,
// the middleware above must have attached it) or the
// subject is not a valid numeric id.
func tenantSubjectUserID(r *http.Request) (int64, bool) {
	claims, ok := auth.ClaimsFromContext(r.Context())
	if !ok {
		return 0, false
	}
	uid, err := strconv.ParseInt(claims.Subject, 10, 64)
	if err != nil || uid == 0 {
		return 0, false
	}
	return uid, true
}

// parseRFC3339 is a tolerant RFC3339 parser used by the
// runs / prs filter handlers. Accepts both RFC3339
// (with timezone) and RFC3339Nano (the timestamp shape
// the dashboard renders). Empty input is not an error
// — the filter simply does not constrain that bound.
func parseRFC3339(s string) (time.Time, error) {
	return time.Parse(time.RFC3339Nano, s)
}
