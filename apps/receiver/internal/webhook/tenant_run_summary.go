package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const tenantSummaryInputLimit = 256 << 10

var errInvalidTenantSummary = errors.New("invalid stored summary")

// TenantRunSummary serves the current run's persisted, member-facing summary.
// main.go composes the live membership gate before this handler.
func (h *Handler) TenantRunSummary(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID, runID := r.PathValue("id"), r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing tenant or run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.assertRunInTenant(ctx, runID, tenantID); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		// Do not echo or log driver errors: they can carry stored values.
		h.logger.Warn("tenant summary run lookup failed")
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	summary, err := h.store.GetPRSummary(ctx, runID)
	if errors.Is(err, store.ErrUnknownPRSummary) {
		http.Error(w, "summary not found", http.StatusNotFound)
		return
	}
	if err != nil {
		h.logger.Warn("tenant summary lookup failed")
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Check the summary row too. A mismatched persisted row is never a source
	// of tenant data, even if the run ownership check already passed.
	if summary.RunID != runID || summary.TenantID != tenantID {
		http.Error(w, "summary not found", http.StatusNotFound)
		return
	}
	out, err := tenantRunSummaryProjection(summary)
	if err != nil {
		h.logger.Warn("tenant summary projection failed")
		http.Error(w, "invalid stored summary", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}

// tenantRunSummaryProjection decodes string-backed JSON columns into the
// generated allowlist. Unknown fields (including err and prompt) cannot reach
// the response. Invalid data fails before any response bytes are written.
func tenantRunSummaryProjection(su store.PRSummary) (openapi.TenantRunSummary, error) {
	out := openapi.TenantRunSummary{}
	size := len(su.RunID) + len(su.HeadSHA) + len(su.Verdict) + len(su.Narrative) +
		len(su.Classification) + len(su.Lenses) + len(su.FindingsBySeverity) +
		len(su.FilesTouched) + len(su.CoverageGaps) + len(su.FailedExperts)
	if size > tenantSummaryInputLimit || !validSummaryText(su.RunID, 256) ||
		!validSummaryText(su.HeadSHA, 128) || !validSummaryText(su.Verdict, 128) ||
		!validSummaryText(su.Narrative, 65536) {
		return out, errInvalidTenantSummary
	}
	out.RunId, out.HeadSha, out.Verdict = su.RunID, su.HeadSHA, withholdSummaryText(su.Verdict)
	out.Narrative = withholdSummaryText(su.Narrative)
	out.Lenses.Run, out.Lenses.Failed, out.Lenses.Skipped = []string{}, []string{}, []string{}
	out.FindingsBySeverity = map[string]int{}
	out.CoverageGaps = []string{}
	out.FailedExperts = []struct {
		Name string `json:"name"`
	}{}
	var counts map[string]*int
	for _, column := range []struct {
		raw string
		out any
	}{
		{string(su.Classification), &out.Classification},
		{su.Lenses, &out.Lenses},
		{su.FindingsBySeverity, &counts},
		{su.FilesTouched, &out.FilesTouched},
		{su.CoverageGaps, &out.CoverageGaps},
		{su.FailedExperts, &out.FailedExperts},
	} {
		// NULL columns are absent, not parse errors. Non-empty JSON must have
		// the expected type; double-encoded strings are not silently repaired.
		if raw := strings.TrimSpace(column.raw); raw != "" && raw != "null" {
			if err := json.Unmarshal([]byte(raw), column.out); err != nil {
				return openapi.TenantRunSummary{}, errInvalidTenantSummary
			}
		}
	}
	if cls := out.Classification; cls != nil {
		if !validSummaryIdentifier(cls.Type) || !validSummaryIdentifier(cls.Confidence) {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
	}
	for _, names := range [][]string{out.Lenses.Run, out.Lenses.Failed, out.Lenses.Skipped} {
		if names == nil || len(names) > 128 {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
		for _, name := range names {
			if !validSummaryIdentifier(name) {
				return openapi.TenantRunSummary{}, errInvalidTenantSummary
			}
		}
	}
	for severity, count := range counts {
		switch severity {
		case "blocking", "follow-up", "optional", "info", "critical", "high", "medium", "low":
		default:
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
		if count == nil || *count < 0 || *count > 1000000 {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
		out.FindingsBySeverity[severity] = *count
	}
	if files := out.FilesTouched; files != nil {
		if len(*files) > 2048 {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
		for _, file := range *files {
			// BOOP-496: paths use the path-shaped detection so a
			// 40+ character alphanum run in `packages/.../file` does
			// not false-positive as a credential. Named-vendor
			// patterns (sk-, ghp_, AKIA, JWT, BEGIN PRIVATE KEY,
			// credential-bearing URLs) still withhold.
			if file == "" || !validSummaryText(file, 512) || withholdPathText(file) != file {
				return openapi.TenantRunSummary{}, errInvalidTenantSummary
			}
		}
	}
	if len(out.CoverageGaps) > 128 || len(out.FailedExperts) > 128 {
		return openapi.TenantRunSummary{}, errInvalidTenantSummary
	}
	for i, gap := range out.CoverageGaps {
		if gap == "" || !validSummaryText(gap, 2048) {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
		// The runner includes the raw exception after "expert ... skipped:".
		// Preserve the coverage signal, never the diagnostic suffix.
		if strings.HasPrefix(gap, "expert ") && strings.Contains(gap, " skipped:") {
			out.CoverageGaps[i] = "An expert did not complete."
		} else {
			out.CoverageGaps[i] = withholdSummaryText(gap)
		}
	}
	for _, expert := range out.FailedExperts {
		if !validSummaryIdentifier(expert.Name) {
			return openapi.TenantRunSummary{}, errInvalidTenantSummary
		}
	}
	// Failed narrator fallbacks embed raw exceptions in narrative markdown.
	// Failed expert reviews can repeat those exceptions in generated prose.
	if len(out.FailedExperts) > 0 || strings.Contains(strings.ToLower(su.Narrative), "narrator error") {
		out.Narrative = "Summary prose is unavailable for this run. See findings and coverage for available results."
	}
	return out, nil
}

func validSummaryText(value string, max int) bool {
	return len(value) <= max && utf8.ValidString(value) && !strings.ContainsRune(value, '\x00')
}

func validSummaryIdentifier(value string) bool {
	if value == "" || !validSummaryText(value, 128) || withholdSummaryText(value) != value {
		return false
	}
	for _, c := range value {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("._:-", c)) {
			return false
		}
	}
	return true
}
