package webhook

// Runner-initiated durable workflow dispatch (BOOP-570 / #1080).
//
// Exposes POST /api/runs/{id}/dispatch so an authenticated runner
// executing inside a Kubernetes Job (such as a foreman or triage
// runner) can ask the receiver to durably start a downstream workflow
// for a subject (anchor_type, anchor_ref), facet/profile, and payload.
//
// Security & correctness invariants:
//   - Authenticated via the runner's per-Job HMAC token
//     (X-BOOP-Runner-Token) bound to the calling run's id; fails closed
//     with 401 on missing/invalid/expired/mismatched tokens.
//   - Authorization fails closed with 403 unless the calling run's
//     profile explicitly declares store.ToolWorkflowDispatch
//     ("workflow:dispatch") in profiles.enabled_tools.
//   - Tenant isolation: the dispatched workflow always inherits
//     TenantID and InstallationID from the authenticated calling run.
//     A profile with repository_scope="repo" cannot target another repo.
//   - Idempotent on deterministic workflow identity: retrying the same
//     dispatch request computes the same workflow_id and run_id and
//     returns 202 Accepted without starting a duplicate workflow.
//   - Every authenticated outcome (accepted, denied, failed) is
//     recorded in audit_events and structured logs.

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	dispatchMaxBodyBytes       = 1 << 16 // 64 KiB
	dispatchMaxAnchorRefLen    = 256
	dispatchMaxWorkflowNameLen = 64
	dispatchMaxIdempotencyLen  = 128
)

var dispatchWorkflowTokenPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// DispatchIntent is the resolved, tenant-scoped request enqueued on the
// durable orchestrator's dispatch queue (BOOP-570).
type DispatchIntent struct {
	// CallerRunID is the authenticated run that requested this dispatch.
	CallerRunID string `json:"caller_run_id"`
	// CallerWorkflowID is the caller's DBOS workflow id, if any.
	CallerWorkflowID string `json:"caller_workflow_id,omitempty"`
	// CallerProfile is the profile/facet of the calling run.
	CallerProfile string `json:"caller_profile"`
	// TenantID and InstallationID are inherited from the calling run.
	TenantID       string `json:"tenant_id"`
	InstallationID int64  `json:"installation_id,omitempty"`
	// Owner and Repo are the target repository coordinates.
	Owner string `json:"owner"`
	Repo  string `json:"repo"`
	// AnchorType and AnchorRef identify the subject (pr, ticket, branch, repo).
	AnchorType string `json:"anchor_type"`
	AnchorRef  string `json:"anchor_ref"`
	// Facet is the target runner profile / facet.
	Facet string `json:"facet"`
	// Workflow is the target workflow definition id (defaults to Facet).
	Workflow string `json:"workflow"`
	// HeadSHA and BaseRef carry optional git coordinates for the target.
	HeadSHA string `json:"head_sha,omitempty"`
	BaseRef string `json:"base_ref,omitempty"`
	// IdempotencyKey optionally disambiguates intentional repeat dispatches
	// for the same subject and facet.
	IdempotencyKey string `json:"idempotency_key,omitempty"`
	// Payload is arbitrary structured JSON forwarded to the workflow.
	Payload map[string]any `json:"payload,omitempty"`
}

// RunID returns the deterministic run id for this dispatch intent,
// built with the same BOOP-522 / BOOP-559 JobIdentity contract the rest
// of the platform uses.
func (d DispatchIntent) RunID() string {
	return store.BuildJobName(store.JobIdentity{
		TenantID:   d.TenantID,
		Facet:      store.FacetOrDefault(d.Facet),
		Owner:      d.Owner,
		Repo:       d.Repo,
		AnchorType: d.AnchorType,
		AnchorRef:  d.AnchorRef,
		SHA:        d.identitySHA(),
		Attempt:    d.attempt(),
	})
}

