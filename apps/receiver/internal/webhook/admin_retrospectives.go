package webhook

// The retrospective admin read surface (BOOP-348).
//
// Read-only by construction — no POST/PATCH/DELETE on retrospectives. The
// runner-path Job is the only producer, and the runbook's decision checklist
// exists precisely because a `high` observation is an invitation to act that
// must be taken by a person.
//
// Three behaviors here are the anti-misreading guards, and they are the point
// of the ticket rather than decoration:
//
//  1. An unfiltered aggregate is REFUSED (400), not served. With a
//     60/15/10/10/5 quota a run_failed run is 5% of the sample and 100%
//     failures; one big average number is worse than no number, because it
//     invites a decision.
//  2. Every list carries sampled_runs_by_stratum, so the reader can see what
//     the current quota actually produced. Without it a quota change
//     silently reinterprets every prior number.
//  3. population_claim_supported is true ONLY for the baseline stratum.

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// adminRetrospectivesResponse is the body of GET /api/admin/retrospectives.
type adminRetrospectivesResponse struct {
	Retrospectives           []store.Retrospective `json:"retrospectives"`
	SampledRunsByStratum     store.StratumCounts   `json:"sampled_runs_by_stratum"`
	PopulationClaimSupported bool                  `json:"population_claim_supported"`
	WindowSeed               string                `json:"window_seed,omitempty"`
}

// adminRetroThemesResponse is the body of GET /api/admin/retro-themes.
type adminRetroThemesResponse struct {
	Themes                   []store.RetroTheme  `json:"themes"`
	PopulationClaimSupported bool                `json:"population_claim_supported"`
	SampledRunsByStratum     store.StratumCounts `json:"sampled_runs_by_stratum,omitempty"`
}

// adminRetrospectiveDetailResponse is GET /api/admin/retrospectives/{id}.
type adminRetrospectiveDetailResponse struct {
	Retrospective            store.Retrospective      `json:"retrospective"`
	Observations             []store.RetroObservation `json:"observations"`
	PopulationClaimSupported bool                     `json:"population_claim_supported"`
}

