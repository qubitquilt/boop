package webhook

// Re-run API (QUB-110).
//
// The API rerun is the one way to mint a new Job for the
// same head SHA after the original has terminated (the
// old Go dashboard's form path went away with BOOP-45;
// the web UIs and the CLI both use this HTTP surface).
// The HTTP endpoints are:
//
//   GET  /api/runs/{id}/rerun-preview
//        Returns the diff the operator is about to
//        confirm — model, head SHA, prior status,
//        prior run duration, the proposed new Job
//        name.
//
//   POST /api/runs/{id}/rerun
//        Body: {confirm: true, reason}
//        Mints a new Job that bypasses claimJobSlot
//        (operator-initiated, allowed to coexist with
//        other re-runs), points parent_run_id at the
//        prior run, and writes superseded_by_id on the
//        prior row.
//
// BOOP-144: both URLs sit behind the session admin
// middlewares (RequireSession + RequirePlatformAdmin) —
// the legacy RUNNER_TOKEN gate is gone, and the legacy
// paths survive only as URL aliases for callers still
// migrating.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// rerunPreviewResponse is the body of GET
// /api/runs/{id}/rerun-preview. The client renders
// this as a diff table with a confirm-tick + reason
// field before POSTing to /rerun.
type rerunPreviewResponse struct {
	Prior rerunPreviewRun `json:"prior"`
	New   rerunPreviewRun `json:"new"`
}

