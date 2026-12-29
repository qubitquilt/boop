package webhook

// BOOP-32: admin tenant management.
//
//	GET  /api/admin/tenants          (list, filter + cursor)
//	POST /api/admin/tenants/<id>/pause
//	POST /api/admin/tenants/<id>/resume
//
// The repos-provisioning route (BOOP-14) reuses
// OnboardTenantRepo and lives in onboarding.go; main.go
// composes every route here behind
// RequireSession(RequirePlatformAdmin(...)) (BOOP-75).
import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// Admin resume audit actions live under their own prefix so they never
// collide with the reconciler's verdict action
// (reconcilerInitJobFailedAction in k8s_reconcile.go): the two producers
// describe different events — a failed submission vs. a terminal or
// vanished Job — and must be distinguishable in the audit feed.
const (
	resumeProvisionAuditPrefix = "provision.resume."
	resumeReposFailedAction    = resumeProvisionAuditPrefix + "repos.failed"
	resumeRepoOKAction         = resumeProvisionAuditPrefix + "repo.ok"
)

func resumeStepFailedAction(step string) string {
	return resumeProvisionAuditPrefix + step + ".failed"
}

// activationTimeout bounds one resume's provisioning pass
// (BOOP-114): ListTenantRepos + an OnboardTenantRepo call —
// PVC + Lease + init Job + row write — per not-yet-ready repo.
// The pass is idempotent and resumable, so a timeout or a K8s
// blip costs a retry, not a stuck tenant: the tenant stays
// paused until a resume completes.
const activationTimeout = 60 * time.Second

// AdminTenantListResponse is the body of
// GET /api/admin/tenants (BOOP-32).
type AdminTenantListResponse = store.PlatformTenantPage

