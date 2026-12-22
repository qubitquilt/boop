package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminRunLifecycle serves GET /api/admin/runs/{id}/lifecycle.
// Returns chronological lifecycle waypoints with per-waypoint diagnostic
// payloads for platform admins.
func (h *Handler) AdminRunLifecycle(w http.ResponseWriter, r *http.Request) {
	h.runLifecycle(w, r, r.PathValue("id"), "")
}

// TenantRunLifecycle serves GET /api/tenants/{id}/runs/{runID}/lifecycle.
// Enforces tenant membership ownership (404 on unknown or cross-tenant runs)
// and omits admin diagnostic payloads.
func (h *Handler) TenantRunLifecycle(w http.ResponseWriter, r *http.Request) {
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	h.runLifecycle(w, r, r.PathValue("runID"), tenantID)
}

func (h *Handler) runLifecycle(w http.ResponseWriter, r *http.Request, runID, tenantID string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	if runID == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if tenantID != "" {
		if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
			h.runLifecycleReadError(w, runID, err)
			return
		}
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		h.runLifecycleReadError(w, runID, err)
		return
	}
	stages, err := h.store.ListRunStages(ctx, runID)
	if err != nil {
		h.runLifecycleReadError(w, runID, err)
		return
	}
	ev, err := h.store.FindLatestWebhookEventForRun(ctx, run)
	if err != nil {
		h.runLifecycleReadError(w, runID, err)
		return
	}
	adminResp := buildAdminRunLifecycle(run, stages, ev)
	if tenantID != "" {
		writeJSON(w, http.StatusOK, tenantRunLifecycle(adminResp))
		return
	}
	writeJSON(w, http.StatusOK, adminResp)
}

func (h *Handler) runLifecycleReadError(w http.ResponseWriter, runID string, err error) {
	if errors.Is(err, store.ErrUnknownRun) {
		http.Error(w, "unknown run", http.StatusNotFound)
		return
	}
	h.logger.Warn("get run lifecycle", "run", runID, "err", err)
	http.Error(w, "store error", http.StatusInternalServerError)
}

type rankedWaypoint struct {
	rank     int
	waypoint openapi.AdminRunLifecycleWaypoint
}

func lifecycleTimePtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	u := t.UTC()
	return &u
}

func payloadPtr(m map[string]any) *map[string]any {
	if len(m) == 0 {
		return nil
	}
	return &m
}

func findStage(stages []store.RunStage, name string) *store.RunStage {
	for i := range stages {
		if stages[i].Scope == "" && stages[i].Stage == name {
			return &stages[i]
		}
	}
	return nil
}

func stagePayload(st *store.RunStage) map[string]any {
	if st == nil {
		return nil
	}
	out := map[string]any{
		"stage":  st.Stage,
		"status": st.Status,
	}
	if st.DurationMS != nil {
		out["duration_ms"] = *st.DurationMS
	}
	if st.Attempts > 0 {
		out["attempts"] = st.Attempts
	}
	if st.Meta != "" {
		var parsed any
		if err := json.Unmarshal([]byte(st.Meta), &parsed); err == nil {
			out["meta"] = parsed
		} else {
			out["meta"] = st.Meta
		}
	}
	return out
}

