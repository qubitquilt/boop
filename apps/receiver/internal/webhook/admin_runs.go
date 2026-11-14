package webhook

// BOOP-132: the cross-tenant admin runs surface — the read
// half of what the removed Go dashboard (BOOP-45) used to
// render, as JSON behind RequireSession(RequirePlatformAdmin).
//
// AdminRunsList mirrors the tenant runs list's query grammar
// (same keys, same keyset cursor, same limit clamp) plus the
// ?tenant= filter the RBAC middleware used to own. AdminRunGet
// assembles the run-detail aggregation from existing store
// reads — the stage waterfall, per-lens telemetry, artifacts,
// and re-run lineage — no new store queries.

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminRunsResponse is the body of GET /api/admin/runs.
type AdminRunsResponse struct {
	Runs       []RunWithTelemetry `json:"runs"`
	NextCursor string             `json:"next_cursor,omitempty"`
}

// AdminRunsList handles GET /api/admin/runs. Filters ride the
// same query-string keys the run lists have always used;
// ?tenant= narrows to one tenant's runs and never matches a
// legacy run (tenant_id IS NULL — `tenant_id = ?` is NULL,
// not true, for those rows). Param parsing is strict (400 with
// field + reason), the BOOP-76 shape the other run lists use.
func (h *Handler) AdminRunsList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	f := store.ListRunsFilter{
		TenantID: q.Get("tenant"),
		Owner:    q.Get("owner"),
		Repo:     q.Get("repo"),
		Cursor:   q.Get("cursor"),
	}
	if s := q.Get("status"); s != "" {
		switch rs := store.RunStatus(s); rs {
		case store.StatusPending, store.StatusRunning, store.StatusSucceeded, store.StatusFailed, store.StatusCanceled:
			f.Status = rs
		default:
			writeListParamError(w, "status", "must be one of: pending, running, succeeded, failed, canceled")
			return
		}
	}
	if s := q.Get("installation"); s != "" {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			writeListParamError(w, "installation", "must be an integer")
			return
		}
		f.InstallationID = n
	}
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil {
			writeListParamError(w, "limit", "must be an integer")
			return
		}
		if n <= 0 {
			writeListParamError(w, "limit", "must be a positive integer")
			return
		}
		if n > 200 {
			writeListParamError(w, "limit", "must be between 1 and 200")
			return
		}
		f.Limit = n
	}
	if s := q.Get("from"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			writeListParamError(w, "from", "must be RFC3339")
			return
		}
		f.From = t
	}
	if s := q.Get("to"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			writeListParamError(w, "to", "must be RFC3339")
			return
		}
		f.To = t
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	page, err := h.store.ListRunsWithTelemetry(ctx, f)
	if err != nil {
		h.logger.Warn("admin runs list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]RunWithTelemetry, 0, len(page.Runs))
	for _, rt := range page.Runs {
		out = append(out, RunWithTelemetry{Run: rt.Run, Telemetry: rt.Telemetry})
	}
	writeJSON(w, http.StatusOK, AdminRunsResponse{Runs: out, NextCursor: page.NextCursor})
}

// AdminRunWithDiagnostics is the body of GET /api/admin/runs/{id}.
// The three list sections are always present ([] when empty,
// never null) so the UI renders empty states, not missing keys.
//
// The freeze manifest and ledger lists are webhook DTOs, not the store
// structs. A field added to the persistence type must be added here too,
// so a storage change cannot silently become an API contract change.
type RunManifestResponse store.RunManifest
type ModelCallResponse store.ModelCall
type ToolCallResponse store.ToolCall

type AdminRunWithDiagnostics struct {
	store.Run
	Telemetry     store.Telemetry       `json:"telemetry,omitempty"`
	Stages        []store.RunStage      `json:"stages"`
	LensTelemetry []store.LensTelemetry `json:"lens_telemetry"`
	Artifacts     []store.Artifact      `json:"artifacts"`
	// #1003: the freeze manifests and the model/tool call ledgers. Empty
	// lists (never null) keep the operator's empty-state read honest; a
	// manifest with BlobMissing true is the explicit failed-recording
	// signal, and a ledger row carries the same per-call missing flags.
	Manifests  []RunManifestResponse `json:"manifests"`
	ModelCalls []ModelCallResponse   `json:"model_calls"`
	ToolCalls  []ToolCallResponse    `json:"tool_calls"`
	// #1006: the attempt lineage and the A/B reports recorded against it.
	// Empty lists (never null) keep the read honest.
	Attempts           []store.RunAttempt        `json:"attempts"`
	AttemptComparisons []store.AttemptComparison `json:"attempt_comparisons"`
	// Stats is the run's analysis-conditions row (BOOP-134),
	// when the runner posted one — absent (never null)
	// otherwise.
	Stats        *store.RunStats `json:"stats,omitempty"`
	ParentRun    *store.Run      `json:"parent_run,omitempty"`
	SupersededBy *store.Run      `json:"superseded_by,omitempty"`
}

// AdminRunGet handles GET /api/admin/runs/{id}. Telemetry
// stays best-effort like the legacy GetRun (a run without a
// telemetry row is normal, not an error); a failed stage /
// lens / artifact read is a 500 — silently rendering an
// empty waterfall would lie to the operator investigating
// the run.
func (h *Handler) AdminRunGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin get run", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	resp := AdminRunWithDiagnostics{
		Run:                run,
		Stages:             []store.RunStage{},
		LensTelemetry:      []store.LensTelemetry{},
		Artifacts:          []store.Artifact{},
		Manifests:          []RunManifestResponse{},
		ModelCalls:         []ModelCallResponse{},
		ToolCalls:          []ToolCallResponse{},
		Attempts:           []store.RunAttempt{},
		AttemptComparisons: []store.AttemptComparison{},
	}
	if t, err := h.store.GetTelemetry(ctx, id); err == nil {
		resp.Telemetry = t
	} else if !errors.Is(err, sql.ErrNoRows) {
		h.logger.Warn("admin get run telemetry", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	stages, err := h.store.ListRunStages(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run stages", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if stages != nil {
		resp.Stages = stages
	}
	lens, err := h.store.ListLensTelemetry(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run lens telemetry", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if lens != nil {
		resp.LensTelemetry = lens
	}
	artifacts, err := h.store.ListArtifacts(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run artifacts", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if artifacts != nil {
		resp.Artifacts = artifacts
	}
	manifests, err := h.store.ListRunManifests(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run manifests", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if manifests != nil {
		resp.Manifests = make([]RunManifestResponse, len(manifests))
		for i, m := range manifests {
			resp.Manifests[i] = RunManifestResponse(m)
		}
	}
	modelCalls, err := h.store.ListModelCalls(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run model calls", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if modelCalls != nil {
		resp.ModelCalls = make([]ModelCallResponse, len(modelCalls))
		for i, c := range modelCalls {
			resp.ModelCalls[i] = ModelCallResponse(c)
		}
	}
	toolCalls, err := h.store.ListToolCalls(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run tool calls", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if toolCalls != nil {
		resp.ToolCalls = make([]ToolCallResponse, len(toolCalls))
		for i, c := range toolCalls {
			resp.ToolCalls[i] = ToolCallResponse(c)
		}
	}
	attempts, err := h.store.ListRunAttempts(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run attempts", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if attempts != nil {
		resp.Attempts = attempts
	}
	comparisons, err := h.store.ListAttemptComparisons(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run attempt comparisons", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if comparisons != nil {
		resp.AttemptComparisons = comparisons
	}
	if stats, err := h.store.GetRunStats(ctx, id); err == nil {
		resp.Stats = &stats
	} else if !errors.Is(err, store.ErrUnknownRunStats) {
		h.logger.Warn("admin get run stats", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Lineage is one hop in each direction — a run has at
	// most one parent and one successor. A pruned link row
	// is absent, not an error.
	if run.ParentRunID != "" {
		parent, err := h.store.GetRun(ctx, run.ParentRunID)
		switch {
		case err == nil:
			resp.ParentRun = &parent
		case !errors.Is(err, store.ErrUnknownRun):
			h.logger.Warn("admin get run parent", "id", id, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	if run.SupersededByID != "" {
		succ, err := h.store.GetRun(ctx, run.SupersededByID)
		switch {
		case err == nil:
			resp.SupersededBy = &succ
		case !errors.Is(err, store.ErrUnknownRun):
			h.logger.Warn("admin get run successor", "id", id, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, resp)
}