// identitySHA returns the SHA token the run identity hashes. For a
// keyed dispatch it is derived deterministically from the idempotency
// key alone (round-1 F3, round-2 F1): re-executing the same keyed
// dispatch converges on the same run id even when the live head read
// it carries differs between executions, so a retry can never stand
// up a second coder Job beside the first. The coding executor stamps
// this same token as the Job's head SHA; coder slices do not check
// out by it (their checkout is provisioned before the mode runs), so
// the synthetic token never reaches a clone. Unkeyed dispatches keep
// the live head SHA — the legacy identity, unchanged.
func (d DispatchIntent) identitySHA() string {
	if strings.TrimSpace(d.IdempotencyKey) == "" {
		return d.HeadSHA
	}
	sum := sha256.Sum256([]byte(d.IdempotencyKey))
	return hex.EncodeToString(sum[:])
}

// attempt derives the run attempt number from the idempotency key
// (BOOP-574, #1084 F3): a dispatch that carries a per-round
// idempotency key must name a NEW run, never the failed run it
// retries, or the submit path deduplicates it away and no coder ever
// runs. The derivation is deterministic — the same key yields the
// same attempt (and therefore the same run id, so a retried dispatch
// request still converges) — and never 0, so keyed dispatches never
// enter the attempt-0 rerun-counting path. An empty key keeps the
// historical attempt 0.
func (d DispatchIntent) attempt() int {
	if strings.TrimSpace(d.IdempotencyKey) == "" {
		return 0
	}
	sum := sha256.Sum256([]byte(d.IdempotencyKey))
	return 1 + int(binary.BigEndian.Uint32(sum[:4])%2_000_000_000)
}

// WorkflowID returns the deterministic DBOS workflow id for this
// dispatch intent. Two identical dispatch requests always produce the
// same workflow id so DBOS deduplicates retries without starting a
// second workflow.
func (d DispatchIntent) WorkflowID() string {
	facet := store.FacetOrDefault(d.Facet)
	wf := d.Workflow
	if wf == "" {
		wf = facet
	}
	runID := d.RunID()
	if wf == facet && d.IdempotencyKey == "" {
		return "dispatch:" + runID
	}
	parts := []string{
		d.TenantID,
		wf,
		facet,
		strings.ToLower(d.Owner),
		strings.ToLower(d.Repo),
		d.AnchorType,
		d.AnchorRef,
		store.ShortSHA(d.identitySHA()),
		d.IdempotencyKey,
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "|")))
	return "dispatch:" + runID + ":" + hex.EncodeToString(sum[:])[:12]
}

// DispatchSubmission is the checkpointed output of a dispatch
// workflow's step 1: the downstream run the step stood up (or named,
// for the acceptance-only default).
type DispatchSubmission struct {
	RunID string `json:"run_id"`
}

// DispatchExecutor runs step 1 of a dispatched workflow: launching the
// downstream Job or handing off to a specialized runner (BOOP-574
// wires coding and coding-foreman here). The workflow package's
// DispatchRunner consumes it; a nil executor keeps the acceptance-only
// default.
type DispatchExecutor interface {
	ExecuteDispatch(ctx context.Context, intent DispatchIntent) (DispatchSubmission, error)
}

// WorkflowDispatcher enqueues a resolved DispatchIntent on the durable
// orchestrator's dispatch queue (BOOP-570).
//
// *workflow.Orchestrator satisfies it; unit tests inject a recording
// fake. It is nil when BOOP_ORCHESTRATOR_DBOS is off.
type WorkflowDispatcher interface {
	EnqueueDispatch(ctx context.Context, intent DispatchIntent) (string, error)
}

// SetWorkflowDispatcher attaches the durable orchestrator's runner
// dispatch edge to the handler (BOOP-570). Called once at boot from
// cmd/receiver/main.go after attachOrchestrator succeeds, before the
// HTTP server starts.
func (h *Handler) SetWorkflowDispatcher(d WorkflowDispatcher) {
	h.workflowDispatcher = d
}

// dispatchStore is the narrow store slice DispatchWorkflow reads and
// audits against. *store.Store satisfies it directly; unit tests inject
// an in-memory fake via Handler.dispatchStoreOverride.
type dispatchStore interface {
	GetRun(ctx context.Context, id string) (store.Run, error)
	GetProfile(ctx context.Context, name string) (store.Profile, error)
	RecordAuditEvent(ctx context.Context, ev store.AuditEvent) (store.AuditEvent, error)
	// PlanCostState backs the dispatch-time coding cost-cap check
	// (BOOP-573, #1083): recorded coding cost and cap for a plan.
	PlanCostState(ctx context.Context, tenantID, planID string) (recorded float64, capUSD *float64, found bool, err error)
	// PlanApprovalState backs the dispatch-time approval check
	// (BOOP-574, #1084): the plan's lifecycle status for this tenant.
	PlanApprovalState(ctx context.Context, tenantID, planID string) (status string, found bool, err error)
}