func buildAdminRunLifecycle(run store.Run, stages []store.RunStage, ev *store.WebhookEvent) openapi.AdminRunLifecycleResponse {
	hmacStage := findStage(stages, "hmac_verify")
	dedupStage := findStage(stages, "dedup")
	jobSubmitStage := findStage(stages, "job_submit")
	podScheduleStage := findStage(stages, "pod_schedule")

	var items []rankedWaypoint

	// 1. Received
	{
		var at *time.Time
		if ev != nil && !ev.ReceivedAt.IsZero() {
			at = lifecycleTimePtr(ev.ReceivedAt)
		} else if hmacStage != nil && !hmacStage.StartedAt.IsZero() {
			at = lifecycleTimePtr(hmacStage.StartedAt)
		} else if !run.CreatedAt.IsZero() {
			at = lifecycleTimePtr(run.CreatedAt)
		} else if run.EnqueuedAt != nil && !run.EnqueuedAt.IsZero() {
			at = lifecycleTimePtr(*run.EnqueuedAt)
		} else if !run.StartedAt.IsZero() {
			at = lifecycleTimePtr(run.StartedAt)
		}
		payload := map[string]any{}
		if ev != nil {
			payload["delivery_id"] = ev.ID
			payload["event_type"] = ev.EventType
			payload["hmac_outcome"] = ev.HMACOutcome
			payload["outcome"] = ev.Outcome
			if ev.InstallationID > 0 {
				payload["installation_id"] = ev.InstallationID
			}
		}
		if run.Reason != "" {
			payload["reason"] = run.Reason
		}
		if sp := stagePayload(hmacStage); sp != nil {
			payload["hmac_verify"] = sp
		}
		state := openapi.RunLifecycleWaypointState("completed")
		if hmacStage != nil && hmacStage.Status == "failed" {
			state = openapi.RunLifecycleWaypointState("failed")
		}
		items = append(items, rankedWaypoint{
			rank: 1,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "received",
				Label:   "Received",
				State:   state,
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// 2. Routed
	if dedupStage != nil || ev != nil || run.Reason != "" || run.WorkflowID != "" {
		var at *time.Time
		if dedupStage != nil && !dedupStage.StartedAt.IsZero() {
			at = lifecycleTimePtr(dedupStage.StartedAt)
		} else if !run.CreatedAt.IsZero() {
			at = lifecycleTimePtr(run.CreatedAt)
		}
		anchorType, anchorRef := run.Anchor()
		payload := map[string]any{
			"facet":       store.FacetOrDefault(run.Facet),
			"anchor_type": anchorType,
			"anchor_ref":  anchorRef,
		}
		if run.Reason != "" {
			payload["reason"] = run.Reason
		}
		if run.WorkflowID != "" {
			payload["workflow_id"] = run.WorkflowID
		}
		if sp := stagePayload(dedupStage); sp != nil {
			payload["dedup"] = sp
		}
		state := openapi.RunLifecycleWaypointState("completed")
		if dedupStage != nil && dedupStage.Status == "failed" {
			state = openapi.RunLifecycleWaypointState("failed")
		}
		items = append(items, rankedWaypoint{
			rank: 2,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "routed",
				Label:   "Routed",
				State:   state,
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// 3. Enqueued
	if (run.EnqueuedAt != nil && !run.EnqueuedAt.IsZero()) || run.Status == store.StatusQueued {
		var at *time.Time
		if run.EnqueuedAt != nil && !run.EnqueuedAt.IsZero() {
			at = lifecycleTimePtr(*run.EnqueuedAt)
		} else if !run.CreatedAt.IsZero() {
			at = lifecycleTimePtr(run.CreatedAt)
		}
		payload := map[string]any{}
		if run.WorkflowID != "" {
			payload["workflow_id"] = run.WorkflowID
		}
		if run.Attempt > 0 {
			payload["attempt"] = run.Attempt
		}
		if run.ParentRunID != "" {
			payload["parent_run_id"] = run.ParentRunID
		}
		items = append(items, rankedWaypoint{
			rank: 3,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "enqueued",
				Label:   "Enqueued",
				State:   openapi.RunLifecycleWaypointState("completed"),
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// 4. Job submitted
	hasJobSubmitted := jobSubmitStage != nil ||
		!run.StartedAt.IsZero() ||
		run.Status == store.StatusRunning ||
		run.Status == store.StatusParked ||
		run.Status == store.StatusSucceeded ||
		(run.Status == store.StatusFailed && run.Status != store.StatusQueued)
	if hasJobSubmitted && run.Status != store.StatusQueued {
		var at *time.Time
		if jobSubmitStage != nil && !jobSubmitStage.StartedAt.IsZero() {
			at = lifecycleTimePtr(jobSubmitStage.StartedAt)
		} else if !run.StartedAt.IsZero() {
			at = lifecycleTimePtr(run.StartedAt)
		}
		payload := map[string]any{
			"run_id": run.ID,
		}
		if sp := stagePayload(jobSubmitStage); sp != nil {
			payload["job_submit"] = sp
		}
		if sp := stagePayload(podScheduleStage); sp != nil {
			payload["pod_schedule"] = sp
		}
		state := openapi.RunLifecycleWaypointState("completed")
		if jobSubmitStage != nil && jobSubmitStage.Status == "failed" {
			state = openapi.RunLifecycleWaypointState("failed")
		}
		items = append(items, rankedWaypoint{
			rank: 4,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "job_submitted",
				Label:   "Job submitted",
				State:   state,
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// 5. Running
	if (!run.StartedAt.IsZero() && run.Status != store.StatusQueued) || run.Status == store.StatusRunning {
		payload := map[string]any{
			"stage_count": len(stages),
		}
		if run.LastHeartbeatAt != nil && !run.LastHeartbeatAt.IsZero() {
			payload["last_heartbeat_at"] = run.LastHeartbeatAt.UTC().Format(time.RFC3339Nano)
		}
		items = append(items, rankedWaypoint{
			rank: 5,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "running",
				Label:   "Running",
				State:   openapi.RunLifecycleWaypointState("completed"),
				At:      lifecycleTimePtr(run.StartedAt),
				Payload: payloadPtr(payload),
			},
		})
	}

	// 6. Parked
	if run.Status == store.StatusParked {
		payload := map[string]any{}
		if run.WorkflowID != "" {
			payload["workflow_id"] = run.WorkflowID
		}
		at := lifecycleTimePtr(run.UpdatedAt)
		if at == nil {
			at = lifecycleTimePtr(run.StartedAt)
		}
		items = append(items, rankedWaypoint{
			rank: 6,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "parked",
				Label:   "Parked",
				State:   openapi.RunLifecycleWaypointState("current"),
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// 7. Terminal
	switch run.Status {
	case store.StatusSucceeded:
		at := run.EndedAt
		if at == nil || at.IsZero() {
			at = lifecycleTimePtr(run.UpdatedAt)
		}
		payload := map[string]any{}
		if run.DurationMS != nil {
			payload["duration_ms"] = *run.DurationMS
		}
		items = append(items, rankedWaypoint{
			rank: 7,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "completed",
				Label:   "Completed",
				State:   openapi.RunLifecycleWaypointState("completed"),
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	case store.StatusFailed:
		at := run.EndedAt
		if at == nil || at.IsZero() {
			at = lifecycleTimePtr(run.UpdatedAt)
		}
		payload := map[string]any{}
		if run.FailureClass != "" {
			payload["failure_class"] = run.FailureClass
		}
		if run.Error != "" {
			payload["error"] = run.Error
		}
		if run.DurationMS != nil {
			payload["duration_ms"] = *run.DurationMS
		}
		items = append(items, rankedWaypoint{
			rank: 7,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "failed",
				Label:   "Failed",
				State:   openapi.RunLifecycleWaypointState("failed"),
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	case store.StatusCanceled:
		at := run.EndedAt
		if at == nil || at.IsZero() {
			at = lifecycleTimePtr(run.UpdatedAt)
		}
		payload := map[string]any{}
		if run.CancelRequestedBy != "" {
			payload["cancel_requested_by"] = run.CancelRequestedBy
		}
		if run.CancelRequestedAt != nil && !run.CancelRequestedAt.IsZero() {
			payload["cancel_requested_at"] = run.CancelRequestedAt.UTC().Format(time.RFC3339Nano)
		}
		if run.Error != "" {
			payload["error"] = run.Error
		}
		if run.DurationMS != nil {
			payload["duration_ms"] = *run.DurationMS
		}
		items = append(items, rankedWaypoint{
			rank: 7,
			waypoint: openapi.AdminRunLifecycleWaypoint{
				Key:     "canceled",
				Label:   "Canceled",
				State:   openapi.RunLifecycleWaypointState("canceled"),
				At:      at,
				Payload: payloadPtr(payload),
			},
		})
	}

	// Keep chronological order when timestamps exist, preserving canonical
	// lifecycle phase order on ties or missing timestamps.
	sort.SliceStable(items, func(i, j int) bool {
		ai, aj := items[i].waypoint.At, items[j].waypoint.At
		if ai != nil && aj != nil && !ai.Equal(*aj) {
			return ai.Before(*aj)
		}
		return items[i].rank < items[j].rank
	})

	// For non-terminal runs, mark the last waypoint as current.
	if len(items) > 0 && isNonTerminalStatus(run.Status) {
		last := &items[len(items)-1].waypoint
		if last.State != openapi.RunLifecycleWaypointState("failed") {
			last.State = openapi.RunLifecycleWaypointState("current")
		}
	}

	waypoints := make([]openapi.AdminRunLifecycleWaypoint, 0, len(items))
	for _, item := range items {
		waypoints = append(waypoints, item.waypoint)
	}

	return openapi.AdminRunLifecycleResponse{
		RunId:     run.ID,
		Status:    openapi.RunStatus(run.Status),
		Waypoints: waypoints,
	}
}

func isNonTerminalStatus(status store.RunStatus) bool {
	switch status {
	case store.StatusPending, store.StatusQueued, store.StatusRunning, store.StatusParked:
		return true
	default:
		return false
	}
}

func tenantRunLifecycle(admin openapi.AdminRunLifecycleResponse) openapi.TenantRunLifecycleResponse {
	waypoints := make([]openapi.RunLifecycleWaypoint, 0, len(admin.Waypoints))
	for _, wp := range admin.Waypoints {
		waypoints = append(waypoints, openapi.RunLifecycleWaypoint{
			Key:   wp.Key,
			Label: wp.Label,
			State: wp.State,
			At:    wp.At,
		})
	}
	return openapi.TenantRunLifecycleResponse{
		RunId:     admin.RunId,
		Status:    admin.Status,
		Waypoints: waypoints,
	}
}
