package webhook

// BOOP-122: GET /api/tenants/{id}/prs/{owner}/{repo}/{number} —
// one endpoint that answers the whole PR view, so the page is one
// fetch instead of four. The live GitHub fetch is best-effort: a
// PR page that 502s because GitHub had a bad minute is worse than
// one showing four-minute-old facts, so a failed fetch serves the
// cached row with github_fresh: false and a 200.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantPRDetailResponse is the body of the PR detail endpoint.
// The `pr` block is the detail projection — the list's
// TenantPRResponse plus the BOOP-119 fact columns the header
// renders. Deliberately omitted: tenant_id (the path scopes it)
// and base_sha (clone plumbing, not a header concern).
//
// findings carries every pr_findings row for the PR — open AND
// resolved — so the detail view can show what closed a finding
// and which run did it (BOOP-129); the rollup carries the counts.
type TenantPRDetailResponse struct {
	PR              TenantPRDetailPR          `json:"pr"`
	GitHubFresh     bool                      `json:"github_fresh"`
	Runs            []TenantRunResponse       `json:"runs"`
	FindingsRollup  store.PRFindingsRollup    `json:"findings_rollup"`
	TelemetryRollup store.PRTelemetryRollup   `json:"telemetry_rollup"`
	Findings        []TenantPRFindingResponse `json:"findings"`
	// BOOP-129 review F1: findings caps at the 200 newest-seen
	// rows while FindingsRollup counts every row on the PR, so a
	// long-lived PR can serve a shorter array than the counts
	// imply. This flag is keyed off the rollup — true means the
	// array is truncated and the rollup is the whole truth.
	FindingsTruncated bool `json:"findings_truncated"`
	// BOOP-129 review #2 O2: the denominator for the flag, so a
	// consumer renders "showing 200 of N" without summing the
	// rollup.
	FindingsTotal int64 `json:"findings_total"`
}

// TenantPRDetailPR is the detail header's projection of the prs
// row: the feed's fields plus the BOOP-119 GitHub facts. Nil
// pointers (draft/mergeable/counts/timestamps) mean "not fetched
// yet" — the header renders those as unknown, not as zero.
type TenantPRDetailPR struct {
	TenantPRResponse
	Body               string     `json:"body,omitempty"`
	Draft              *bool      `json:"draft,omitempty"`
	Mergeable          *bool      `json:"mergeable,omitempty"`
	MergeableState     string     `json:"mergeable_state,omitempty"`
	Additions          *int       `json:"additions,omitempty"`
	Deletions          *int       `json:"deletions,omitempty"`
	ChangedFiles       *int       `json:"changed_files,omitempty"`
	Commits            *int       `json:"commits,omitempty"`
	ReviewComments     *int       `json:"review_comments,omitempty"`
	Labels             []string   `json:"labels,omitempty"`
	RequestedReviewers []string   `json:"requested_reviewers,omitempty"`
	AuthorAssociation  string     `json:"author_association,omitempty"`
	MergedAt           *time.Time `json:"merged_at,omitempty"`
	ClosedAt           *time.Time `json:"closed_at,omitempty"`
	GitHubUpdatedAt    *time.Time `json:"github_updated_at,omitempty"`
	FirstReviewedAt    *time.Time `json:"first_reviewed_at,omitempty"`
}

// TenantPRFindingResponse is one pr_findings row in any state —
// open, resolved, not-verifiable — on the detail page's
// filterable table (the state column and findings_rollup carry
// the lifecycle; resolved rows also carry ResolvedRunID). Lens
// and severity are the BOOP-128 tag dimensions;
// posted_comment_id links out to the GitHub discussion.
type TenantPRFindingResponse struct {
	Fingerprint     string `json:"fingerprint"`
	Lens            string `json:"lens"`
	Severity        string `json:"severity"`
	Path            string `json:"path,omitempty"`
	Line            int64  `json:"line,omitempty"`
	Headline        string `json:"headline"`
	Rationale       string `json:"rationale"`
	State           string `json:"state"`
	FirstSeenAt     string `json:"first_seen_at,omitempty"`
	FirstSeenRunID  string `json:"first_seen_run_id,omitempty"`
	LastSeenAt      string `json:"last_seen_at,omitempty"`
	LastSeenRunID   string `json:"last_seen_run_id,omitempty"`
	ResolvedRunID   string `json:"resolved_run_id,omitempty"`
	PostedCommentID int64  `json:"posted_comment_id,omitempty"`
}