func (h *Handler) dispatchStore() dispatchStore {
	if h.dispatchStoreOverride != nil {
		return h.dispatchStoreOverride
	}
	if h.store == nil {
		return nil
	}
	return h.store
}

// dispatchRequest is the JSON body of POST /api/runs/{id}/dispatch.
type dispatchRequest struct {
	AnchorType     string         `json:"anchor_type"`
	AnchorRef      string         `json:"anchor_ref"`
	Facet          string         `json:"facet,omitempty"`
	Profile        string         `json:"profile,omitempty"`
	Workflow       string         `json:"workflow,omitempty"`
	Owner          string         `json:"owner,omitempty"`
	Repo           string         `json:"repo,omitempty"`
	HeadSHA        string         `json:"head_sha,omitempty"`
	BaseRef        string         `json:"base_ref,omitempty"`
	IdempotencyKey string         `json:"idempotency_key,omitempty"`
	Payload        map[string]any `json:"payload,omitempty"`
}

// dispatchResponse is the 202 Accepted body of POST /api/runs/{id}/dispatch.
type dispatchResponse struct {
	WorkflowID string `json:"workflow_id"`
	RunID      string `json:"run_id"`
	Status     string `json:"status"`
}

// dispatchErrorResponse is the structured JSON error body returned on
// dispatch refusal or failure.
type dispatchErrorResponse struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Field   string `json:"field,omitempty"`
}

func writeDispatchError(w http.ResponseWriter, status int, code, field, message string) {
	writeJSON(w, status, dispatchErrorResponse{
		Code:    code,
		Message: message,
		Field:   field,
	})
}

func (h *Handler) recordWorkflowDispatchAudit(ctx context.Context, ds dispatchStore, action, callerRunID, targetID string, details map[string]any) {
	if ds == nil {
		return
	}
	if _, err := ds.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   action,
		Actor:    "runner:" + callerRunID,
		TargetID: targetID,
		Details:  store.MarshalDetails(details),
	}); err != nil {
		h.logger.Warn("workflow dispatch: record audit event failed",
			"action", action, "caller_run", callerRunID, "target", targetID, "err", err)
	}
}

// DispatchWorkflow handles POST /api/runs/{id}/dispatch (BOOP-570).
//
// An authenticated runner holding workflow:dispatch scope on its
// profile asks the receiver to durably start a downstream workflow.
// Returns 202 Accepted with deterministic workflow_id and run_id.
// isCodingDispatch reports whether a dispatch intent targets the
// coding profile (BOOP-573, #1083). Both names are matched
// deliberately: buildDispatchIntent defaults the workflow name to the
// facet when the caller omits it, so the two usually coincide — but a
// caller may name the workflow explicitly while sending a different
// (or no) facet, and either spelling must land under the coding
// cost cap.
func isCodingDispatch(intent DispatchIntent) bool {
	return intent.Facet == store.ProfileCoding || intent.Workflow == store.ProfileCoding
}