// rerunPreviewRun is the per-run slice of the preview.
type rerunPreviewRun struct {
	RunID     string `json:"run_id"`
	JobName   string `json:"job_name"`
	Status    string `json:"status"`
	Model     string `json:"model"`
	HeadSHA   string `json:"head_sha"`
	StartedAt string `json:"started_at,omitempty"`
	EndedAt   string `json:"ended_at,omitempty"`
	Duration  int64  `json:"duration_ms,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// RerunPreview handles GET /api/runs/{id}/rerun-preview — the
// legacy alias (BOOP-144 kept it as a URL alias for callers
// still migrating). Its not-terminal 409 keeps the plain-text
// body callers built against; the spec'd admin shape is
// AdminRerunPreview.
// Returns 404 for an unknown run, 409 for a run whose
// status is not succeeded/failed. The UI should
// hide the re-run button in non-terminal states; the 409
// is a defensive belt-and-braces so a stale tab still
// surfaces a clear error.
func (h *Handler) RerunPreview(w http.ResponseWriter, r *http.Request) {
	h.rerunPreview(w, r, true)
}

// AdminRerunPreview handles GET /api/admin/runs/{id}/rerun-preview
// — the spec'd preview. Its caller is the CLI's
// preview-then-confirm flow (the boop review flagged the admin
// route as mounted with no callers; pointing the CLI at the
// admin URLs gives it one and puts the path in the spec).
func (h *Handler) AdminRerunPreview(w http.ResponseWriter, r *http.Request) {
	h.rerunPreview(w, r, false)
}

// writeRerunConflict emits the not-terminal 409 in the caller's
// wire shape. The admin surface uses the JSON {reason, status}
// shape the sibling cancel (BOOP-143) and log (BOOP-137) 409s
// use, so the spec can enum the reason; the legacy aliases keep
// the plain-text body callers built against. The split is
// deliberate — the shapes froze with the spec, so this is a
// documented difference, not drift.
func (h *Handler) writeRerunConflict(w http.ResponseWriter, legacy bool, status store.RunStatus) {
	if legacy {
		http.Error(w, "can only re-run a terminal run", http.StatusConflict)
		return
	}
	writeJSON(w, http.StatusConflict, map[string]string{
		"reason": "run_not_terminal",
		"status": string(status),
	})
}

// rerunPreview is the shared preview body behind both URL
// aliases. legacyConflict selects the 409 wire shape; the
// 200 body is identical.
func (h *Handler) rerunPreview(w http.ResponseWriter, r *http.Request, legacyConflict bool) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	prior, err := h.store.GetRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("rerun preview get", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if prior.Status != store.StatusSucceeded && prior.Status != store.StatusFailed {
		h.writeRerunConflict(w, legacyConflict, prior.Status)
		return
	}
	telem, _ := h.store.GetTelemetry(r.Context(), id)
	preview := rerunPreviewResponse{
		Prior: rerunPreviewRun{
			RunID:   prior.ID,
			JobName: prior.ID,
			Status:  string(prior.Status),
			HeadSHA: prior.CommitSHA,
			Reason:  prior.Reason,
		},
	}
	if !prior.StartedAt.IsZero() {
		preview.Prior.StartedAt = prior.StartedAt.Format(time.RFC3339)
	}
	if prior.EndedAt != nil {
		preview.Prior.EndedAt = prior.EndedAt.Format(time.RFC3339)
	}
	if prior.DurationMS != nil {
		preview.Prior.Duration = *prior.DurationMS
	}
	if telem.Model != "" {
		preview.Prior.Model = telem.Model
	}
	// BOOP-522: the proposed name is the identity the re-run would
	// take: the same run and anchor, with the next attempt for its
	// coordinate.
	anchorType, anchorRef := prior.Anchor()
	count, err := h.countRunsForAnchor(r.Context(), prior.TenantID, prior.Owner, prior.Repo, anchorType, anchorRef, prior.PRNumber, store.FacetOrDefault(prior.Facet))
	if err != nil {
		h.logger.Warn("rerun preview count", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	newName := store.BuildJobName(store.JobIdentity{
		TenantID:   prior.TenantID,
		Facet:      store.FacetOrDefault(prior.Facet),
		Owner:      prior.Owner,
		Repo:       prior.Repo,
		AnchorType: anchorType,
		AnchorRef:  anchorRef,
		SHA:        prior.CommitSHA,
		Attempt:    count,
	})
	preview.New = rerunPreviewRun{
		RunID:   newName,
		JobName: newName,
		Status:  string(store.StatusPending),
		Model:   telem.Model,
		HeadSHA: prior.CommitSHA,
	}
	writeJSON(w, http.StatusOK, preview)
}

// rerunRequest is the body of POST /api/runs/{id}/rerun.
// `confirm: true` is required (defense against a CSRF
// or a stale tab). `reason` is a free-form
// string the operator fills in; it's logged in the audit
// trail and surfaced on the new run's row.
//
// `stage` and `scope` are the retrigger (BOOP-368, BOOP-369). A
// re-run with no stage resumes: it continues the prior run from the
// stage it had reached. A re-run with a stage asks for that stage to
// run again, and every stage after it — the cascade.
//
// The receiver does not know the runner's stage list, so it passes
// the name through untouched. The runner owns the vocabulary: a stage
// or a scope it does not know fails the run with that name in the
// reason, because reading the request as "no retrigger" would
// resume the run instead of saying what was wrong.
type rerunRequest struct {
	Confirm bool   `json:"confirm"`
	Reason  string `json:"reason"`
	Scope   string `json:"scope,omitempty"`
	Stage   string `json:"stage,omitempty"`
}

// RerunTarget is the stage a re-run is asked to re-run.
//
// Scope is empty for a macro stage and names the macro stage for a
// sub-stage. The zero value means "resume": the re-run continues the
// prior run from where it stopped.
type RerunTarget struct {
	Scope string
	Stage string
}

// rerunResponse is the body of POST /api/runs/{id}/rerun.
// The shape is stable: every field is a documented part of
// the API contract, and clients can decode into this struct
// without `map[string]any` round-trips. Adding a new field
// is a one-call-site change with the JSON tag as the
// single source of truth. The earlier shape used a
// free-form map; future clients could not rely on the
// field set, and a "permanent note" field that was
// always empty lived in the wire shape as a permanent
// drift. (EH-009.)
type rerunResponse struct {
	NewRunID    string `json:"new_run_id"`
	PriorRunID  string `json:"prior_run_id"`
	ParentRunID string `json:"parent_run_id"`
}

var errRerunNotTerminal = errors.New("webhook: rerun: prior run is not terminal")

// rerunGateError carries a synchronous predicate gate refusal from
// CreateRerunJob back to rerunPost so the HTTP handler maps it to the
// proper 409 / 429 / 403 refusal status instead of 500 (BOOP-526).
type rerunGateError struct {
	Outcome submitJobOutcome
	Reason  string
	Detail  string
	ResetAt time.Time
}

func (e *rerunGateError) Error() string {
	if e.Detail != "" {
		return fmt.Sprintf("webhook: rerun: %s (%s)", e.Reason, e.Detail)
	}
	return fmt.Sprintf("webhook: rerun: %s", e.Reason)
}

func (h *Handler) writeRerunGateRefusal(w http.ResponseWriter, legacy bool, gateErr *rerunGateError) {
	status := http.StatusForbidden
	switch gateErr.Outcome {
	case outcomeRateLimited:
		if gateErr.Reason == "tenant_paused" {
			status = http.StatusConflict
		} else {
			w.Header().Set("Retry-After", "60")
			status = http.StatusTooManyRequests
		}
	case outcomeRefused:
		status = http.StatusForbidden
	}
	if legacy {
		http.Error(w, gateErr.Reason, status)
		return
	}
	body := map[string]string{
		"reason": gateErr.Reason,
	}
	if gateErr.Detail != "" {
		body["detail"] = gateErr.Detail
	}
	writeJSON(w, status, body)
}

// rerunCore is the shared write path behind both rerun URL
// aliases (BOOP-142, the BOOP-31 submitJobCore move applied
// to rerun). Since BOOP-144 both aliases sit behind the same
// session gate and the actor is the admin's session sub on
// both. It owns the terminal check (the not-terminal 409
// refusal), the collision-retried row mint with the
// parent_run_id lineage, the K8s Job creation, and the audit
// row. The gate, the body parsing, and the 409 wire shape
// stay with the callers.
func (h *Handler) rerunCore(ctx context.Context, prior store.Run, actor, source, reason string, target RerunTarget) (string, error) {
	if prior.Status != store.StatusSucceeded && prior.Status != store.StatusFailed {
		return "", errRerunNotTerminal
	}
	newID, err := h.CreateRerunJob(ctx, prior, reason, target)
	if err != nil {
		return "", err
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "rerun.create",
		Actor:    actor,
		TargetID: newID,
		Details: store.MarshalDetails(map[string]any{
			"prior_run_id":    prior.ID,
			"reason":          reason,
			"source":          source,
			"retrigger_scope": target.Scope,
			"retrigger_stage": target.Stage,
		}),
	}); err != nil {
		// Non-fatal: the admin audit view will
		// surface a gap, which is preferable to a
		// 5xx that loses the operator's requeue.
		h.logger.Warn("rerun audit", "run", newID, "err", err)
	}
	h.logger.Info("rerun created",
		"prior", prior.ID,
		"new", newID,
		"reason", reason,
		"source", source,
		"retrigger_scope", target.Scope,
		"retrigger_stage", target.Stage,
	)
	return newID, nil
}

// AdminRerun handles POST /api/admin/runs/{id}/rerun
// (BOOP-142). Same body and 400s as the legacy alias — one
// code path, two gates. The audit row records the admin's
// session sub as the actor, which is what makes the rerun
// attributable to a person rather than to a shared secret.
// The not-terminal 409 is the JSON {reason, status} shape the
// sibling cancel/logs conflicts use; the legacy alias keeps
// its plain-text body (writeRerunConflict).
func (h *Handler) AdminRerun(w http.ResponseWriter, r *http.Request) {
	h.rerunPost(w, r, false)
}

// LegacyRerun handles POST /api/runs/{id}/rerun — the legacy
// alias (BOOP-144 kept it as a URL alias for callers still
// migrating), with the plain-text 409 those callers built
// against.
func (h *Handler) LegacyRerun(w http.ResponseWriter, r *http.Request) {
	h.rerunPost(w, r, true)
}

// rerunPost is the shared write entry behind both rerun URL
// aliases. legacyConflict selects the 409 wire shape; the
// write path (rerunCore), the body discipline, and the audit
// shape are identical.
func (h *Handler) rerunPost(w http.ResponseWriter, r *http.Request, legacyConflict bool) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	var body rerunRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		// The spec documents a 400 on both rerun operations as the
		// param-error shape, and a generated client decodes that
		// shape. A plain-text body would fail the decode.
		writeParamError(w, "body", "the request body is not valid JSON")
		return
	}
	if !body.Confirm {
		writeParamError(w, "confirm", "must be true")
		return
	}
	if strings.TrimSpace(body.Reason) == "" {
		writeParamError(w, "reason", "is required")
		return
	}
	prior, err := h.store.GetRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin rerun get", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	target := RerunTarget{Scope: strings.TrimSpace(body.Scope), Stage: strings.TrimSpace(body.Stage)}
	if target.Stage == "" && target.Scope != "" {
		// A scope without a stage names nothing. Treating it as a
		// macro retrigger would make the runner re-run from the
		// start of a list the operator never named, and the
		// operator would read a 200 as "I narrowed the re-run".
		//
		// It is rejected, the same way an unknown stage is: the
		// request names something the runner cannot use, and a
		// 400 says so.
		h.logger.Info("rerun scope without a stage rejected", "scope", target.Scope)
		// The spec documents a 400 on both rerun operations as the
		// param-error shape, and a generated client decodes that
		// shape. A plain-text body would fail the decode.
		writeParamError(w, "scope", "a scope without a stage names no stage; send the stage to run again")
		return
	}
	newID, err := h.rerunCore(r.Context(), prior, sessionActor(r), "admin", body.Reason, target)
	if err != nil {
		if errors.Is(err, errRerunNotTerminal) {
			h.writeRerunConflict(w, legacyConflict, prior.Status)
			return
		}
		var gateErr *rerunGateError
		if errors.As(err, &gateErr) {
			h.writeRerunGateRefusal(w, legacyConflict, gateErr)
			return
		}
		if errors.Is(err, errEmptySkillSet) {
			http.Error(w, err.Error(), http.StatusUnprocessableEntity)
			return
		}
		if errors.Is(err, errBuildJobSpec) {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		h.logger.Warn("admin rerun create", "run", id, "err", err)
		http.Error(w, "rerun create", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusAccepted, rerunResponse{
		NewRunID:    newID,
		PriorRunID:  prior.ID,
		ParentRunID: prior.ID,
	})
}

// CreateRerunJob mints a re-run Job outside the webhook
// dispatch path. Persists the new run row with
// parent_run_id set, backfills superseded_by_id on the
// prior, and creates the K8s Job in the configured
// namespace. Returns the new run id.
//
// The K8s Job's name is the {original}-r{N} convention;
// the new row's id matches the Job name so the
// runner's BOOP_JOB_NAME environment variable lines up
// with the store row without a translation. BOOP_PARENT_RUN_ID
// is set so a future runner change can read the prior
// row's findings (Phase 4 follow-up — today the runner
// ignores the env var).
//
// The new run row is persisted BEFORE the K8s Job is
// created, matching the QUB-101 order in submitJob: the
// runner's first POST can find the parent row by the
// time the Job starts. The persistence path uses
// CreateRerun, which writes the new row and the prior's
// superseded_by_id pointer in one transaction so a crash
// between the two cannot leave a half-linked chain
// (EH-005). If the prior was retention-pruned between
// the operator's click and the write, CreateRerun
// returns sql.ErrNoRows and the new row still lands —
// the WalkUp view still works via parent_run_id, only
// the WalkDown pill on the prior goes missing. If
// UpsertRun-class failure happens, no K8s side effect
// is attempted. If createJob fails, the new row stays
// in pending state; the receiver's retention loop will
// eventually prune it. A re-run is operator-initiated
// so the "stuck pending" surface is small (one row, one
// log line).
//
// BOOP-294 failure modes on the key path: the tenant's BYOK
// key resolves BEFORE the run-row write, so a stored key the
// KMS cannot decrypt refuses the re-run with nothing
// persisted (the API answers 5xx; the operator retries).
// The tenant key Secret is written after the Job create
// (writeTenantKeySecretOrRollback): a failed Secret create
// deletes the Job and fails the re-run, leaving the pending
// row for retention to prune like any other post-persist
// failure. An unattributed prior (no tenant_id) reruns on
// the platform key; when its installation resolves to a
// tenant holding a stored key, that downgrade is Warned.
func (h *Handler) CreateRerunJob(ctx context.Context, prior store.Run, reason string, target RerunTarget) (string, error) {
	if h.store == nil {
		return "", fmt.Errorf("webhook: rerun: data layer disabled")
	}
	if !h.cfg.OrchestratorDBOS && h.kube == nil {
		return "", fmt.Errorf("webhook: rerun: kube client not configured")
	}
	// A re-run only makes sense for terminal prior
	// rows. Re-running a still-running prior would
	// either duplicate the live Job (same
	// owner/repo/pr/sha, no next attempt yet) or race the
	// inflight pod's first POST. Both shapes are
	// worse than a 409, so we reject at the boundary.
	if prior.Status != store.StatusSucceeded && prior.Status != store.StatusFailed {
		return "", fmt.Errorf("webhook: rerun: prior status %q is not terminal", prior.Status)
	}
	// BOOP-294: an unattributed prior (no tenant_id) reruns on the
	// platform key; when its installation resolves to a tenant
	// holding a stored key, that downgrade is Warned. Advisory only:
	// whether such a rerun should resolve the tenant and spend its
	// key is a product decision left to the maintainer, not settled
	// in this diff. Silent when the installation maps to no tenant
	// (a genuinely legacy row); a decrypt failure is not silent —
	// TenantOpenRouterKey Warn-logs it. A store failure is neither
	// of those (BOOP-294 re-review 3 F2): it is not "no tenant", so
	// the advisory says it could not run instead of collapsing the
	// error into silence.
	//
	// The re-run's own credentials resolve inside the submit
	// service, before the run-row write, so a stored key the KMS
	// cannot decrypt refuses the re-run with nothing persisted (the
	// API answers 5xx; the operator retries). The tenant key Secret
	// is written after the Job create (writeTenantKeySecretOrRollback):
	// a failed Secret create deletes the Job and fails the re-run,
	// leaving the pending row for retention to prune like any other
	// post-persist failure.
	if prior.TenantID == "" && prior.InstallationID != 0 {
		tenant, terr := h.store.LookupTenantByInstallation(ctx, prior.InstallationID)
		if terr != nil {
			if !errors.Is(terr, store.ErrUnknownTenant) {
				h.logger.Warn("rerun advisory tenant lookup failed",
					"prior", prior.ID, "installation", prior.InstallationID, "err", terr)
			}
		} else if key, kerr := h.TenantOpenRouterKey(ctx, tenant.ID); kerr == nil && key != "" {
			h.logger.Warn("rerun of an unattributed run keeps the platform key",
				"prior", prior.ID, "tenant", tenant.ID, "installation", prior.InstallationID)
		}
	}

	// EH-008: the count + insert has a TOCTOU race
	// when two re-runs of the same prior race. We
	// retry with the next attempt when the store's UNIQUE
	// constraint fires; the bounded loop caps the
	// "stuck" surface if the race is somehow hotter
	// than the design assumes.
	const maxRerunAttempts = 8
	for attempt := 0; attempt < maxRerunAttempts; attempt++ {
		// BOOP-524: the re-run resolves an intent and the shared
		// submit service creates the Job. The intent carries the
		// cohort, the retrigger coordinates and the review depth the
		// prior run had, so the re-run is the same review under the
		// same rollout.
		resolved, err := h.resolveIntentFromPriorRun(ctx, prior, reason, target)
		if err != nil {
			return "", err
		}
		newName := resolved.Intent.JobName()
		if h.cfg.OrchestratorDBOS {
			_, gate, gerr := h.evaluateReviewGates(ctx, resolved.Intent, nil, func() *tenantInline {
				return resolved.Inline
			})
			if gerr != nil {
				return newName, gerr
			}
			if gate.Outcome != outcomeAccepted {
				return newName, &rerunGateError{
					Outcome: gate.Outcome,
					Reason:  gate.ResetReason,
					Detail:  gate.Detail,
					ResetAt: gate.ResetAt,
				}
			}
			_, err = h.enqueueIntent(ctx, resolved)
		} else {
			_, err = h.submitIntent(ctx, resolved)
		}
		if err == nil {
			h.logger.Info("rerun job created", "prior", prior.ID, "new", newName, "reason", reason)
			return newName, nil
		}
		if errors.Is(err, store.ErrDuplicateRerunName) {
			h.logger.Info("rerun name collision, retrying", "prior", prior.ID, "attempt", attempt+1, "name", newName)
			continue
		}
		// The name rides the failure: the caller needs it to find
		// the run the failed submit left behind.
		return newName, err
	}
	return "", fmt.Errorf("webhook: rerun: %d name collisions in a row", maxRerunAttempts)
}