// AdminTenantList serves GET /api/admin/tenants
// (BOOP-32). Filter: q (display-name / id substring).
// Cursor + limit keep the store's keyset convention.
func (h *Handler) AdminTenantList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	limit := 50
	if s := q.Get("limit"); s != "" {
		parsed, err := strconv.Atoi(s)
		if err != nil {
			writeListParamError(w, "limit", "must be an integer")
			return
		}
		if parsed <= 0 || parsed > 200 {
			writeListParamError(w, "limit", "must be between 1 and 200")
			return
		}
		limit = parsed
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	page, err := h.store.PlatformListTenants(ctx, q.Get("q"), q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("admin tenant list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

// AdminTenantPauseAction is the JSON body/echo the pause
// / resume endpoints answer with.
type AdminTenantPauseAction struct {
	TenantID string `json:"tenant_id"`
	Paused   bool   `json:"paused"`
}

// AdminTenantPause serves POST /api/admin/tenants/<id>/pause
// (BOOP-32). Writes the `tenant.pause` audit row with the
// session actor so "who paused this tenant?" has an answer.
func (h *Handler) AdminTenantPause(w http.ResponseWriter, r *http.Request) {
	h.pauseTenant(w, r, true, "tenant.pause")
}

// AdminTenantResume serves POST /api/admin/tenants/<id>/resume
// (BOOP-32).
func (h *Handler) AdminTenantResume(w http.ResponseWriter, r *http.Request) {
	h.pauseTenant(w, r, false, "tenant.resume")
}

func (h *Handler) pauseTenant(w http.ResponseWriter, r *http.Request, paused bool, action string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	// The pre-check uses the same bounded timeout as the
	// other store reads (bare r.Context() would inherit the
	// server's looser ceiling).
	checkCtx, cancelCheck := context.WithTimeout(r.Context(), storeQueryTimeout)
	if _, err := h.store.GetTenant(checkCtx, tenantID); err != nil {
		cancelCheck()
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin tenant pause lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	cancelCheck()

	if !paused {
		// BOOP-114: activation provisions. A signup arrives
		// with tenant_repos rows only (no PVC, Lease, or init
		// Job); resume runs OnboardTenantRepo for every repo
		// whose onboarding_state is not ready. For an
		// already-live tenant every repo is ready, so the
		// loop is a no-op and existing pause/resume behaviour
		// is unchanged; a repeat resume on the same queued
		// tenant skips what the first pass finished.
		//
		// Provisioning runs BEFORE the unpause: a failure
		// leaves the tenant paused (the request 500s and the
		// operator retries), never a live tenant whose repos
		// are half-provisioned. The pass is idempotent — the
		// K8s creates tolerate AlreadyExists.
		provisionCtx, cancelProvision := context.WithTimeout(r.Context(), activationTimeout)
		defer cancelProvision()
		repos, err := h.store.ListTenantRepos(provisionCtx, tenantID)
		if err != nil {
			h.logger.Warn("admin tenant resume repos", "tenant", tenantID, "err", err)
			h.recordProvisionAudit(r, resumeReposFailedAction, tenantID, map[string]any{
				"error": err.Error(),
			})
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		for _, repo := range repos {
			if repo.OnboardingState == store.OnboardingReady {
				continue
			}
			row, err := h.OnboardTenantRepo(provisionCtx, tenantID, repo.Owner, repo.Name, repo.DefaultBranch)
			if err != nil {
				step := provisionStepOf(err)
				h.logger.Warn("admin tenant resume provision", "tenant", tenantID, "owner", repo.Owner, "name", repo.Name, "step", step, "err", err)
				h.recordProvisionAudit(r, resumeStepFailedAction(step), tenantID, map[string]any{
					"owner": repo.Owner,
					"name":  repo.Name,
					"step":  step,
					"error": err.Error(),
				})
				// A failed pass must leave a visible indicator on the
				// tenant detail repos tab, not a repo that looks forever
				// "pending". The CAS protects a concurrent completion
				// callback on a row already in "provisioning".
				h.markRepoProvisioningFailed(r, repo)
				http.Error(w, "provision failed; retry resume", http.StatusInternalServerError)
				return
			}
			// This acknowledges the provisioning submission, NOT the
			// init Job's clone result — that lands later through the
			// completion callback or the reconciler's failed mark.
			h.recordProvisionAudit(r, resumeRepoOKAction, tenantID, map[string]any{
				"owner":      repo.Owner,
				"name":       repo.Name,
				"pvc_name":   row.PVCName,
				"lease_name": row.LeaseName,
				"init_job":   initJobNameFor(tenantID, repo.Owner, repo.Name),
			})
		}
		if len(repos) > 0 {
			h.logger.Info("tenant resume provisioned repos", "tenant", tenantID, "repos", len(repos))
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.store.PauseTenant(ctx, tenantID, paused); err != nil {
		h.logger.Warn("admin tenant pause", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Audit row: the pause / resume is a compliance-relevant
	// platform action; an audit gap must be visible.
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   action,
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"paused": paused, "ip": clientIP(r)}),
	}); err != nil {
		h.logger.Warn("admin tenant pause audit", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, AdminTenantPauseAction{TenantID: tenantID, Paused: paused})
}

// recordProvisionAuditEvent is the one emit path for provision.* audit
// rows, shared by the admin resume handler (request flavour) and the
// onboarding reconciler (no request). The write uses a bounded context
// detached from cancellation: once a failure is known, its audit row
// must land even if the caller timed out. Failures are logged, never
// allowed to alter the surrounding response.
func (h *Handler) recordProvisionAuditEvent(ctx context.Context, r *http.Request, actor, action, tenantID string, details map[string]any) {
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), storeQueryTimeout)
	defer cancel()
	if r != nil {
		details["ip"] = clientIP(r)
	}
	if _, err := h.store.RecordAuditEvent(auditCtx, store.AuditEvent{
		Action:   action,
		Actor:    actor,
		TargetID: tenantID,
		Details:  store.MarshalDetails(details),
	}); err != nil {
		h.logger.Warn("provision audit", "tenant", tenantID, "action", action, "err", err)
	}
}

func (h *Handler) recordProvisionAudit(r *http.Request, action, tenantID string, details map[string]any) {
	h.recordProvisionAuditEvent(r.Context(), r, sessionActor(r), action, tenantID, details)
}

// markRepoProvisioningFailed flags a resumed repo whose provisioning
// call failed so the admin tenant detail repos tab shows
// onboarding_state="failed" immediately, without waiting for the
// reconciler's orphan grace.
//
// The row is re-read immediately before the compare-and-set: the
// pre-pass snapshot is stale by the time OnboardTenantRepo has
// upserted the row with a fresh provisioning_since, and a CAS against
// the old clock would miss and leave the repo looking forever
// "provisioning". CAS on the current (state, clock) covers both a
// failure before the upsert ("pending", no clock) and one after it
// ("provisioning", fresh clock), and never overwrites a completion
// callback that moved the row to "ready" mid-pass.
func (h *Handler) markRepoProvisioningFailed(r *http.Request, repo store.TenantRepo) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), storeQueryTimeout)
	defer cancel()
	current, err := h.store.GetTenantRepo(ctx, repo.TenantID, repo.Owner, repo.Name)
	if errors.Is(err, store.ErrUnknownTenantRepo) {
		return
	}
	if err != nil {
		h.logger.Warn("admin tenant resume mark failed", "tenant", repo.TenantID, "owner", repo.Owner, "name", repo.Name, "err", err)
		return
	}
	marked, err := h.store.MarkOnboardingFailedIfUnchanged(ctx, repo.TenantID, repo.Owner, repo.Name, current.OnboardingState, current.ProvisioningSince)
	if err != nil {
		h.logger.Warn("admin tenant resume mark failed", "tenant", repo.TenantID, "owner", repo.Owner, "name", repo.Name, "err", err)
		return
	}
	_ = marked // false means the row moved on; its newer state is truer
}

// provisionStepOf names the step that failed inside OnboardTenantRepo
// so the audit action reads provision.resume.<step>.failed and the
// operator can tell a PVC failure from an init Job failure. The step
// rides a typed error rather than error-message substrings, so
// rewording a message cannot degrade the action to "repo".
func provisionStepOf(err error) string {
	var stepErr *provisionStepError
	if errors.As(err, &stepErr) && stepErr.step != "" {
		return stepErr.step
	}
	return "repo"
}