func (h *Handler) DispatchWorkflow(w http.ResponseWriter, r *http.Request) {
	ds := h.dispatchStore()
	if ds == nil {
		writeDispatchError(w, http.StatusServiceUnavailable, "data_layer_disabled", "", "data layer disabled")
		return
	}
	id := r.PathValue("id")
	if id == "" {
		writeDispatchError(w, http.StatusBadRequest, "invalid_request", "id", "missing run id")
		return
	}
	// Per-Job HMAC token gate (BOOP-13). Fails closed before reading
	// the database or revealing orchestrator state.
	if !h.checkJobToken(r, id) {
		h.logger.Warn("workflow dispatch unauthorized", "run", id)
		writeDispatchError(w, http.StatusUnauthorized, "unauthorized", "", "missing or invalid X-BOOP-Runner-Token")
		return
	}

	ctx := r.Context()
	callerRun, err := ds.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("workflow dispatch: calling run not found", "run", id)
			writeDispatchError(w, http.StatusNotFound, "run_not_found", "id", "calling run not found")
			return
		}
		h.logger.Warn("workflow dispatch: load calling run failed", "run", id, "err", err)
		writeDispatchError(w, http.StatusInternalServerError, "store_error", "", "failed to load calling run")
		return
	}

	callerFacet := store.FacetOrDefault(callerRun.Facet)
	callerProfile, err := ds.GetProfile(ctx, callerFacet)
	if err != nil {
		if errors.Is(err, store.ErrUnknownProfile) {
			h.logger.Warn("workflow dispatch denied: unknown calling profile",
				"run", id, "tenant", callerRun.TenantID, "profile", callerFacet)
			h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
				"caller_run_id":  id,
				"tenant_id":      callerRun.TenantID,
				"caller_profile": callerFacet,
				"status_code":    http.StatusForbidden,
				"code":           "dispatch_scope_required",
				"error":          "calling profile is unknown and does not hold workflow:dispatch scope",
			})
			writeDispatchError(w, http.StatusForbidden, "dispatch_scope_required", "", "calling profile does not hold workflow:dispatch scope")
			return
		}
		h.logger.Warn("workflow dispatch: load calling profile failed",
			"run", id, "profile", callerFacet, "err", err)
		writeDispatchError(w, http.StatusInternalServerError, "store_error", "", "failed to load calling profile")
		return
	}

	if !callerProfile.HasDispatchScope() {
		h.logger.Warn("workflow dispatch denied: profile lacks workflow:dispatch scope",
			"run", id, "tenant", callerRun.TenantID, "profile", callerProfile.Name)
		h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
			"caller_run_id":  id,
			"tenant_id":      callerRun.TenantID,
			"caller_profile": callerProfile.Name,
			"status_code":    http.StatusForbidden,
			"code":           "dispatch_scope_required",
			"error":          "calling profile does not hold workflow:dispatch scope",
		})
		writeDispatchError(w, http.StatusForbidden, "dispatch_scope_required", "", "calling profile does not hold workflow:dispatch scope")
		return
	}

	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, dispatchMaxBodyBytes))
	dec.DisallowUnknownFields()
	var body dispatchRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			h.logger.Warn("workflow dispatch failed: body too large", "run", id, "tenant", callerRun.TenantID)
			h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.failed", id, id, map[string]any{
				"caller_run_id": id,
				"tenant_id":     callerRun.TenantID,
				"status_code":   http.StatusRequestEntityTooLarge,
				"code":          "payload_too_large",
				"error":         "request body exceeds 64 KiB",
			})
			writeDispatchError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "", "request body exceeds 64 KiB")
			return
		}
		h.logger.Warn("workflow dispatch failed: bad json", "run", id, "tenant", callerRun.TenantID, "err", err)
		h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.failed", id, id, map[string]any{
			"caller_run_id": id,
			"tenant_id":     callerRun.TenantID,
			"status_code":   http.StatusBadRequest,
			"code":          "invalid_json",
			"error":         err.Error(),
		})
		writeDispatchError(w, http.StatusBadRequest, "invalid_json", "", "malformed JSON request body")
		return
	}

	intent, field, code, status, validationMsg := buildDispatchIntent(callerRun, callerProfile, body)
	if status != 0 {
		action := "workflow.dispatch.failed"
		if status == http.StatusForbidden {
			action = "workflow.dispatch.denied"
		}
		h.logger.Warn("workflow dispatch rejected",
			"run", id, "tenant", callerRun.TenantID, "status", status, "code", code, "field", field, "reason", validationMsg)
		h.recordWorkflowDispatchAudit(ctx, ds, action, id, id, map[string]any{
			"caller_run_id": id,
			"tenant_id":     callerRun.TenantID,
			"anchor_type":   strings.TrimSpace(body.AnchorType),
			"anchor_ref":    strings.TrimSpace(body.AnchorRef),
			"facet":         strings.TrimSpace(body.Facet),
			"status_code":   status,
			"code":          code,
			"field":         field,
			"error":         validationMsg,
		})
		writeDispatchError(w, status, code, field, validationMsg)
		return
	}

	// BOOP-573 (#1083): dispatch-time coding cost cap. A coding
	// dispatch whose payload names a plan is refused once the plan's
	// recorded coding cost reaches the plan's own cap, and refused
	// outright when the named plan does not exist for this tenant:
	// dispatching uncapped would spend against a plan that can never
	// record the cost. An unset cap (or no plan_id in the payload) is
	// record-only and never refuses.
	if isCodingDispatch(intent) {
		if planID, ok := intent.Payload["plan_id"].(string); ok && strings.TrimSpace(planID) != "" {
			recorded, capUSD, found, costErr := ds.PlanCostState(ctx, intent.TenantID, strings.TrimSpace(planID))
			if costErr != nil {
				h.logger.Warn("workflow dispatch: plan cost lookup failed", "run", id, "tenant", callerRun.TenantID, "plan", planID, "err", costErr)
				writeDispatchError(w, http.StatusInternalServerError, "store_error", "", "failed to load plan cost state")
				return
			}
			if !found {
				h.logger.Warn("workflow dispatch denied: coding dispatch names an unknown plan",
					"run", id, "tenant", callerRun.TenantID, "plan", planID)
				h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
					"caller_run_id": id,
					"tenant_id":     callerRun.TenantID,
					"anchor_type":   intent.AnchorType,
					"anchor_ref":    intent.AnchorRef,
					"facet":         intent.Facet,
					"workflow":      intent.Workflow,
					"plan_id":       strings.TrimSpace(planID),
					"status_code":   http.StatusNotFound,
					"code":          "plan_not_found",
					"error":         "plan not found",
				})
				writeDispatchError(w, http.StatusNotFound, "plan_not_found", "payload.plan_id", "plan not found")
				return
			}
			// BOOP-574 (#1084): the tenant approval gate. A coding
			// dispatch against a plan proceeds only once the tenant
			// has approved the grouped plan (trust envelope
			// decision 3); a halted plan (decision 2) never dispatches
			// again. Both refusals are fail-closed and audited like
			// the cost-cap refusal below.
			planStatus, _, approvalErr := ds.PlanApprovalState(ctx, intent.TenantID, strings.TrimSpace(planID))
			if approvalErr != nil {
				h.logger.Warn("workflow dispatch: plan approval lookup failed", "run", id, "tenant", callerRun.TenantID, "plan", planID, "err", approvalErr)
				writeDispatchError(w, http.StatusInternalServerError, "store_error", "", "failed to load plan approval state")
				return
			}
			if planStatus == string(store.PlanStatusHalted) {
				h.logger.Warn("workflow dispatch denied: plan is halted",
					"run", id, "tenant", callerRun.TenantID, "plan", planID)
				h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
					"caller_run_id": id,
					"tenant_id":     callerRun.TenantID,
					"anchor_type":   intent.AnchorType,
					"anchor_ref":    intent.AnchorRef,
					"facet":         intent.Facet,
					"workflow":      intent.Workflow,
					"plan_id":       strings.TrimSpace(planID),
					"plan_status":   planStatus,
					"status_code":   http.StatusForbidden,
					"code":          "plan_halted",
					"error":         "plan is halted",
				})
				writeDispatchError(w, http.StatusForbidden, "plan_halted", "payload.plan_id", "plan is halted")
				return
			}
			if planStatus != string(store.PlanStatusApproved) && planStatus != string(store.PlanStatusInFlight) {
				h.logger.Warn("workflow dispatch denied: plan is not approved",
					"run", id, "tenant", callerRun.TenantID, "plan", planID, "plan_status", planStatus)
				h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
					"caller_run_id": id,
					"tenant_id":     callerRun.TenantID,
					"anchor_type":   intent.AnchorType,
					"anchor_ref":    intent.AnchorRef,
					"facet":         intent.Facet,
					"workflow":      intent.Workflow,
					"plan_id":       strings.TrimSpace(planID),
					"plan_status":   planStatus,
					"status_code":   http.StatusForbidden,
					"code":          "plan_not_approved",
					"error":         "plan is not approved",
				})
				writeDispatchError(w, http.StatusForbidden, "plan_not_approved", "payload.plan_id", "plan is not approved")
				return
			}
			if capUSD != nil && recorded >= *capUSD {
				h.logger.Warn("workflow dispatch denied: plan coding cost cap reached",
					"run", id, "tenant", callerRun.TenantID, "plan", planID, "recorded_cost_usd", recorded, "cost_cap_usd", *capUSD)
				h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.denied", id, id, map[string]any{
					"caller_run_id":     id,
					"tenant_id":         callerRun.TenantID,
					"anchor_type":       intent.AnchorType,
					"anchor_ref":        intent.AnchorRef,
					"facet":             intent.Facet,
					"workflow":          intent.Workflow,
					"plan_id":           strings.TrimSpace(planID),
					"recorded_cost_usd": recorded,
					"cost_cap_usd":      *capUSD,
					"status_code":       http.StatusForbidden,
					"code":              "cost_cap_exceeded",
					"error":             "plan coding cost cap reached",
				})
				writeDispatchError(w, http.StatusForbidden, "cost_cap_exceeded", "payload.plan_id", "plan coding cost cap reached")
				return
			}
		}
	}

	if h.workflowDispatcher == nil {
		h.logger.Warn("workflow dispatch failed: orchestrator unavailable",
			"run", id, "tenant", callerRun.TenantID, "anchor_type", intent.AnchorType, "anchor_ref", intent.AnchorRef, "facet", intent.Facet)
		h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.failed", id, id, map[string]any{
			"caller_run_id": id,
			"tenant_id":     callerRun.TenantID,
			"anchor_type":   intent.AnchorType,
			"anchor_ref":    intent.AnchorRef,
			"facet":         intent.Facet,
			"workflow":      intent.Workflow,
			"status_code":   http.StatusServiceUnavailable,
			"code":          "orchestrator_unavailable",
			"error":         "durable workflow orchestrator is not configured",
		})
		writeDispatchError(w, http.StatusServiceUnavailable, "orchestrator_unavailable", "", "durable workflow orchestrator is not configured")
		return
	}

	runID := intent.RunID()
	workflowID := intent.WorkflowID()

	enqueuedID, err := h.workflowDispatcher.EnqueueDispatch(ctx, intent)
	if err != nil {
		h.logger.Error("workflow dispatch failed: enqueue error",
			"run", id, "tenant", callerRun.TenantID, "workflow_id", workflowID, "target_run", runID, "err", err)
		h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.failed", id, workflowID, map[string]any{
			"caller_run_id": id,
			"tenant_id":     callerRun.TenantID,
			"anchor_type":   intent.AnchorType,
			"anchor_ref":    intent.AnchorRef,
			"facet":         intent.Facet,
			"workflow":      intent.Workflow,
			"workflow_id":   workflowID,
			"run_id":        runID,
			"status_code":   http.StatusInternalServerError,
			"code":          "enqueue_failed",
			"error":         err.Error(),
		})
		writeDispatchError(w, http.StatusInternalServerError, "enqueue_failed", "", "failed to enqueue downstream workflow")
		return
	}
	if enqueuedID != "" {
		workflowID = enqueuedID
	}

	h.recordWorkflowDispatchAudit(ctx, ds, "workflow.dispatch.accepted", id, workflowID, map[string]any{
		"caller_run_id": id,
		"tenant_id":     callerRun.TenantID,
		"owner":         intent.Owner,
		"repo":          intent.Repo,
		"anchor_type":   intent.AnchorType,
		"anchor_ref":    intent.AnchorRef,
		"facet":         intent.Facet,
		"workflow":      intent.Workflow,
		"workflow_id":   workflowID,
		"run_id":        runID,
		"status_code":   http.StatusAccepted,
	})
	h.logger.Info("workflow dispatch accepted",
		"caller_run", id,
		"tenant", callerRun.TenantID,
		"owner", intent.Owner,
		"repo", intent.Repo,
		"anchor_type", intent.AnchorType,
		"anchor_ref", intent.AnchorRef,
		"facet", intent.Facet,
		"workflow", intent.Workflow,
		"workflow_id", workflowID,
		"run_id", runID,
	)

	writeJSON(w, http.StatusAccepted, dispatchResponse{
		WorkflowID: workflowID,
		RunID:      runID,
		Status:     "accepted",
	})
}