// TenantPRDetail serves GET
// /api/tenants/{id}/prs/{owner}/{repo}/{number} (BOOP-122).
// RBAC: tenant member — the same gate as the PRs feed, so a
// non-member gets the middleware's 403 and a PR belonging to
// another tenant is simply unknown (404, matching
// assertRunInTenant's cross-tenant shape).
//
// The live fetch updates the BOOP-119 fact columns when GitHub
// answers, so every page view is also the cheapest freshness
// pass; the stamp never touches last_seen_at, so the feed's sort
// does not move because someone opened the page.
func (h *Handler) TenantPRDetail(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	owner := r.PathValue("owner")
	repo := r.PathValue("repo")
	numberStr := r.PathValue("number")
	if tenantID == "" || owner == "" || repo == "" || numberStr == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	number, err := strconv.Atoi(numberStr)
	if err != nil || number <= 0 {
		http.Error(w, "invalid PR number", http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	// The cached row is the answer's backbone; a cross-tenant
	// probe lands here as unknown (the key includes the path
	// tenant) and 404s before any GitHub call is spent.
	cached, err := h.store.GetPR(ctx, tenantID, owner, repo, number)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPR) {
			http.Error(w, "unknown pr", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant pr detail", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	githubFresh := false
	if h.ghClient != nil {
		if tenant, terr := h.store.GetTenant(ctx, tenantID); terr == nil && tenant.GitHubAppID != nil {
			client := h.ghClient.ClientFor(*tenant.GitHubAppID)
			if pr, ferr := client.FetchPullRequest(ctx, owner, repo, number); ferr == nil {
				// Stamp the fetched facts; a stamp failure is a
				// store problem, not a freshness problem — the
				// response still carries what GitHub just said.
				draft := pr.Draft
				if serr := h.store.StampPRGitHubFacts(ctx, tenantID, owner, repo, number, store.PRGitHubFacts{
					Body:               pr.Body,
					Draft:              &draft,
					Mergeable:          pr.Mergeable,
					MergeableState:     pr.MergeableState,
					Additions:          &pr.Additions,
					Deletions:          &pr.Deletions,
					ChangedFiles:       &pr.ChangedFiles,
					Commits:            &pr.Commits,
					ReviewComments:     &pr.ReviewComments,
					Labels:             pr.Labels,
					RequestedReviewers: pr.RequestedReviewers,
					AuthorAssociation:  pr.AuthorAssociation,
					MergedAt:           pr.MergedAt,
					ClosedAt:           pr.ClosedAt,
					GitHubUpdatedAt:    pr.UpdatedAt,
				}); serr != nil && !errors.Is(serr, store.ErrUnknownPR) {
					h.logger.Warn("tenant pr detail stamp", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", serr)
				}
				if fresh, gerr := h.store.GetPR(ctx, tenantID, owner, repo, number); gerr == nil {
					cached = fresh
				}
				githubFresh = true
			} else {
				// GitHub slow or down: the cached row answers, and
				// github_fresh says so. Logged — a silent fallback
				// hides an outage.
				h.logger.Warn("tenant pr detail fetch", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", ferr)
			}
		}
	}

	runs, err := h.store.ListRunsForPR(ctx, tenantID, owner, repo, number, 200)
	if err != nil {
		h.logger.Warn("tenant pr detail runs", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	runsOut := make([]TenantRunResponse, 0, len(runs))
	for _, rt := range runs {
		runsOut = append(runsOut, newTenantRunResponse(rt))
	}

	rollup, err := h.store.PRFindingsRollup(ctx, tenantID, owner, repo, number)
	if err != nil {
		h.logger.Warn("tenant pr detail findings rollup", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	telemetry, err := h.store.PRTelemetryRollup(ctx, tenantID, owner, repo, number)
	if err != nil {
		h.logger.Warn("tenant pr detail telemetry rollup", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	findings, err := h.store.ListPRFindings(ctx, tenantID, owner, repo, number, "", 200)
	if err != nil {
		h.logger.Warn("tenant pr detail findings", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	findingsOut := make([]TenantPRFindingResponse, 0, len(findings))
	for _, f := range findings {
		findingsOut = append(findingsOut, TenantPRFindingResponse{
			Fingerprint:     f.Fingerprint,
			Lens:            f.Lens,
			Severity:        f.Severity,
			Path:            f.Path,
			Line:            f.Line,
			Headline:        f.Headline,
			Rationale:       f.Rationale,
			State:           string(f.State),
			FirstSeenAt:     rfc3339OrNull(f.FirstSeenAt),
			FirstSeenRunID:  f.FirstSeenRunID,
			LastSeenAt:      rfc3339OrNull(f.LastSeenAt),
			LastSeenRunID:   f.LastSeenRunID,
			ResolvedRunID:   f.ResolvedRunID,
			PostedCommentID: f.PostedCommentID,
		})
	}

	// F1: the rollup counts every pr_findings row on the PR;
	// the array caps at the 200 newest-seen. Keying the flag off
	// the rollup means no second query.
	findingsTotal := int64(0)
	for _, n := range rollup.ByState {
		findingsTotal += n
	}
	writeJSON(w, http.StatusOK, TenantPRDetailResponse{
		PR:                newTenantPRDetailPR(cached),
		GitHubFresh:       githubFresh,
		Runs:              runsOut,
		FindingsRollup:    rollup,
		TelemetryRollup:   telemetry,
		Findings:          findingsOut,
		FindingsTruncated: findingsTotal > int64(len(findingsOut)),
		FindingsTotal:     findingsTotal,
	})
}

// newTenantPRDetailPR projects the store row onto the detail
// header's DTO. The BOOP-119 pointer columns pass through
// directly so nil stays "not fetched yet".
func newTenantPRDetailPR(p store.PR) TenantPRDetailPR {
	return TenantPRDetailPR{
		TenantPRResponse:   newTenantPRResponse(p),
		Body:               p.Body,
		Draft:              p.Draft,
		Mergeable:          p.Mergeable,
		MergeableState:     p.MergeableState,
		Additions:          p.Additions,
		Deletions:          p.Deletions,
		ChangedFiles:       p.ChangedFiles,
		Commits:            p.Commits,
		ReviewComments:     p.ReviewComments,
		Labels:             p.Labels,
		RequestedReviewers: p.RequestedReviewers,
		AuthorAssociation:  p.AuthorAssociation,
		MergedAt:           p.MergedAt,
		ClosedAt:           p.ClosedAt,
		GitHubUpdatedAt:    p.GitHubUpdatedAt,
		FirstReviewedAt:    p.FirstReviewedAt,
	}
}

// rfc3339OrNull renders a finding timestamp as RFC3339Nano, or ""
// when the stamp is absent (a row written before its first-seen
// anchor existed).
func rfc3339OrNull(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

// --- the PR-scope fix prompt (BOOP-481) ---

// fixPromptSeverityLadder is the canonical severity order the
// prompt orders by and the severity filter validates against —
// the runner's SEVERITY_ORDER (apps/runner/src/types.ts), spelled
// once here.
var fixPromptSeverityLadder = []string{"blocking", "follow-up", "optional", "info"}

// validFixPromptState is the PR-scope state whitelist. Empty means
// the default (open); anything not listed is a 400 naming the field.
func validFixPromptState(s string) bool {
	switch s {
	case "", "open", "resolved", "not-verifiable", "all":
		return true
	}
	return false
}

// parseFixPromptSeverities parses the comma-separated severity
// filter. Empty means every severity; each named element must be on
// the canonical ladder or the parse fails naming the offender (the
// BOOP-76 400 shape's message half). The echo comes back in
// canonical order regardless of how the caller spelled it, so the
// same filter always echoes the same way.
func parseFixPromptSeverities(raw string) ([]string, error) {
	if raw == "" {
		return slices.Clone(fixPromptSeverityLadder), nil
	}
	wanted := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		sev := strings.TrimSpace(part)
		if !slices.Contains(fixPromptSeverityLadder, sev) {
			return nil, fmt.Errorf("unknown severity %q (must be a comma-separated subset of: %s)",
				sev, strings.Join(fixPromptSeverityLadder, ", "))
		}
		wanted[sev] = true
	}
	kept := make([]string, 0, len(wanted))
	for _, sev := range fixPromptSeverityLadder {
		if wanted[sev] {
			kept = append(kept, sev)
		}
	}
	return kept, nil
}

// fixPromptPRFetchCap is the PR-scope fetch ceiling — the same
// 200-newest-seen cap the detail view's findings array has. The
// state and severity filters run IN the query (review B1 on
// BOOP-481), so the cap lands on the matching set; when the
// matching set fills the cap, a COUNT decides truncated exactly.
const fixPromptPRFetchCap = 200

// TenantPRFixPrompt serves GET
// /api/tenants/{id}/prs/{owner}/{repo}/{number}/fix-prompt
// (BOOP-481). RBAC: tenant member — the same gate as the PRs
// feed and the detail view above; a PR belonging to another
// tenant is simply unknown (404, the cross-tenant shape the
// detail endpoint's GetPR key gives).
//
// The rows come from pr_findings across every review of the PR
// (BOOP-120/301 — the rows carry the verbatim snippet). Both
// filters apply in the query, so the fetch cap can never silently
// hide a matching finding behind a non-matching newer one: when
// the matching set fills the cap, CountPRFindingsFiltered decides
// truncated exactly and the coverage counts say what is unnamed.
// The total comes from the rollup, which counts every row on the
// PR regardless of the filter — the pre-filter universe the
// counts speak against.
//
// Like the run-scope handler, the pr_summaries read is part of the
// answer: an unexpected failure there is a store failure and 500s;
// a missing row (no run has summarized this PR yet) renders the
// prompt without the summary block.
func (h *Handler) TenantPRFixPrompt(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	owner := r.PathValue("owner")
	repo := r.PathValue("repo")
	numberStr := r.PathValue("number")
	if tenantID == "" || owner == "" || repo == "" || numberStr == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	number, err := strconv.Atoi(numberStr)
	if err != nil || number <= 0 {
		http.Error(w, "invalid PR number", http.StatusBadRequest)
		return
	}
	state := r.URL.Query().Get("state")
	if !validFixPromptState(state) {
		writeListParamError(w, "state", "must be one of: open, resolved, not-verifiable, all")
		return
	}
	if state == "" {
		state = "open"
	}
	severities, err := parseFixPromptSeverities(r.URL.Query().Get("severity"))
	if err != nil {
		writeListParamError(w, "severity", err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	// The cached row is the answer's backbone; a cross-tenant
	// probe lands here as unknown (the key includes the path
	// tenant) and 404s before any read is spent.
	cached, err := h.store.GetPR(ctx, tenantID, owner, repo, number)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPR) {
			http.Error(w, "unknown pr", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant pr fix prompt", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// The filters ride the query: the cap applies to the matching
	// set, so a non-matching newer row can never push a matching
	// older one past the ceiling (review B1).
	stateArg := store.PRFindingState("")
	if state != "all" {
		stateArg = store.PRFindingState(state)
	}
	rows, err := h.store.ListPRFindingsFiltered(ctx, tenantID, owner, repo, number, stateArg, severities, fixPromptPRFetchCap)
	if err != nil {
		h.logger.Warn("tenant pr fix prompt findings", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	kept := make([]FixPromptFinding, 0, len(rows))
	for _, f := range rows {
		kept = append(kept, fixPromptFindingFromPR(f))
	}

	// Total is every pr_findings row on the PR — the rollup counts
	// all rows regardless of the filter, so the coverage counts
	// speak against the pre-filter universe, the same numbers the
	// run scope reports.
	rollup, err := h.store.PRFindingsRollup(ctx, tenantID, owner, repo, number)
	if err != nil {
		h.logger.Warn("tenant pr fix prompt rollup", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	total := 0
	for _, n := range rollup.ByState {
		total += int(n)
	}
	// A filled cap is ambiguous — the matching set may have more.
	// The exact answer costs one indexed COUNT, and only then.
	truncated := false
	if len(rows) >= fixPromptPRFetchCap {
		matched, cerr := h.store.CountPRFindingsFiltered(ctx, tenantID, owner, repo, number, stateArg, severities)
		if cerr != nil {
			h.logger.Warn("tenant pr fix prompt count", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", cerr)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		truncated = matched > len(rows)
	}
	counts := FixPromptCounts{
		Total:     total,
		Included:  len(rows),
		Excluded:  total - len(rows),
		Truncated: truncated,
	}

	var summary *FixPromptSummary
	su, err := h.store.LatestPRSummary(ctx, tenantID, owner, repo, number)
	switch {
	case err == nil:
		summary = fixPromptSummaryFromStore(su)
	case errors.Is(err, store.ErrUnknownPRSummary):
		// No run has summarized this PR yet — the prompt renders
		// without it.
	default:
		h.logger.Warn("tenant pr fix prompt summary", "tenant", tenantID, "pr", fmt.Sprintf("%s/%s#%d", owner, repo, number), "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	now := time.Now().UTC()
	prompt, ordered := renderFixPrompt(FixPromptHeader{
		Scope:       FixPromptScopePR,
		Owner:       owner,
		Repo:        repo,
		PRNumber:    number,
		HeadSHA:     cached.HeadSHA,
		State:       state,
		Severities:  severities,
		Counts:      counts,
		GeneratedAt: now,
	}, summary, kept)

	out := make([]openapi.TenantPRFixPromptFinding, 0, len(ordered))
	for _, f := range ordered {
		row := openapi.TenantPRFixPromptFinding{
			Fingerprint: f.Fingerprint,
			Lens:        f.Lens,
			Severity:    f.Severity,
			Path:        f.Path,
			Line:        f.Line,
			Headline:    f.Headline,
			Rationale:   f.Rationale,
			State:       openapi.TenantPRFixPromptFindingState(f.State),
		}
		if f.Snippet != "" {
			snippet := f.Snippet
			row.Snippet = &snippet
		}
		if f.FindingKey != "" {
			key := f.FindingKey
			row.FindingKey = &key
		}
		if f.LastSeenRunID != "" {
			runID := f.LastSeenRunID
			row.LastSeenRunId = &runID
		}
		if seen := rfc3339OrNull(f.LastSeenAt); seen != "" {
			row.LastSeenAt = &seen
		}
		out = append(out, row)
	}
	resp := openapi.TenantPRFixPromptResponse{
		Owner:       owner,
		Repo:        repo,
		PrNumber:    number,
		State:       openapi.TenantPRFixPromptResponseState(state),
		Severity:    severityEcho(severities),
		Summary:     fixPromptSummaryOut(summary),
		Findings:    out,
		Counts:      openapi.FixPromptCounts{Total: counts.Total, Included: counts.Included, Excluded: counts.Excluded},
		Truncated:   truncated,
		Prompt:      prompt,
		GeneratedAt: now,
	}
	if cached.HeadSHA != "" {
		sha := cached.HeadSHA
		resp.HeadSha = &sha
	}
	writeJSON(w, http.StatusOK, resp)
}

// fixPromptFindingFromPR projects one pr_findings row into the
// renderer's scope-neutral shape. The row's empty-string path and
// zero line mean "not anchored" — they wrap into nils so the echo
// keeps absent distinct from zero (the detail table's convention).
func fixPromptFindingFromPR(f store.PRFinding) FixPromptFinding {
	out := FixPromptFinding{
		Fingerprint:   f.Fingerprint,
		FindingKey:    f.FindingKey,
		Lens:          f.Lens,
		Severity:      f.Severity,
		Headline:      f.Headline,
		Rationale:     f.Rationale,
		Snippet:       f.Snippet,
		State:         string(f.State),
		LastSeenRunID: f.LastSeenRunID,
		LastSeenAt:    f.LastSeenAt,
	}
	if f.Path != "" {
		path := f.Path
		out.Path = &path
	}
	if f.Line != 0 {
		line := int(f.Line)
		out.Line = &line
	}
	return out
}

// severityEcho builds the response's severity array: the applied
// filter, in canonical order, as the generated enum values.
func severityEcho(severities []string) []openapi.TenantPRFixPromptResponseSeverity {
	out := make([]openapi.TenantPRFixPromptResponseSeverity, 0, len(severities))
	for _, s := range severities {
		out = append(out, openapi.TenantPRFixPromptResponseSeverity(s))
	}
	return out
}
