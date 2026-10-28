package webhook

// Per-finding endpoints (findings, reactions,
// bot_findings, prior-findings, kill-filter ratio).
//
// Every endpoint here gates on X-BOOP-Runner-Token via
// checkJobToken (BOOP-13). The runner POSTs findings at end of
// run; the receiver also records inbound GitHub reaction
// webhooks (handler in handler.go). GET endpoints serve
// the per-run detail page in the web UIs and the cross-bot
// comparison view.
//
// All endpoints are runner-only on POST (the runner is
// the source of truth for findings; the receiver is the
// sink). GET endpoints are open within the cluster
// (same auth model as the rest of /api/*).

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// findingsRequest is the body of POST /api/runs/:id/findings.
// The runner posts one batch per run (replace semantics).
// The dedup happens at the SQL level via the
// UNIQUE(run_id, id) constraint.
type findingsRequest struct {
	Findings []findingRequestItem `json:"findings"`
}

type findingRequestItem struct {
	ID       string  `json:"id"`
	Lens     string  `json:"lens"`
	Severity string  `json:"severity"`
	Kind     string  `json:"kind,omitempty"`
	Path     *string `json:"path,omitempty"`
	Line     *int    `json:"line,omitempty"`
	// BOOP-301: the verbatim anchored snippet, used to derive the
	// line-independent pr_findings key and saved for re-anchoring. Optional
	// on the wire — a runner
	// predating the field sends none and the row keeps its v1 key.
	Snippet         *string `json:"snippet,omitempty"`
	Headline        string  `json:"headline"`
	Rationale       string  `json:"rationale"`
	Posted          bool    `json:"posted"`
	PostedCommentID *int64  `json:"posted_comment_id,omitempty"`
	RejectedReason  *string `json:"rejected_reason,omitempty"`
	// BOOP-96. Optional on the wire: a runner predating the field sends
	// only rejected_reason and the store derives the stage from its prefix
	// (store.RejectStageFromReason). Absent means "the runner did not say".
	RejectStage *string `json:"reject_stage,omitempty"`
	// BOOP-97. Both optional: a runner predating the field sends neither,
	// and the store then writes NULL/'' rather than a placeholder. An
	// unrecognized validator_verdict is dropped, not coerced — see
	// store.ValidValidatorVerdict.
	ValidatorReason  *string `json:"validator_reason,omitempty"`
	ValidatorVerdict string  `json:"validator_verdict,omitempty"`
	// BOOP-317. Optional: a runner predating the adversary pass sends
	// neither, and the row keeps NULL/''. A kept finding also sends no
	// verdict — "no opinion" is not "agreed".
	AdversaryVerdict string `json:"adversary_verdict,omitempty"`
	AdversaryReason  string `json:"adversary_reason,omitempty"`
}

