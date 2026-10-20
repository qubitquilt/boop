package webhook

// BOOP-38: the three run-detail read endpoints the tenant
// UI's run screen renders. All member-gated (main.go
// composes RequireSession(RequireTenantRole(RoleMember))),
// all plain store reads behind h.assertRunInTenant — a run
// from another tenant is a 404, never a 403 (the same
// cross-tenant probe discipline the artifacts + feedback
// endpoints follow).
//
//   - GET /api/tenants/{id}/runs/{runID}            → the TenantRun projection
//   - GET /api/tenants/{id}/runs/{runID}/findings   → the findings rows
//   - GET /api/tenants/{id}/runs/{runID}/telemetry  → the telemetry block

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// rfc3339NanoUTC is the timestamp wire format the tenant
// surfaces speak (time.Time.Format(time.RFC3339Nano) on a
// UTC clock — the same shape the store persists).
const rfc3339NanoUTC = time.RFC3339Nano

// TenantRunGet handles GET /api/tenants/{id}/runs/{runID}
// (BOOP-38 header bar). The shape is the same
// TenantRunResponse the runs list projects — the detail
// page reads one row with identical fields, so the two
// surfaces stay in lockstep. Telemetry is best-effort: a
// queued run has no telemetry row yet and every
// spend/usage field zeroes.
func (h *Handler) TenantRunGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	runID := r.PathValue("runID")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run get", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run get", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	telemetry, err := h.store.GetTelemetry(ctx, runID)
	if err != nil {
		// Only sql.ErrNoRows is the expected "no telemetry
		// yet" case (a queued/running run) — a real store
		// failure must not render as $0.00 (review F1).
		if !errors.Is(err, sql.ErrNoRows) {
			h.logger.Warn("tenant run get telemetry", "tenant", id, "run", runID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		telemetry = store.Telemetry{}
	}
	resp := newTenantRunResponse(store.RunWithTelemetry{Run: run, Telemetry: telemetry})
	// BOOP-375: the stages, so the tenant console can draw the same
	// stage list the admin console does. A run whose runner has not
	// reported a stage yet has none.
	stages, err := h.store.ListRunStages(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant run get stages", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if stages != nil {
		resp.Stages = tenantRunStages(stages)
	}
	writeJSON(w, http.StatusOK, resp)
}

// TenantFinding is the member-facing projection of one
// findings row (BOOP-38). Column-for-column with the
// store row, minus the internals the UI never renders.
type TenantFinding struct {
	PK              int64   `json:"pk"`
	ID              string  `json:"id"`
	RunID           string  `json:"run_id"`
	Lens            string  `json:"lens"`
	Severity        string  `json:"severity"`
	Path            *string `json:"path,omitempty"`
	Line            *int    `json:"line,omitempty"`
	Headline        string  `json:"headline"`
	Rationale       string  `json:"rationale"`
	Posted          bool    `json:"posted"`
	PostedCommentID *int64  `json:"posted_comment_id,omitempty"`
	RejectedReason  *string `json:"rejected_reason,omitempty"`
	// BOOP-97. The validator's verdict and rationale. The tab renders the
	// verdict as a badge so a reader can see at a glance whether a finding
	// was checked or merely passed through because the validator was down.
	ValidatorVerdict string  `json:"validator_verdict,omitempty"`
	ValidatorReason  *string `json:"validator_reason,omitempty"`
	RecordedAt       string  `json:"recorded_at"`
}

// TenantRunStage is the member-facing view of one stage row.
//
// The store's row carries the persistence `meta` blob and every
// column the table has. The console gets the fields it draws, and a
// column added to the table is not handed to the less-trusted
// surface by accident.
type TenantRunStage struct {
	// The macro stage a sub-stage lives in; empty for a macro stage.
	Scope    string `json:"scope,omitempty"`
	Stage    string `json:"stage"`
	Status   string `json:"status,omitempty"`
	// The retry budget the stage spent. Zero is a real answer — the
	// stage did not retry — so the field is always present: a
	// consumer that cannot tell "no retries" from "never reported"
	// reads a missing key as the first.
	Attempts int `json:"attempts"`
	// The receiver's clock, not the runner's.
	StartedAt  time.Time  `json:"started_at"`
	EndedAt    *time.Time `json:"ended_at,omitempty"`
	DurationMS *int64     `json:"duration_ms,omitempty"`
}

// tenantRunStages projects the store's rows onto the member-facing
// shape.
func tenantRunStages(rows []store.RunStage) []TenantRunStage {
	out := make([]TenantRunStage, 0, len(rows))
	for _, row := range rows {
		out = append(out, TenantRunStage{
			Scope:      row.Scope,
			Stage:      row.Stage,
			Status:     row.Status,
			Attempts:   row.Attempts,
			StartedAt:  row.StartedAt,
			EndedAt:    row.EndedAt,
			DurationMS: row.DurationMS,
		})
	}
	return out
}

// TenantFindingsResponse is the body of
// GET .../runs/{runID}/findings.
type TenantFindingsResponse struct {
	RunID    string          `json:"run_id"`
	Findings []TenantFinding `json:"findings"`
}

// TenantRunFindings handles GET .../runs/{runID}/findings
// (BOOP-38 findings tab). The store orders posted-first,
// then severity rank, then headline — the UI's default
// order, so the projection passes rows through verbatim.
func (h *Handler) TenantRunFindings(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	runID := r.PathValue("runID")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run findings", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	rows, err := h.store.ListFindings(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant run findings", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]TenantFinding, 0, len(rows))
	for _, f := range rows {
		out = append(out, TenantFinding{
			PK:               f.PK,
			ID:               f.ID,
			RunID:            f.RunID,
			Lens:             f.Lens,
			Severity:         f.Severity,
			Path:             f.Path,
			Line:             f.Line,
			Headline:         f.Headline,
			Rationale:        f.Rationale,
			Posted:           f.Posted,
			PostedCommentID:  f.PostedCommentID,
			RejectedReason:   f.RejectedReason,
			ValidatorVerdict: f.ValidatorVerdict,
			ValidatorReason:  f.ValidatorReason,
			RecordedAt:       f.RecordedAt.Format(rfc3339NanoUTC),
		})
	}
	writeJSON(w, http.StatusOK, TenantFindingsResponse{RunID: runID, Findings: out})
}

