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
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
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
		// Operators keep every wire word distinct: a queued run
		// waits for a slot, a parked run waits for an event, and
		// their remedies differ.
		switch rs := store.RunStatus(s); rs {
		case store.StatusPending, store.StatusQueued, store.StatusRunning,
			store.StatusParked, store.StatusSucceeded, store.StatusFailed, store.StatusCanceled:
			f.Status = rs
		default:
			writeListParamError(w, "status", "must be one of: pending, queued, running, parked, succeeded, failed, canceled")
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
		out = append(out, newRunWithTelemetry(rt.Run, rt.Telemetry))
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
	RunResponse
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
	// Empty lists (never null) keep the read honest. These are API-owned
	// response types, not store structs, so a persistence change cannot
	// silently reshape the admin contract.
	Attempts           []openapi.RunAttempt           `json:"attempts"`
	AttemptComparisons []openapi.RunAttemptComparison `json:"attempt_comparisons"`
	// Stats is the run's analysis-conditions row (BOOP-134),
	// when the runner posted one — absent (never null)
	// otherwise.
	Stats        *store.RunStats `json:"stats,omitempty"`
	ParentRun    *RunResponse    `json:"parent_run,omitempty"`
	SupersededBy *RunResponse    `json:"superseded_by,omitempty"`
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
		RunResponse:        newRunResponse(run),
		Stages:             []store.RunStage{},
		LensTelemetry:      []store.LensTelemetry{},
		Artifacts:          []store.Artifact{},
		Manifests:          []RunManifestResponse{},
		ModelCalls:         []ModelCallResponse{},
		ToolCalls:          []ToolCallResponse{},
		Attempts:           []openapi.RunAttempt{},
		AttemptComparisons: []openapi.RunAttemptComparison{},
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
	for _, attempt := range attempts {
		resp.Attempts = append(resp.Attempts, runAttemptWire(attempt))
	}
	comparisons, err := h.store.ListAttemptComparisons(ctx, id)
	if err != nil {
		h.logger.Warn("admin get run attempt comparisons", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	for _, comparison := range comparisons {
		wire, err := attemptComparisonWire(comparison)
		if err != nil {
			h.logger.Warn("admin get run attempt comparison report", "id", id,
				"attempt", comparison.TargetAttempt, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		resp.AttemptComparisons = append(resp.AttemptComparisons, wire)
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
			p := newRunResponse(parent)
			resp.ParentRun = &p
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
			s := newRunResponse(succ)
			resp.SupersededBy = &s
		case !errors.Is(err, store.ErrUnknownRun):
			h.logger.Warn("admin get run successor", "id", id, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

// runAttemptWire maps a store attempt onto the API-owned response type.
func runAttemptWire(a store.RunAttempt) openapi.RunAttempt {
	out := openapi.RunAttempt{
		RunId:               a.RunID,
		Attempt:             a.Attempt,
		InputDigest:         a.InputDigest,
		ConfigurationDigest: a.ConfigurationDigest,
		CodeDigest:          a.CodeDigest,
		Status:              openapi.RunAttemptStatus(a.Status),
		CreatedAt:           a.CreatedAt,
		FinishedAt:          a.FinishedAt,
	}
	if a.SourceRunID != "" {
		out.SourceRunId = &a.SourceRunID
	}
	if a.SourceAttempt > 0 {
		out.SourceAttempt = &a.SourceAttempt
	}
	if a.Model != "" {
		out.Model = &a.Model
	}
	if a.Provider != "" {
		out.Provider = &a.Provider
	}
	return out
}

// attemptComparisonWire maps the stored report onto the generated report
// schema so the admin response is typed by the OpenAPI contract rather than
// by the persistence struct.
func attemptComparisonWire(c store.AttemptComparison) (openapi.RunAttemptComparison, error) {
	var report openapi.RunAttemptComparisonReport
	if err := json.Unmarshal(c.Report, &report); err != nil {
		return openapi.RunAttemptComparison{}, fmt.Errorf("decode report: %w", err)
	}
	return openapi.RunAttemptComparison{
		RunId:         c.RunID,
		TargetAttempt: c.TargetAttempt,
		SourceRunId:   c.SourceRunID,
		SourceAttempt: c.SourceAttempt,
		Report:        report,
		CreatedAt:     c.CreatedAt,
	}, nil
}