// RecordFindings handles POST /api/runs/:id/findings.
// The runner posts one batch per run. The receiver
// REPLACES the per-run rows so a re-run lands on the
// same shape.
//
// Auth is the same X-BOOP-Runner-Token shared with the
// other runner endpoints. A not-yet-persisted run
// triggers a FK violation (findings.run_id REFERENCES
// runs.id); we return 202 so the runner's retry loop
// catches up on the next stage transition.
func (h *Handler) RecordFindings(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	// BOOP-13: per-Job token gate.
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body findingsRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	rows := make([]store.Finding, 0, len(body.Findings))
	for _, f := range body.Findings {
		if f.ID == "" {
			http.Error(w, "finding id is required", http.StatusBadRequest)
			return
		}
		// BOOP-97: drop an unrecognized verdict here rather than letting it
		// reach the column. A retrospective must not read a verdict the
		// validator never returned, and one bad row should not fail the
		// other nineteen in the batch.
		verdict := f.ValidatorVerdict
		if verdict != "" && !store.ValidValidatorVerdict(verdict) {
			h.logger.Warn("record findings: dropping unknown validator_verdict",
				"id", f.ID, "verdict", verdict)
			verdict = ""
		}
		// BOOP-317: the adversary column is a filter key too; an unknown
		// value is dropped with a warning, not trusted.
		adversaryVerdict := f.AdversaryVerdict
		if adversaryVerdict != "" && !store.ValidAdversaryVerdict(adversaryVerdict) {
			h.logger.Warn("record findings: dropping unknown adversary_verdict",
				"id", f.ID, "verdict", adversaryVerdict)
			adversaryVerdict = ""
		}
		rows = append(rows, store.Finding{
			ID:               f.ID,
			Lens:             f.Lens,
			Severity:         f.Severity,
			Kind:             f.Kind,
			Path:             f.Path,
			Line:             f.Line,
			Snippet:          f.Snippet,
			Headline:         f.Headline,
			Rationale:        f.Rationale,
			Posted:           f.Posted,
			PostedCommentID:  f.PostedCommentID,
			RejectedReason:   f.RejectedReason,
			RejectStage:      f.RejectStage,
			ValidatorReason:  f.ValidatorReason,
			ValidatorVerdict: verdict,
			AdversaryVerdict: adversaryVerdict,
			AdversaryReason:  f.AdversaryReason,
		})
	}
	if err := h.store.ReplaceFindings(r.Context(), id, rows); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record findings: run not yet persisted, runner should retry on next stage", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record findings", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Populate the Prometheus counters from this batch.
	// Per-finding increments happen here (one inc per
	// finding, posted vs rejected distinguished) so the
	// "kill filter ratio" panel reads from
	// the /metrics scrape.
	for _, f := range rows {
		h.CounterAccess().IncFindingEmitted(f.Lens, f.Severity)
		if f.Posted {
			h.CounterAccess().IncFindingPosted(f.Lens, f.Severity)
		} else if f.RejectedReason != nil {
			h.CounterAccess().IncFindingRejected(f.Lens, *f.RejectedReason)
		}
	}
	// BOOP-301: seed the PR-scoped rows from this batch. Without this,
	// pr_findings only exists after an operator backfill and the open
	// set (the re-review classification input) is empty in live
	// operation. Best-effort: a seed failure must not fail the findings
	// POST the runner already relies on.
	if seeded, err := h.store.SeedPRFindingsForRun(r.Context(), id, rows); err != nil {
		h.logger.Warn("record findings: pr_findings seed failed", "run", id, "err", err)
	} else if seeded > 0 {
		h.logger.Info("record findings: pr_findings seeded", "run", id, "rows", seeded)
	}
	// BOOP-125: map the run's posted inline comments to their
	// review-thread node ids. One paginated GraphQL query per
	// run, matched against each posted_comment_id, cached on the
	// pr_findings row — the mapping the resolution step needs
	// and the join nothing else can make.
	h.maybeMapReviewThreads(r.Context(), id, rows)
	w.WriteHeader(http.StatusNoContent)
}

