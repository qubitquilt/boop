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

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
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

// tenantRunStages projects the store's rows onto the member-facing
// shape.
//
// The shape is the generated one (openapi.TenantRunStage), so the
// spec and the handler cannot drift: a column the spec does not name
// is not on the wire, and the store's `meta` blob is not handed to
// the less-trusted surface.
func tenantRunStages(rows []store.RunStage) []openapi.TenantRunStage {
	out := make([]openapi.TenantRunStage, 0, len(rows))
	for _, row := range rows {
		stage := openapi.TenantRunStage{
			Stage:     row.Stage,
			Status:    openapi.RunStageStatus(row.Status),
			Attempts:  row.Attempts,
			StartedAt: row.StartedAt,
			EndedAt:   row.EndedAt,
			DurationMs: row.DurationMS,
		}
		if row.Scope != "" {
			scope := row.Scope
			stage.Scope = &scope
		}
		out = append(out, stage)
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

// validFixPromptInclude is the run-scope include whitelist
// (BOOP-481). Empty means the default (actionable); anything not
// listed is a 400 naming the field.
func validFixPromptInclude(s string) bool {
	switch s {
	case "", "actionable", "posted", "all":
		return true
	}
	return false
}

// fixPromptRejectedFinding is THE rejected predicate (review F1 on
// BOOP-481): a row the pipeline killed carries rejected_reason, and
// a row the validator rejected carries the verdict — however the
// row was written, both spell "not actionable". The actionable
// filter and the include=all drop labeling read this one decision,
// so the two can never disagree about which rows are rejected.
func fixPromptRejectedFinding(f store.Finding) bool {
	return f.RejectedReason != nil || f.ValidatorVerdict == store.ValidatorVerdictRejected
}

// TenantRunFixPrompt serves GET
// /api/tenants/{id}/runs/{runID}/fix-prompt (BOOP-481). RBAC:
// tenant member — the same gate as the run-detail reads above;
// a run from another tenant is a 404 via assertRunInTenant,
// never a 403.
//
// The body is the BOOP-481 prompt envelope: the findings from
// this one review, the applied include filter, the coverage
// counts, and the rendered prompt text. The renderer
// (fix_prompt.go) is pure; this handler owns the store reads and
// the include predicate:
//
//   - actionable (default): rows that survived the kill filter
//     and the validator, whether or not they were posted inline —
//     fixPromptRejectedFinding is false.
//   - posted: rows the runner posted (inline or from the summary).
//   - all: every row; the rejected ones ride along labeled with
//     their drop reason and render in the prompt's dropped
//     section.
//
// Verified non-issue rows (BOOP-439's kind=non-issue ledger) are
// not findings and never render — skipped before the counts, so
// every number here speaks about findings only (review F4). The
// pr_findings seed skips them too, so the PR scope never sees
// them.
//
// The pr_summaries block is part of the answer, not decoration: a
// summary read that fails after the findings read succeeded is a
// store failure like any other and 500s, the same treatment every
// other read in this file gets.
func (h *Handler) TenantRunFixPrompt(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	runID := r.PathValue("runID")
	include := r.URL.Query().Get("include")
	if !validFixPromptInclude(include) {
		writeListParamError(w, "include", "must be one of: actionable, posted, all")
		return
	}
	if include == "" {
		include = "actionable"
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run fix prompt", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "unknown run", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant run fix prompt", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	rows, err := h.store.ListFindings(ctx, runID)
	if err != nil {
		h.logger.Warn("tenant run fix prompt findings", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Verified non-issues leave before the counts, so Total and
	// Excluded speak about findings only.
	findable := make([]store.Finding, 0, len(rows))
	for _, f := range rows {
		if f.Kind == "non-issue" {
			continue
		}
		findable = append(findable, f)
	}
	kept := make([]store.Finding, 0, len(findable))
	for _, f := range findable {
		rejected := fixPromptRejectedFinding(f)
		switch include {
		case "actionable":
			if rejected {
				continue
			}
		case "posted":
			if !f.Posted {
				continue
			}
		}
		kept = append(kept, f)
	}
	counts := FixPromptCounts{
		Total:    len(findable),
		Included: len(kept),
		Excluded: len(findable) - len(kept),
	}

	// The structured summary this run produced (BOOP-124), when it
	// produced one. A first review has no row yet — that is the
	// expected ErrUnknownPRSummary miss, not an error.
	var summary *FixPromptSummary
	su, err := h.store.GetPRSummary(ctx, runID)
	switch {
	case err == nil:
		summary = fixPromptSummaryFromStore(su)
	case errors.Is(err, store.ErrUnknownPRSummary):
		// No summary row yet — the prompt renders without it.
	default:
		h.logger.Warn("tenant run fix prompt summary", "tenant", id, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	findings := make([]FixPromptFinding, 0, len(kept))
	for _, f := range kept {
		dropped := fixPromptRejectedFinding(f)
		row := FixPromptFinding{
			PK:         f.PK,
			ID:         f.ID,
			Lens:       f.Lens,
			Severity:   f.Severity,
			Path:       f.Path,
			Line:       f.Line,
			Headline:   f.Headline,
			Rationale:  f.Rationale,
			Posted:     f.Posted,
			Dropped:    dropped,
			RecordedAt: f.RecordedAt,
		}
		if dropped {
			// A killed row carries its stored reason; a
			// verdict-rejected row written without one still
			// gets a label, so the dropped section never shows
			// an unexplained row.
			if f.RejectedReason != nil {
				row.DropReason = *f.RejectedReason
			} else {
				row.DropReason = "validator: rejected (no reason recorded)"
			}
		}
		findings = append(findings, row)
	}
	now := time.Now().UTC()
	prompt, ordered := renderFixPrompt(FixPromptHeader{
		Scope:       FixPromptScopeRun,
		Owner:       run.Owner,
		Repo:        run.Repo,
		PRNumber:    run.PRNumber,
		HeadSHA:     run.CommitSHA,
		RunID:       runID,
		Include:     include,
		Counts:      counts,
		GeneratedAt: now,
	}, summary, findings)

	out := make([]openapi.TenantRunFixPromptFinding, 0, len(ordered))
	for _, f := range ordered {
		row := openapi.TenantRunFixPromptFinding{
			Pk:         int(f.PK),
			Id:         f.ID,
			Lens:       f.Lens,
			Severity:   f.Severity,
			Path:       f.Path,
			Line:       f.Line,
			Headline:   f.Headline,
			Rationale:  f.Rationale,
			Posted:     f.Posted,
			RecordedAt: f.RecordedAt,
		}
		if f.DropReason != "" {
			reason := f.DropReason
			row.RejectedReason = &reason
		}
		out = append(out, row)
	}
	resp := openapi.TenantRunFixPromptResponse{
		RunId:       runID,
		Owner:       run.Owner,
		Repo:        run.Repo,
		PrNumber:    run.PRNumber,
		HeadSha:     run.CommitSHA,
		Include:     openapi.TenantRunFixPromptResponseInclude(include),
		Summary:     fixPromptSummaryOut(summary),
		Findings:    out,
		Counts:      openapi.FixPromptCounts{Total: counts.Total, Included: counts.Included, Excluded: counts.Excluded},
		Prompt:      prompt,
		GeneratedAt: now,
	}
	writeJSON(w, http.StatusOK, resp)
}

// fixPromptSummaryFromStore projects a pr_summaries row onto the
// renderer's summary shape — the one projection both handlers share
// (review O5 on BOOP-481). nil stays reserved for "no row"; a row
// with neither verdict nor narrative still carries its created_at
// provenance.
func fixPromptSummaryFromStore(su store.PRSummary) *FixPromptSummary {
	return &FixPromptSummary{
		RunID:     su.RunID,
		Verdict:   su.Verdict,
		Narrative: su.Narrative,
		CreatedAt: su.CreatedAt,
	}
}

// fixPromptSummaryOut projects the renderer's summary onto the
// generated wire shape; nil stays absent (the spec's omitempty).
func fixPromptSummaryOut(su *FixPromptSummary) *openapi.FixPromptSummary {
	if su == nil {
		return nil
	}
	out := &openapi.FixPromptSummary{
		RunId:     su.RunID,
		CreatedAt: su.CreatedAt,
	}
	if su.Verdict != "" {
		out.Verdict = &su.Verdict
	}
	if su.Narrative != "" {
		out.Narrative = &su.Narrative
	}
	return out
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
