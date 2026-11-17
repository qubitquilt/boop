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
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"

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
	// take: the same run, with the next attempt for its coordinate.
	count, err := h.store.CountRunsForCoordinate(r.Context(), prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber, store.FacetOrDefault(prior.Facet))
	if err != nil {
		h.logger.Warn("rerun preview count", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	newName := store.BuildJobName(store.JobIdentity{
		TenantID: prior.TenantID,
		Facet:    store.FacetOrDefault(prior.Facet),
		Owner:    prior.Owner,
		Repo:     prior.Repo,
		Anchor:   strconv.Itoa(prior.PRNumber),
		SHA:      prior.CommitSHA,
		Attempt:  count,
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
	if h.kube == nil {
		return "", fmt.Errorf("webhook: rerun: kube client not configured")
	}
	// A re-run only makes sense for terminal prior
	// rows. Re-running a still-running prior would
	// either duplicate the live Job (same
	// owner/repo/pr/sha, no -r{N} yet) or race the
	// inflight pod's first POST. Both shapes are
	// worse than a 409, so we reject at the boundary.
	if prior.Status != store.StatusSucceeded && prior.Status != store.StatusFailed {
		return "", fmt.Errorf("webhook: rerun: prior status %q is not terminal", prior.Status)
	}
	// BOOP-294: a rerun is the same tenant's review of the same PR, so
	// it must carry the tenant's BYOK key — the tenant's current stored
	// key, so a rotation between the original run and the rerun applies
	// to the rerun. Resolve it BEFORE the run-row write, mirroring
	// submitJobCore: a stored key the KMS cannot decrypt refuses the
	// rerun (the API answers 5xx; the operator retries) rather than
	// silently downgrading the Job to the platform key.
	//
	// A run with no tenant_id — a legacy row, or the verified-tenant
	// lookup's documented fail-open (rows land unattributed when the
	// lookup errors) — resolves no key and keeps the platform key; the
	// branch below surfaces when that downgrade is real.
	var byokKey string
	var providerBundle TenantProviderBundle
	if prior.TenantID != "" {
		var err error
		providerBundle, byokKey, err = h.resolveReviewCredentials(ctx, prior.TenantID)
		if err != nil {
			return "", fmt.Errorf("tenant provider for rerun: %w", err)
		}
	} else if prior.InstallationID != 0 {
		// BOOP-294 review O1: an empty tenant_id covers more than legacy
		// rows, and the row shape cannot tell the two apart. When the
		// owning tenant stores a BYOK key, the rerun about to spend the
		// platform's tokens is surfaced here. Advisory only: whether
		// such a rerun should resolve the tenant and spend its key is a
		// product decision left to the maintainer, not settled in this
		// diff. Silent when the installation maps to no tenant (a
		// genuinely legacy row); a decrypt failure is not silent —
		// TenantOpenRouterKey Warn-logs it. A store failure is neither
		// of those (BOOP-294 re-review 3 F2): it is not "no tenant", so
		// the advisory says it could not run instead of collapsing the
		// error into silence.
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
	// retry with count+1 when the store's UNIQUE
	// constraint fires; the bounded loop caps the
	// "stuck" surface if the race is somehow hotter
	// than the design assumes.
	const maxRerunAttempts = 8
	var newName string
	for attempt := 0; attempt < maxRerunAttempts; attempt++ {
		// BOOP-522: the attempt is the count of the runs already
		// recorded for this coordinate.
		count, err := h.store.CountRunsForCoordinate(ctx, prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber, store.FacetOrDefault(prior.Facet))
		if err != nil {
			return "", fmt.Errorf("count reruns: %w", err)
		}
		newName = store.BuildJobName(store.JobIdentity{
			TenantID: prior.TenantID,
			Facet:    store.FacetOrDefault(prior.Facet),
			Owner:    prior.Owner,
			Repo:     prior.Repo,
			Anchor:   strconv.Itoa(prior.PRNumber),
			SHA:      prior.CommitSHA,
			Attempt:  count,
		})
		_, err = h.store.CreateRerun(ctx, store.Run{
			ID:             newName,
			Owner:          prior.Owner,
			Repo:           prior.Repo,
			PRNumber:       prior.PRNumber,
			CommitSHA:      prior.CommitSHA,
			BaseRef:        prior.BaseRef,
			ReviewNumber:   prior.ReviewNumber + 1,
			Reason:         "rerun: " + reason,
			InstallationID: prior.InstallationID,
			TenantID:       prior.TenantID,
			Status:         store.StatusPending,
			StartedAt:      time.Now().UTC(),
			ParentRunID:    prior.ID,
			// BOOP-522: the re-run records the facet it ran under
			// and the attempt it took.
			Facet:   store.FacetOrDefault(prior.Facet),
			Attempt: count,
		}, prior.ID)
		if err == nil {
			break
		}
		if errors.Is(err, store.ErrDuplicateRerunName) {
			h.logger.Info("rerun name collision, retrying", "prior", prior.ID, "attempt", attempt+1, "name", newName)
			continue
		}
		return "", fmt.Errorf("create rerun: %w", err)
	}
	// BOOP-370 / BOOP-368: a retrigger's new run inherits the prior
	// run's passed list, so the stages before the retrigger point
	// stay passed and the cascade has something to cascade from.
	//
	// Only a retrigger inherits. A re-run with no stage is a fresh
	// review, and a fresh review must not carry the prior run's
	// passed list: the runner reads the new run's own state on
	// start, finds a stage a prior run passed, and refuses to
	// review — the re-run would post a failure instead of a review.
	//
	// The copy is fatal. A re-run with no inherited state still
	// runs, but it runs every stage — so an operator who asked for
	// a narrow re-run would silently pay for a full review, and
	// the runner cannot tell an empty copy from "nothing to
	// inherit". Failing the request says so, and the operator can
	// try again.
	if target.Stage != "" {
		copied, err := h.store.CopyRunStageState(ctx, prior.ID, newName)
		if err != nil {
			h.logger.Error("rerun stage state copy", "prior", prior.ID, "new", newName, "err", err)
			return "", fmt.Errorf("copy rerun stage state: %w", err)
		}
		if copied > 0 {
			h.logger.Info("rerun stage state copied", "prior", prior.ID, "new", newName, "stages", copied)
		}
	}
	// Resolve the image fresh from the boop-config
	// ConfigMap so the rerun picks up the same
	// digest-sync updates the original submit path
	// already does. A failure here falls back to the
	// env-var snapshot (same as submitJob).
	image, _ := h.resolveJobImageForSubmit(ctx)
	// Resolve the tenant's inline config so a rerun behaves like
	// the original review: skills, custom skills, models, persona,
	// feature flags, and the per-PR-type pools. The rerun path had
	// omitted all of these, so a rerun silently reverted to the
	// static defaults — the same class as the PR #135
	// OPENROUTER_MODEL omission (review follow-up). An empty
	// tenant_id (a legacy run) skips the tenant-scoped resolvers.
	inline := h.resolveTenantConfigInline(ctx, prior.TenantID)
	prTypeExpertsJSON := h.resolvePRTypeExpertsJSON(ctx)
	// Resolve flags in the ORIGINAL review's cohort, not bucket 0: the
	// rerun re-runs the same review, so instead of placing it inside
	// every rollout it uses the user who triggered the original run as
	// recorded on the PR row (BOOP-31). A missing PR row or a zero id
	// (legacy runs) falls back to bucket 0 — the pre-existing behavior.
	triggeredBy := int64(0)
	if pr, err := h.store.GetPR(ctx, prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber); err == nil && pr.TriggeredByUserID != 0 {
		triggeredBy = pr.TriggeredByUserID
	}
	featureFlagsJSON := h.resolveFeatureFlagsForSubmit(ctx, prior.TenantID, prior.Owner, prior.Repo, triggeredBy)
	// BOOP-538: the runner profile. A rerun runs the same profile as
	// the review it re-runs.
	profile, perr := h.resolveProfile(ctx, store.ProfileReview)
	if perr != nil {
		return "", perr
	}
	job, err := buildJob(templateVars{
		Owner:             prior.Owner,
		Repo:              prior.Repo,
		Number:            fmt.Sprintf("%d", prior.PRNumber),
		SHA:               prior.CommitSHA,
		SHA7:              store.ShortSHA(prior.CommitSHA),
		BaseRef:           prior.BaseRef,
		PreviousHeadSHA:   "", // reruns do not chain; the prior's previous head SHA is irrelevant
		Image:             image,
		StatusCommentID:   "", // reruns do not get the original's status comment
		ReactionCommentID: "",
		ReviewNumber:      fmt.Sprintf("%d", prior.ReviewNumber+1),
		InstallationID:    fmt.Sprintf("%d", prior.InstallationID),
		BotLogin:          h.cfg.BotLogin,
		JobName:           newName,
		// BOOP-538: the resolved profile.
		Profile: profile,
		// BOOP-566 / BOOP-567: the isolation. The rerun path
		// builds its own Job spec, so without these the rerun
		// would run under the cluster's default runtime on any
		// node even while the isolation flag is on: a rerun
		// would quietly drop the sandbox the original review
		// ran under.
		RuntimeClass: h.cfg.Isolation.RuntimeClass,
		NodeSelector: h.cfg.Isolation.NodeSelector,
		// BOOP-368 / BOOP-369: the retrigger. The runner owns
		// the stage vocabulary, so the receiver passes the name
		// through untouched; an empty stage means "resume" and the
		// runner continues from where the prior run stopped.
		RetriggerScope: target.Scope,
		RetriggerStage: target.Stage,
		// Re-runs reuse the receiver's configured provider.
		LLMProvider: h.cfg.LLMProvider,
		// QUB-106: forward the receiver's OPENROUTER_MODEL
		// to the rerun Job. The runner reads it as
		// ctx.openrouterModel and calls the OpenRouter SDK
		// with it. Without this, the jobbuilder sets
		// OPENROUTER_MODEL="" and the runner's expert
		// dispatch throws `callOpenRouter: 'model' is
		// required` (openrouter.mjs:182). The main
		// submit path in handler.go already does this;
		// the rerun path missed it in PR #135 and
		// every rerun requeue has been silently
		// broken since.
		OpenRouterModel: h.cfg.OpenRouterModel,
		// BOOP-309: the diff-size routing table. The rerun
		// path builds its own Job spec, so without this the
		// table would be missing from every rerun and the
		// `diff_size_routing` flag would route nothing.
		ModelRoutingJSON: h.cfg.ModelRoutingJSON,
		// BOOP-329: the deepest review depth the tenant's plan
		// buys. Without it the rerun Job carries an empty
		// BOOP_REVIEW_MAX_DEPTH, and the runner reads that as no
		// cap: a Base-plan rerun could select apex and record
		// apex on the stats row.
		ReviewMaxDepth: h.reviewMaxDepthForTenant(ctx, prior.TenantID),
		// App identity forwarded onto the rerun Job so the
		// runner's sdk.ts can build the OpenRouter client
		// with the BoopPr HTTP-Referer / X-OpenRouter-Title /
		// X-OpenRouter-Categories headers. Without this, a rerun
		// would land the runner with OPENROUTER_HTTP_REFERER=""
		// (and friends) — the runner's buildAppIdentity drops
		// empties, so the rerun would still work, but the
		// OpenRouter-side attribution would silently revert
		// to anonymous.
		OpenRouterHTTPReferer:   h.cfg.OpenRouterHTTPReferer,
		OpenRouterAppTitle:      h.cfg.OpenRouterAppTitle,
		OpenRouterAppCategories: h.cfg.OpenRouterAppCategories,
		// Dashboard URL + per-Job token secret: same
		// shape as the original Job so the rerun's
		// telemetry lands in the same data layer. The
		// per-Job token is minted fresh for this Job.
		DashboardURL:   h.receiverServiceURL(),
		JobTokenSecret: h.cfg.JobTokenSecret,
		// BOOP-307: a rerun keeps the same CI-artifact source as
		// the original review.
		CIArtifactPath: h.cfg.CIArtifactPath,
		// QUB-110: parent-run id threaded into the
		// Job. The runner reads BOOP_PARENT_RUN_ID
		// when populating the prompt's PRIOR_RUN_CONTEXT
		// block; today's runner ignores the env var
		// (the prompt-block PR is a follow-up).
		TriggeredBy: "",
		// Tenant inline config (review follow-up): the rerun path
		// had omitted every one of these, silently reverting the
		// rerun to the static defaults.
		PersonaConfig:       inlinePersona(inline),
		PersonaAddendum:     inlinePersonaAddendum(inline),
		PersonaSlug:         inlinePersonaSlug(inline),
		SkillsJSON:          inlineSkillsJSON(inline),
		SkillQuota:          inlineSkillQuota(inline),
		SkillsTier:          inlineSkillsTier(inline),
		ModelsConfig:        inlineModels(inline),
		DefaultSkillSet:     inlineDefaultSkillSet(inline),
		CustomSkills:        inlineCustomSkills(inline),
		FeatureFlags:        featureFlagsJSON,
		PRTypeExperts:       prTypeExpertsJSON,
		RunnerImage:         inlineRunnerImage(inline),
		RunnerResources:     inlineRunnerResources(inline),
		TenantOpenRouterKey: byokKey,
		ProviderConfigJSON:  providerBundle.ConfigJSON,
		ProviderKey:         providerBundle.Key,
	}, h.cfg.TargetNamespace)
	if err != nil {
		return newName, fmt.Errorf("build rerun job: %w", err)
	}
	// Add the parent run id as a Job annotation
	// (visible to `kubectl describe`) and an env
	// var (visible to the runner). Both copies
	// make it easy to debug a "why is this Job
	// different?" question from either side.
	//
	// Also override the Job name to the rerun
	// convention ({original}-r{N}). Since BOOP-126
	// buildJob honors templateVars.JobName — for the
	// Job's metadata.name, its per-Job token, and
	// BOOP_JOB_NAME alike — these post-build patches
	// are belt-and-braces restatements of what
	// buildJob already did (they used to be the only
	// mechanism, which left the per-Job token minted
	// for the original name while BOOP_JOB_NAME said
	// -r{N}).
	if job.Spec.Template.ObjectMeta.Annotations == nil {
		job.Spec.Template.ObjectMeta.Annotations = map[string]string{}
	}
	job.Spec.Template.ObjectMeta.Annotations["boop/parent-run-id"] = prior.ID
	job.ObjectMeta.Name = newName
	for i, env := range job.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "BOOP_JOB_NAME" {
			job.Spec.Template.Spec.Containers[0].Env[i].Value = newName
		}
	}
	job.Spec.Template.Spec.Containers[0].Env = append(
		job.Spec.Template.Spec.Containers[0].Env,
		corev1.EnvVar{Name: "BOOP_PARENT_RUN_ID", Value: prior.ID},
	)
	created, err := h.createJob(ctx, job)
	if err != nil {
		return newName, fmt.Errorf("create rerun job: %w", err)
	}
	// BOOP-293: the tenant's key rides a per-Job Secret the Job mounts,
	// not the env block. The write-and-rollback contract (fresh-context
	// rollback included) is shared with the submit path — see
	// writeTenantKeySecretOrRollback.
	if providerBundle.ConfigJSON != "" {
		if err := h.writeTenantProviderSecretOrRollback(ctx, created, providerBundle.ConfigJSON, providerBundle.Key); err != nil {
			h.logger.Error("create tenant provider secret for rerun", "prior", prior.ID, "job", newName, "err", err)
			return newName, err
		}
	}
	if byokKey != "" {
		if err := h.writeTenantKeySecretOrRollback(ctx, created, byokKey); err != nil {
			h.logger.Error("create tenant key secret for rerun", "prior", prior.ID, "job", newName, "err", err)
			return newName, err
		}
	}
	h.logger.Info("rerun job created", "prior", prior.ID, "new", newName, "reason", reason)
	return newName, nil
}