// maybeMapReviewThreads is the BOOP-125 join: one paginated
// GraphQL query for the run's review threads, each thread's
// comments matched against the batch's posted_comment_ids, the
// node id cached on the matching pr_findings row. Best-effort by
// contract — the internal state is authoritative and the GitHub
// side is a mirror, so a failed query logs and the next run's
// findings POST tries again. Skipped silently when there is
// nothing to join (no posted comments), no tenant (legacy), or
// no installation (never onboarded).
func (h *Handler) maybeMapReviewThreads(ctx context.Context, runID string, rows []store.Finding) {
	var posted []store.Finding
	for _, f := range rows {
		if f.Posted && f.PostedCommentID != nil && f.Path != nil && f.Line != nil {
			posted = append(posted, f)
		}
	}
	if len(posted) == 0 {
		return
	}
	if h.ghClient == nil {
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil || run.TenantID == "" {
		// Legacy run (no tenant): there is no installation client
		// to query with, and a mapping failure must never fail
		// the findings POST the runner already relied on.
		return
	}
	tenant, err := h.store.GetTenant(ctx, run.TenantID)
	if err != nil || tenant.GitHubAppID == nil {
		return
	}
	client := h.ghClient.ClientFor(*tenant.GitHubAppID)
	threads, err := client.ListReviewThreads(ctx, run.Owner, run.Repo, run.PRNumber)
	if err != nil {
		h.logger.Warn("review thread map", "run", runID, "err", err)
		return
	}
	byComment := make(map[int64]boopgithub.ReviewThread, len(threads))
	for _, t := range threads {
		if t.IsResolved {
			continue
		}
		for _, id := range t.CommentIDs {
			// First thread wins for a duplicated comment id; two
			// findings on the same file are two distinct threads
			// with distinct comment ids, which is exactly the
			// case the ticket pins.
			if _, dup := byComment[id]; !dup {
				byComment[id] = t
			}
		}
	}
	mapped := 0
	for _, f := range posted {
		// BOOP-301: address the row by its line-independent key when
		// the runner sent a snippet, else by the v1 fingerprint.
		fingerprint := store.PRFindingFingerprint(f.Lens, *f.Path, int64(*f.Line), f.Headline)
		key := ""
		if f.Snippet != nil {
			key = store.PRFindingKey(f.Lens, *f.Path, *f.Snippet)
		}
		identity := store.PRFindingIdentity(fingerprint, key)
		t, ok := byComment[*f.PostedCommentID]
		if !ok {
			continue
		}
		if err := h.store.SetPRFindingThreadNode(ctx, run.TenantID, run.Owner, run.Repo, run.PRNumber, identity, t.NodeID, *f.PostedCommentID); err != nil {
			// A missing pr_findings row (the fingerprint never
			// seeded) is the expected shape for a PR before the
			// upgrade; log at debug-adjacent warn and continue.
			h.logger.Warn("review thread map stamp", "run", runID, "finding", f.ID, "err", err)
			continue
		}
		mapped++
	}
	if mapped > 0 {
		h.logger.Info("review thread map", "run", runID, "mapped", mapped, "threads", len(threads))
	}
}

// maybeResolveThreads is the BOOP-125 act: for every fixed
// verdict that resolved a pr_finding in this batch and carries a
// cached thread node id, resolve the review thread on GitHub.
// Two attempts with a short backoff — bounded, because this runs
// inside the runner's prior_findings POST and the internal state
// is already resolved either way. A permanent failure logs with
// the finding's fingerprint and stays resolved internally; the
// next run's fixed verdict for the same finding re-attempts.
func (h *Handler) maybeResolveThreads(ctx context.Context, runID string, transitions []store.PriorFindingTransition) {
	if len(transitions) == 0 || h.ghClient == nil {
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil || run.TenantID == "" {
		return
	}
	tenant, err := h.store.GetTenant(ctx, run.TenantID)
	if err != nil || tenant.GitHubAppID == nil {
		return
	}
	client := h.ghClient.ClientFor(*tenant.GitHubAppID)
	for _, tr := range transitions {
		if tr.Fingerprint == "" || tr.Status != store.PriorStatusFixed {
			continue
		}
		row, err := h.store.GetPRFinding(ctx, run.TenantID, run.Owner, run.Repo, run.PRNumber, tr.Fingerprint)
		if err != nil {
			continue
		}
		// Only the transition this run applied fires the
		// resolution — a row another run resolved is not ours to
		// re-resolve, and an un-resolved row (not-verifiable won)
		// has nothing to do.
		if row.State != store.PRFindingResolved || row.ResolvedRunID != runID {
			continue
		}
		if row.GitHubThreadNodeID == "" {
			// The mapping lands on the findings POST; a run whose
			// findings POST predates its classification POST
			// always has it. Absent here means the comment was
			// never mapped — log once and leave the row
			// internally resolved.
			h.logger.Warn("review thread resolve: no cached node id", "run", runID, "fingerprint", tr.Fingerprint)
			continue
		}
		if !row.GitHubResolvedAt.IsZero() {
			continue // already resolved on GitHub; a stamp would be noise
		}
		resolved := false
		for attempt := 0; attempt < 2 && !resolved; attempt++ {
			if attempt > 0 {
				select {
				case <-ctx.Done():
				case <-time.After(250 * time.Millisecond):
				}
			}
			isResolved, rerr := client.ResolveReviewThread(ctx, row.GitHubThreadNodeID)
			if rerr != nil {
				h.logger.Warn("review thread resolve", "run", runID, "fingerprint", tr.Fingerprint, "attempt", attempt+1, "err", rerr)
				continue
			}
			resolved = isResolved
		}
		if !resolved {
			// One failed expert must not erase the results around
			// it: the row stays resolved internally, the thread
			// stays open on GitHub, and the next fixed verdict
			// re-attempts.
			h.logger.Warn("review thread resolve: giving up after retries", "run", runID, "fingerprint", tr.Fingerprint, "node", row.GitHubThreadNodeID)
			continue
		}
		if err := h.store.MarkPRFindingGitHubResolved(ctx, run.TenantID, run.Owner, run.Repo, run.PRNumber, tr.Fingerprint); err != nil {
			h.logger.Warn("review thread resolve stamp", "run", runID, "fingerprint", tr.Fingerprint, "err", err)
		} else {
			h.logger.Info("review thread resolved", "run", runID, "fingerprint", tr.Fingerprint)
		}
	}
}

// ListFindings handles GET /api/runs/:id/findings. Returns
// every finding (posted + kill-filter rejected) for the
// run, ordered per ListFindings in the store package.
// Open within the cluster (same auth model as the rest
// of /api/*).
func (h *Handler) ListFindings(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	findings, err := h.store.ListFindings(r.Context(), id)
	if err != nil {
		h.logger.Warn("list findings", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Findings []store.Finding `json:"findings"`
	}{Findings: findings})
}

// priorFindingsRequest is the body of GET
// /api/runs/:id/prior-findings. The runner's
// prior-findings sub-stage fetches this on re-review to
// know what the prior run flagged, then classifies each
// against the new HEAD. Returns the prior run's findings
// (posted + kill-filter rejected) for the same PR
// (owner + repo + pr_number) excluding the current run.
func (h *Handler) PriorFindings(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	// BOOP-13: per-Job token gate.
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	run, err := h.store.GetRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("prior findings: get run", "id", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// BOOP-123: the classification input is the OPEN pr_findings
	// set for the PR — it shrinks as findings resolve, so
	// classification gets cheaper over a PR's life rather than
	// re-walking the whole history. Each row carries its
	// fingerprint so the classification POST can drive the state
	// machine. A PR with no pr_findings rows at all (never
	// seeded — a fresh database after the upgrade) falls back to
	// the legacy whole-history read, whose rows carry no
	// fingerprint and therefore make no transitions.
	open, seeded, err := h.store.OpenPRFindingsForRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("prior findings: open set", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	nonIssues, err := h.store.PriorNonIssuesForRun(r.Context(), id)
	if err != nil {
		h.logger.Warn("prior findings: non-issues", "run", id, "err", err)
		// A non-issue lookup failure must not erase the open-defect set.
		nonIssues = nil
	}
	nonIssueWire := make([]priorFindingsWire, 0, len(nonIssues))
	for _, f := range nonIssues {
		row := priorFindingsWire{ID: f.ID, Headline: f.Headline, Rationale: f.Rationale,
			Severity: f.Severity, Lens: f.Lens, Kind: f.Kind}
		if f.Path != nil {
			row.Path = *f.Path
		}
		if f.Line != nil {
			row.Line = *f.Line
		}
		nonIssueWire = append(nonIssueWire, row)
	}
	out := make([]priorFindingsWire, 0, len(open))
	if seeded {
		for _, f := range open {
			// BOOP-301: the wire identity is the line-independent key
			// when the row has one, so the runner echoes it back and
			// the transition updates the same row after the finding
			// moved. Legacy rows keep their v1 fingerprint.
			identity := store.PRFindingIdentity(f.Fingerprint, f.FindingKey)
			out = append(out, priorFindingsWire{
				ID:        identity,
				Path:      f.Path,
				Line:      int(f.Line),
				Snippet:   f.Snippet,
				Headline:  f.Headline,
				Rationale: f.Rationale,
				Severity:  f.Severity,
				Lens:      f.Lens,
				// Identity is the accurate name (a k2: key is not a
				// fingerprint). Fingerprint stays for older runners.
				Identity:    identity,
				Fingerprint: identity,
			})
		}
		writeJSON(w, http.StatusOK, struct {
			Findings  []priorFindingsWire `json:"findings"`
			NonIssues []priorFindingsWire `json:"non_issues"`
		}{Findings: out, NonIssues: nonIssueWire})
		return
	}
	prior, err := h.store.PriorFindingsForPR(r.Context(), run.Owner, run.Repo, run.PRNumber, id)
	if err != nil {
		h.logger.Warn("prior findings: list", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	for _, f := range prior {
		p := ""
		if f.Path != nil {
			p = *f.Path
		}
		line := 0
		if f.Line != nil {
			line = *f.Line
		}
		out = append(out, priorFindingsWire{
			ID:        f.ID,
			Path:      p,
			Line:      line,
			Headline:  f.Headline,
			Rationale: f.Rationale,
			Severity:  f.Severity,
			Lens:      f.Lens,
		})
	}
	writeJSON(w, http.StatusOK, struct {
		Findings  []priorFindingsWire `json:"findings"`
		NonIssues []priorFindingsWire `json:"non_issues"`
	}{Findings: out, NonIssues: nonIssueWire})
}

// priorFindingsWire is one row of the prior-findings read. The
// field names match store.Finding's JSON so the runner decodes
// both shapes with one type; fingerprint (BOOP-123) is present
// only on pr_findings-sourced rows and is what lets the
// classification POST drive pr_findings.state.
type priorFindingsWire struct {
	ID        string `json:"id"`
	Path      string `json:"path,omitempty"`
	Line      int    `json:"line,omitempty"`
	Snippet   string `json:"snippet,omitempty"`
	Headline  string `json:"headline"`
	Rationale string `json:"rationale"`
	Severity  string `json:"severity"`
	Lens      string `json:"lens"`
	Kind      string `json:"kind,omitempty"`
	// Identity is the effective pr_findings identity: the BOOP-301 key
	// when the row has one, the v1 fingerprint otherwise. Fingerprint is
	// the pre-BOOP-301 name, kept so an older runner still reads the row.
	Identity    string `json:"identity,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// reactionRequest is the body of POST /api/runs/:id/reactions.
// The receiver ingests inbound GitHub reaction webhooks and
// forwards them here (handler.go's HandleWebhook routes the
// reaction_created event). The runner-token gate keeps
// external traffic out; the webhook handler is the only
// legitimate caller and shares the runner-token middleware
// because it lives in the same process as the receiver.
type reactionRequest struct {
	FindingPK    *int64 `json:"finding_pk,omitempty"`
	CommentID    int64  `json:"comment_id"`
	ReactorLogin string `json:"reactor_login"`
	ReactionType string `json:"reaction_type"`
	ReceivedAt   string `json:"received_at,omitempty"`
}

// RecordReaction handles POST /api/runs/:id/reactions.
// The path's run id is for routing only; the reaction is
// not tied to a specific run (the comment_id is the
// canonical anchor). FindingPK is optional and supplied
// when the receiver can resolve the inline comment to a
// finding row.
//
// BOOP-13 review (F-2): auth is the per-Job HMAC token
// (BOOP-13), not the legacy shared RUNNER_TOKEN. The
// run id in the URL is the K8s Job name, which is the
// anchor the per-Job token is minted against. This
// matches the other runner endpoints (findings,
// telemetry, status, stages, heartbeat, lens_telemetry,
// prior-findings, bot_findings). BOOP-144 removed the
// last checkRunnerToken caller (the rerun endpoints
// moved behind the session admin middlewares), so the
// per-Job token is the only runner auth there is.
func (h *Handler) RecordReaction(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body reactionRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.CommentID == 0 || body.ReactorLogin == "" || body.ReactionType == "" {
		http.Error(w, "comment_id, reactor_login, reaction_type are required", http.StatusBadRequest)
		return
	}
	receivedAt := time.Now().UTC()
	if body.ReceivedAt != "" {
		if t, err := time.Parse(time.RFC3339Nano, body.ReceivedAt); err == nil {
			receivedAt = t
		}
	}
	if _, err := h.store.RecordReaction(r.Context(), store.Reaction{
		FindingPK:    body.FindingPK,
		CommentID:    body.CommentID,
		ReactorLogin: body.ReactorLogin,
		ReactionType: body.ReactionType,
		ReceivedAt:   receivedAt,
	}); err != nil {
		h.logger.Warn("record reaction", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Counter increment. Tier is unknown until we look
	// up the finding row; today's reaction ingest
	// passes the tier through the request when the
	// caller knows it (the webhook handler does). For
	// reactions without a tier (top-level summary
	// reactions), the "unknown" bucket absorbs the
	// count — fine for /metrics, since the rollup
	// rolls unknown into its "other" line.
	// Tier is unknown until we look up the finding row;
	// today's reaction ingest doesn't always pass the tier
	// (the webhook handler does; tests don't). Reactions
	// without a tier fall into the "unknown" bucket —
	// fine for /metrics, since the rollup buckets unknown
	// into its "other" line.
	tier := "unknown"
	if body.FindingPK != nil && *body.FindingPK != 0 {
		tier = "info"
	}
	// We can't recover the tier from the request
	// without a join; the runner's inbound webhook
	// handler in handler.go resolves it before this
	// call. For non-webhook callers (tests), the
	// "unknown" bucket is fine.
	h.CounterAccess().IncReaction(tier, body.ReactionType)
	w.WriteHeader(http.StatusNoContent)
}

// ReactionsForRun handles GET /api/runs/:id/reactions.
// Returns every reaction that landed on a run's findings
// (inline + summary). Open within the cluster.
func (h *Handler) ReactionsForRun(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	reactions, err := h.store.ReactionsForRun(r.Context(), id)
	if err != nil {
		h.logger.Warn("list reactions", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Reactions []store.Reaction `json:"reactions"`
	}{Reactions: reactions})
}

// botFindingRequest is the body of POST
// /api/runs/:id/bot_findings. Both BoopPr and (a future)
// Enforcer reconciler POST one row per emitted inline
// comment. The reconciler reads the union.
type botFindingRequest struct {
	Bot       string `json:"bot"`
	PRSHA     string `json:"pr_sha"`
	Path      string `json:"path"`
	Line      int    `json:"line"`
	CommentID *int64 `json:"comment_id,omitempty"`
	FindingPK *int64 `json:"finding_pk,omitempty"`
}

// RecordBotFinding handles POST /api/runs/:id/bot_findings.
// A single-row insert; the (bot, run_id, path, line)
// UNIQUE constraint makes re-delivery a no-op.
//
// Auth is the same X-BOOP-Runner-Token shared with the
// other runner endpoints.
func (h *Handler) RecordBotFinding(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	// BOOP-13: per-Job token gate.
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body botFindingRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Bot == "" || body.PRSHA == "" || body.Path == "" || body.Line == 0 {
		http.Error(w, "bot, pr_sha, path, line are required", http.StatusBadRequest)
		return
	}
	if err := h.store.RecordBotFinding(r.Context(), store.BotFinding{
		RunID:     id,
		Bot:       body.Bot,
		PRSHA:     body.PRSHA,
		Path:      body.Path,
		Line:      body.Line,
		CommentID: body.CommentID,
		FindingPK: body.FindingPK,
	}); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record bot finding: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record bot finding", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	h.CounterAccess().IncBotFinding(body.Bot)
	w.WriteHeader(http.StatusNoContent)
}

// CrossBotReconcile handles GET
// /api/cross-bot/reconcile?pr_sha=...&line_tolerance=...
// Returns the matched / missed / boop-only rows for the
// pr_sha. The pilot view reads this.
//
// Phase 1: file:line ±tolerance matching. Phase 2 adds
// content-similarity scoring (folded into a future
// similarity_to_partner column).
func (h *Handler) CrossBotReconcile(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	prSHA := r.URL.Query().Get("pr_sha")
	if prSHA == "" {
		http.Error(w, "pr_sha is required", http.StatusBadRequest)
		return
	}
	matches, err := h.store.CrossBotReconcile(r.Context(), prSHA)
	if err != nil {
		h.logger.Warn("cross-bot reconcile", "pr_sha", prSHA, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Summary counts (the headline row).
	var agreement, missed, boopOnly int
	for _, m := range matches {
		switch m.Kind {
		case "agreement":
			agreement++
		case "missed_by_boop":
			missed++
		case "boop_only":
			boopOnly++
		}
	}
	writeJSON(w, http.StatusOK, struct {
		PRSHA   string                `json:"pr_sha"`
		Summary map[string]int        `json:"summary"`
		Matches []store.CrossBotMatch `json:"matches"`
	}{
		PRSHA: prSHA,
		Summary: map[string]int{
			"agreement":      agreement,
			"missed_by_boop": missed,
			"boop_only":      boopOnly,
		},
		Matches: matches,
	})
}

// KillFilterStats handles GET /api/stats/kill-filter.
// Returns the per-(lens, severity) kill-filter ratio
// over the time window (defaults: 30 days). The pilot view's
// "kill filter signal" panel reads this.
func (h *Handler) KillFilterStats(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			from = t
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			to = t
		}
	}
	stats, err := h.store.KillFilterRatio(r.Context(), from, to)
	if err != nil {
		h.logger.Warn("kill filter stats", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		From  time.Time                      `json:"from"`
		To    time.Time                      `json:"to"`
		Stats []store.FindingKillFilterStats `json:"stats"`
	}{From: from, To: to, Stats: stats})
}

// FindingsRollup handles GET /api/stats/findings.
// Returns the per-(lens, severity) reaction counts over
// the time window (defaults: 30 days). The pilot view's
// "By tier" panel reads this. precision@k =
// positive / (positive + negative); other reaction
// types are counted but excluded from precision.
func (h *Handler) FindingsRollup(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := now.Add(-30 * 24 * time.Hour)
	to := now
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			from = t
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			to = t
		}
	}
	rollup, err := h.store.ReactionRollupByLens(r.Context(), from, to)
	if err != nil {
		h.logger.Warn("findings rollup", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		From    time.Time              `json:"from"`
		To      time.Time              `json:"to"`
		Rollups []store.ReactionRollup `json:"rollups"`
	}{From: from, To: to, Rollups: rollup})
}

// parsePositiveInt is a small helper for query-string
// integers. Returns 0 on parse error (caller decides
// whether 0 is meaningful). Used by /api/stats
// query-string handling.
func parsePositiveInt(s string) int {
	if s == "" {
		return 0
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0
	}
	return n
}