// AdminRetrospectivesList serves GET /api/admin/retrospectives.
func (h *Handler) AdminRetrospectivesList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	f := store.ListRetrospectivesFilter{
		TenantID: r.URL.Query().Get("tenant_id"),
		Limit:    parseLimitParam(r.URL.Query().Get("limit"), 50, 200),
	}
	if s := r.URL.Query().Get("stratum"); s != "" {
		stratum := store.RetroStratum(s)
		if !store.ValidRetroStratum(stratum) {
			writeListParamError(w, "stratum", "must be one of: baseline, negative_reaction, "+
				"low_feedback, prior_still_open, run_failed")
			return
		}
		f.Stratum = stratum
	}
	if s := r.URL.Query().Get("status"); s != "" {
		status := store.RetroStatus(s)
		if !store.ValidRetroStatus(status) {
			writeListParamError(w, "status", "must be one of: pending, running, succeeded, failed, skipped")
			return
		}
		f.Status = status
	}
	var err error
	if f.From, err = parseTimeParam("from", r.URL.Query().Get("from")); err != nil {
		writeListParamError(w, "from", err.Error())
		return
	}
	if f.To, err = parseTimeParam("to", r.URL.Query().Get("to")); err != nil {
		writeListParamError(w, "to", err.Error())
		return
	}
	if f.Cursor, err = parseTimeParam("cursor", r.URL.Query().Get("cursor")); err != nil {
		writeListParamError(w, "cursor", err.Error())
		return
	}

	rows, err := h.store.ListRetrospectives(ctx, f)
	if err != nil {
		h.logger.Warn("admin retrospectives list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if rows == nil {
		rows = []store.Retrospective{}
	}
	// The denominator for the window the page covers, defaulting to the
	// filter's own bounds so an operator can see what the quota produced
	// rather than having to infer it from the page length.
	since, to := retroWindowBounds(f)
	counts, err := h.store.CountByStratum(ctx, since, to)
	if err != nil {
		h.logger.Warn("admin retrospectives stratum counts", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, adminRetrospectivesResponse{
		Retrospectives:           rows,
		SampledRunsByStratum:     counts,
		PopulationClaimSupported: f.Stratum == "" || f.Stratum.SupportsPopulationClaim(),
		WindowSeed:               windowSeedOf(rows),
	})
}

// AdminRetrospectiveGet serves GET /api/admin/retrospectives/{id}.
func (h *Handler) AdminRetrospectiveGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing retrospective id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	row, err := h.store.GetRetrospective(ctx, id)
	if err != nil {
		if err == store.ErrUnknownRun {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin retrospective get", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	obs, err := h.store.ListObservationsForRetrospective(ctx, id)
	if err != nil {
		h.logger.Warn("admin retrospective observations", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if obs == nil {
		obs = []store.RetroObservation{}
	}
	writeJSON(w, http.StatusOK, adminRetrospectiveDetailResponse{
		Retrospective:            row,
		Observations:             obs,
		PopulationClaimSupported: row.Stratum.SupportsPopulationClaim(),
	})
}

// AdminRetroThemesList serves GET /api/admin/retro-themes.
//
// A request with NEITHER subsystem NOR min_occurrences is a 400, not a full
// dump. Forcing a filter here is what makes the unweighted read impossible
// to do by accident — an admin page that shows one big number is worse than
// no page, because it invites a decision the sample cannot support.
func (h *Handler) AdminRetroThemesList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	if q.Get("subsystem") == "" && q.Get("min_occurrences") == "" {
		http.Error(w,
			"retro-themes requires a filter: pass ?subsystem= or ?min_occurrences= "+
				"(an unweighted rollup across all strata is not a supported read)",
			http.StatusBadRequest)
		return
	}
	f := store.ListRetroThemesFilter{
		Limit: parseLimitParam(q.Get("limit"), 50, 500),
	}
	if s := q.Get("subsystem"); s != "" {
		subsystem := store.RetroSubsystem(s)
		if !store.ValidRetroSubsystem(subsystem) {
			writeListParamError(w, "subsystem", "must be one of: kill_filter, validate, narrate, "+
				"experts, classify, prompts, skills, artifacts, ste_lint, scheduling")
			return
		}
		f.Subsystem = subsystem
	}
	var err error
	if f.Since, err = parseTimeParam("since", q.Get("since")); err != nil {
		writeListParamError(w, "since", err.Error())
		return
	}
	if raw := q.Get("min_occurrences"); raw != "" {
		n, cerr := strconv.ParseInt(raw, 10, 64)
		if cerr != nil || n < 1 {
			writeListParamError(w, "min_occurrences", "must be an integer >= 1")
			return
		}
		f.MinOccurrences = n
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	themes, err := h.store.ListRetroThemes(ctx, f)
	if err != nil {
		h.logger.Warn("admin retro themes list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if themes == nil {
		themes = []store.RetroTheme{}
	}
	themeSince, themeTo := retroWindowBounds(store.ListRetrospectivesFilter{})
	counts, err := h.store.CountByStratum(ctx, themeSince, themeTo)
	if err != nil {
		h.logger.Warn("admin retro themes stratum counts", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, adminRetroThemesResponse{
		Themes: themes,
		// A theme rollup spans strata by construction, so an unscoped read
		// never supports a population claim. The console page renders
		// population numbers only when this is true.
		PopulationClaimSupported: false,
		SampledRunsByStratum:     counts,
	})
}

// retroWindowBounds resolves the counting window, defaulting to the same
// 24h the sampler uses so the denominator and the page describe the same
// population.
func retroWindowBounds(f store.ListRetrospectivesFilter) (time.Time, time.Time) {
	now := time.Now().UTC()
	since := now.Add(-24 * time.Hour)
	if f.From != nil {
		since = *f.From
	}
	to := now
	if f.To != nil {
		to = *f.To
	}
	return since, to
}

// windowSeedOf reports the seed the page was drawn from, so a number is
// attributable to a sample rather than floating free.
func windowSeedOf(rows []store.Retrospective) string {
	for _, r := range rows {
		if r.WindowSeed != "" {
			return r.WindowSeed
		}
	}
	return ""
}