// TenantLensTelemetry is the per-skill row of the
// telemetry tab (BOOP-38): one lens_telemetry store row,
// member-facing slice.
type TenantLensTelemetry struct {
	Lens            string  `json:"lens"`
	Model           string  `json:"model"`
	InputTokens     int64   `json:"input_tokens"`
	OutputTokens    int64   `json:"output_tokens"`
	TotalTokens     int64   `json:"total_tokens"`
	CacheReadTokens int64   `json:"cache_read_tokens"`
	CostUSD         float64 `json:"cost_usd"`
	StepCount       int     `json:"step_count"`
}

// TenantRunTelemetryResponse is the body of
// GET .../runs/{runID}/telemetry: the aggregate telemetry
// row's member-facing slice (token counts, prompt vs
// completion cost split, cache ratio inputs, BYOK flag)
// plus the per-skill rows the tab's stage table renders.
type TenantRunTelemetryResponse struct {
	RunID             string                `json:"run_id"`
	Model             string                `json:"model"`
	Provider          string                `json:"provider,omitempty"`
	InputTokens       int64                 `json:"input_tokens"`
	OutputTokens      int64                 `json:"output_tokens"`
	TotalTokens       int64                 `json:"total_tokens"`
	ReasoningTokens   int64                 `json:"reasoning_tokens"`
	CacheReadTokens   int64                 `json:"cache_read_tokens"`
	CacheWriteTokens  int64                 `json:"cache_write_tokens"`
	CostUSD           float64               `json:"cost_usd"`
	CostPromptUSD     float64               `json:"cost_prompt_usd"`
	CostCompletionUSD float64               `json:"cost_completion_usd"`
	CostUpstreamUSD   float64               `json:"cost_upstream_usd"`
	IsByok            bool                  `json:"is_byok"`
	StepCount         int                   `json:"step_count"`
	DurationMS        *int64                `json:"duration_ms,omitempty"`
	Lenses            []TenantLensTelemetry `json:"lenses"`
}

// TenantRunTelemetry handles GET .../runs/{runID}/telemetry
// (BOOP-38). Zero-valued aggregates when the run has no
// telemetry row yet; the lenses array is always non-null so
// the UI's map() does not need a guard.
func (h *Handler) TenantRunTelemetry(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	runID := r.PathValue("runID")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run telemetry", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	telemetry, err := h.store.GetTelemetry(ctx, runID)
	if err != nil {
		// Review F1: only the expected "no telemetry yet"
		// row miss renders as the zero-value empty state; a
		// store failure is a 500 so the tab never shows $0.00
		// for data that exists.
		if !errors.Is(err, sql.ErrNoRows) {
			h.logger.Warn("tenant run telemetry", "tenant", id, "run", runID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		telemetry = store.Telemetry{}
	}
	lenses, err := h.store.ListLensTelemetry(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant run telemetry lenses", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	lensOut := make([]TenantLensTelemetry, 0, len(lenses))
	for _, l := range lenses {
		lensOut = append(lensOut, TenantLensTelemetry{
			Lens:            l.Lens,
			Model:           l.Model,
			InputTokens:     l.InputTokens,
			OutputTokens:    l.OutputTokens,
			TotalTokens:     l.InputTokens + l.OutputTokens,
			CacheReadTokens: l.CacheReadTokens,
			CostUSD:         l.CostUSD,
			StepCount:       l.StepCount,
		})
	}
	writeJSON(w, http.StatusOK, TenantRunTelemetryResponse{
		RunID:             runID,
		Model:             telemetry.Model,
		Provider:          telemetry.Provider,
		InputTokens:       telemetry.InputTokens,
		OutputTokens:      telemetry.OutputTokens,
		TotalTokens:       telemetry.TotalTokens,
		ReasoningTokens:   telemetry.ReasoningTokens,
		CacheReadTokens:   telemetry.CacheReadTokens,
		CacheWriteTokens:  telemetry.CacheWriteTokens,
		CostUSD:           telemetry.CostUSD,
		CostPromptUSD:     telemetry.CostPromptUSD,
		CostCompletionUSD: telemetry.CostCompletionUSD,
		CostUpstreamUSD:   telemetry.CostUpstreamUSD,
		IsByok:            telemetry.IsByok,
		StepCount:         telemetry.StepCount,
		DurationMS:        telemetry.DurationMS,
		Lenses:            lensOut,
	})
}