func buildDispatchIntent(callerRun store.Run, callerProfile store.Profile, body dispatchRequest) (DispatchIntent, string, string, int, string) {
	anchorType := strings.TrimSpace(body.AnchorType)
	if anchorType == "" {
		return DispatchIntent{}, "anchor_type", "invalid_request", http.StatusBadRequest, "anchor_type is required (pr, ticket, branch, or repo)"
	}
	if !store.ValidAnchorType(anchorType) {
		return DispatchIntent{}, "anchor_type", "invalid_request", http.StatusBadRequest, fmt.Sprintf("invalid anchor_type %q (want pr, ticket, branch, or repo)", anchorType)
	}

	anchorRef := strings.TrimSpace(body.AnchorRef)
	if anchorRef == "" {
		return DispatchIntent{}, "anchor_ref", "invalid_request", http.StatusBadRequest, "anchor_ref is required"
	}
	if len(anchorRef) > dispatchMaxAnchorRefLen {
		return DispatchIntent{}, "anchor_ref", "invalid_request", http.StatusBadRequest, fmt.Sprintf("anchor_ref exceeds %d characters", dispatchMaxAnchorRefLen)
	}

	facet := strings.TrimSpace(body.Facet)
	profile := strings.TrimSpace(body.Profile)
	if facet == "" {
		facet = profile
	} else if profile != "" && profile != facet {
		return DispatchIntent{}, "facet", "invalid_request", http.StatusBadRequest, "facet and profile must match when both are provided"
	}
	if facet == "" {
		return DispatchIntent{}, "facet", "invalid_request", http.StatusBadRequest, "facet is required"
	}
	if !store.ValidFacet(facet) {
		return DispatchIntent{}, "facet", "invalid_request", http.StatusBadRequest, fmt.Sprintf("unknown facet %q", facet)
	}

	wfName := strings.TrimSpace(body.Workflow)
	if wfName == "" {
		wfName = facet
	} else if len(wfName) > dispatchMaxWorkflowNameLen || !dispatchWorkflowTokenPattern.MatchString(wfName) {
		return DispatchIntent{}, "workflow", "invalid_request", http.StatusBadRequest, "workflow must be a lowercase alphanumeric/hyphen token"
	}

	owner := strings.TrimSpace(body.Owner)
	repo := strings.TrimSpace(body.Repo)
	if (owner == "") != (repo == "") {
		return DispatchIntent{}, "owner", "invalid_request", http.StatusBadRequest, "owner and repo must be provided together"
	}
	if owner == "" {
		owner = callerRun.Owner
		repo = callerRun.Repo
	} else if callerProfile.RepositoryScope == "repo" &&
		(!strings.EqualFold(owner, callerRun.Owner) || !strings.EqualFold(repo, callerRun.Repo)) {
		return DispatchIntent{}, "repo", "repo_scope_exceeded", http.StatusForbidden, "calling profile is scoped to its own repository"
	}

	idempotencyKey := strings.TrimSpace(body.IdempotencyKey)
	// Round-1 F2: a present-but-blank key must not silently degrade
	// to the legacy attempt-0 identity and dedupe onto a failed run.
	if body.IdempotencyKey != "" && idempotencyKey == "" {
		return DispatchIntent{}, "idempotency_key", "invalid_request", http.StatusBadRequest, "idempotency_key must not be blank"
	}
	if len(idempotencyKey) > dispatchMaxIdempotencyLen {
		return DispatchIntent{}, "idempotency_key", "invalid_request", http.StatusBadRequest, fmt.Sprintf("idempotency_key exceeds %d characters", dispatchMaxIdempotencyLen)
	}

	headSHA := strings.TrimSpace(body.HeadSHA)
	if headSHA == "" {
		headSHA = callerRun.CommitSHA
	}
	baseRef := strings.TrimSpace(body.BaseRef)
	if baseRef == "" {
		baseRef = callerRun.BaseRef
	}

	return DispatchIntent{
		CallerRunID:      callerRun.ID,
		CallerWorkflowID: callerRun.WorkflowID,
		CallerProfile:    callerProfile.Name,
		TenantID:         callerRun.TenantID,
		InstallationID:   callerRun.InstallationID,
		Owner:            owner,
		Repo:             repo,
		AnchorType:       anchorType,
		AnchorRef:        anchorRef,
		Facet:            facet,
		Workflow:         wfName,
		HeadSHA:          headSHA,
		BaseRef:          baseRef,
		IdempotencyKey:   idempotencyKey,
		Payload:          body.Payload,
	}, "", "", 0, ""
}
