package webhook

// The retrospective sampler loop (BOOP-99).
//
// Loop six of the receiver's background goroutines, following the same
// contract as the other five (documented at the top of loops.go):
// best-effort, never fatal, returns a cancel func that is safe to call
// twice.
//
// The loop ships DISABLED. interval <= 0 returns a no-op, matching
// RECONCILER_INTERVAL and INGRESS_ROUTE_INTERVAL — "unset means off" is the
// house style for opt-in loops, and the default state of this feature is
// off. BOOP-105 carries the rollout order that turns it on.
//
// The repo allowlist is the gate, deliberately NOT feature_flags: the
// documented contract is that flags affect runner behavior only, never
// receiver routing.

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// DefaultRetroMaxPerWindow is the per-window candidate cap.
const DefaultRetroMaxPerWindow = 20

// RetroSubmitMaxAttempts bounds how many times the receiver tries to create a
// retrospective's Job, including the first try (BOOP-442).
//
// Three matches the runner's DEFAULT_MAX_ATTEMPTS for stage retries, and the
// job is the same shape of problem: one transient KMS or store blip still
// heals, while a tenant whose key is permanently broken stops after two extra
// attempts instead of looping every tick. The cap is a constant rather than
// another env var because there is no operator decision here: the sampler
// interval already paces the retries.
const RetroSubmitMaxAttempts = 3

// RetroSubmitRetryDelay is the minimum spacing between submission attempts.
//
// The effective spacing is the sampler interval or this, whichever is later,
// because the pass runs once per tick. The floor exists for the multi-replica
// case: two samplers can both see a due row, and without a delay they could
// spend the whole budget inside one tick. Ten minutes is long enough for that,
// and short enough that a real blip heals inside the hour. At three attempts,
// exponential backoff would add state for no benefit.
const RetroSubmitRetryDelay = 10 * time.Minute

// RetroSubmitMaxAge is how old a sampled retrospective may be and still be
// retried. It matches the sampler's own 24h window and the evidence packet's
// horizon: a retry exists to recover a blip, not to resurrect a sample from a
// previous day after the loop was off.
const RetroSubmitMaxAge = 24 * time.Hour

// retroRetryBatchLimit bounds one tick's retry pass. It is independent of the
// new-candidate quota: a retry is not a new sample and does not consume a
// stratum slot.
const retroRetryBatchLimit = 10

// DefaultRetroMonthlyBudgetUSD is BOOP-105's monthly ceiling — the BACKSTOP.
//
// Two independent limits, because they fail differently. RETRO_MAX_PER_WINDOW
// bounds how many retros run; this bounds what they cost. The residual race
// is that two replicas read under the ceiling in the same tick and both
// dispatch — but UNIQUE (run_id) means the second loses and skips, so the
// ceiling holds in aggregate even when both pass the check. That reads like a
// bug until you find the constraint, hence the comment here too.
const DefaultRetroMonthlyBudgetUSD = 5.00

// DefaultRetroRepoAllowlist is the first-cut allowlist: Boop reviewing
// itself. That gives real artifacts, real reactions, and findings about
// code the operator controls. Widening to all tenants is a config change,
// not a code change, and should happen only after the retro's output
// quality is trusted.
const DefaultRetroRepoAllowlist = "qubitquilt/boop"

// StartRetrospectiveSampler kicks off the periodic sampling pass.
//
// interval <= 0 disables the loop entirely and returns a no-op, which is
// what makes "land it disabled" safe: the tables and the write path sit in
// production with no producer until an operator opts in.
func (h *Handler) StartRetrospectiveSampler(
	ctx context.Context,
	interval time.Duration,
	repoAllowlist []string,
	maxPerWindow int,
	monthlyBudgetUSD float64,
) func() {
	if h.store == nil {
		return func() {}
	}
	if interval <= 0 {
		// Explicit log, not silence: an operator who set the interval and
		// sees nothing happening needs to know the loop is off BY DESIGN,
		// not broken.
		h.logger.Info("retrospective sampler disabled (RETRO_SAMPLER_INTERVAL <= 0)")
		return func() {}
	}
	// Floor the interval so a misconfigured value cannot busy-loop, and so
	// the budget query does not run more often than it can answer.
	if interval < time.Minute {
		interval = time.Minute
	}
	if maxPerWindow <= 0 {
		maxPerWindow = DefaultRetroMaxPerWindow
	}
	h.logger.Info("retrospective sampler starting",
		"interval", interval,
		"repo_allowlist", repoAllowlist,
		"max_per_window", maxPerWindow,
		"monthly_budget_usd", monthlyBudgetUSD,
		"quotas", store.RetroStratumQuotas(maxPerWindow),
	)
	samplerCtx, cancel := context.WithCancel(ctx)
	go func() {
		// First tick after a delay so the receiver has bound its port and
		// the job-submit path is ready to receive a retro Job.
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-samplerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(samplerCtx, 2*time.Minute)
			if _, err := h.sampleRetrospectivesOnce(tickCtx, repoAllowlist, maxPerWindow, monthlyBudgetUSD); err != nil {
				// The loop never returns an error and is never fatal: a
				// failed tick is logged and the next tick tries again.
				h.logger.Warn("retrospective sampler tick failed", "err", err)
			}
			tickCancel()
			// Reset AFTER the work, never a Ticker: a slow tick cannot
			// stack behind the next one.
			t.Reset(interval)
		}
	}()
	return cancel
}

// RetroSamplerDeps lets a test drive one tick without a live cluster. The
// Job builder is injected so the selection logic can be tested without
// Kubernetes.
type RetroSamplerDeps struct {
	// BuildJob is the BOOP-100 builder. nil disables dispatch while keeping
	// selection testable.
	BuildJob func(store.RetroCandidate, string) error
	// MonthlyBudgetUSD is BOOP-105's ceiling. 0 disables the check, which
	// is correct for the windows before that ticket lands.
	MonthlyBudgetUSD float64
	// RunID seeds the retrospective's own id, so a re-run of the same
	// candidate collides on UNIQUE(run_id) exactly as two replicas would.
	RunID func(runID string) string
	// SubmitRetryDelay is the minimum spacing between submission attempts on
	// the retry pass. Zero schedules the next attempt immediately, which is
	// what a test wants; the production wrapper passes RetroSubmitRetryDelay.
	SubmitRetryDelay time.Duration
}

// sampleRetrospectivesOnce is one tick, extracted for testability — the same
// split reconcileJobsOnce uses (k8s_reconcile.go:194).
func (h *Handler) sampleRetrospectivesOnce(
	ctx context.Context,
	repoAllowlist []string,
	maxPerWindow int,
	monthlyBudgetUSD float64,
) (int, error) {
	return h.sampleRetrospectivesOnceDeps(ctx, repoAllowlist, maxPerWindow, RetroSamplerDeps{
		MonthlyBudgetUSD: monthlyBudgetUSD,
		RunID:            func(runID string) string { return "retro-" + runID },
		SubmitRetryDelay: RetroSubmitRetryDelay,
	})
}

func (h *Handler) sampleRetrospectivesOnceDeps(
	ctx context.Context,
	repoAllowlist []string,
	maxPerWindow int,
	deps RetroSamplerDeps,
) (int, error) {
	if h.store == nil {
		return 0, nil
	}
	// Default to the real Job submit. Tests inject a builder instead, which
	// is why this is a field rather than a direct call.
	if deps.BuildJob == nil && h.kube != nil {
		vars := h.retroTemplateVars()
		deps.BuildJob = func(c store.RetroCandidate, seed string) error {
			return h.submitRetrospectiveJob(ctx, vars, c, seed)
		}
	}
	// The window is derived from the current time, not stored separately:
	// BOOP-98's table IS the history, and a separate window table is not
	// needed until the quotas have to adapt.
	now := time.Now().UTC()
	windowSeed := now.Format("2006-01-02T15") // hourly window
	since := now.Add(-24 * time.Hour)

	// BOOP-105's backstop. This runs BEFORE any candidate is selected, so
	// an exhausted budget dispatches nothing at all rather than selecting a
	// batch and then refusing to submit it.
	if deps.MonthlyBudgetUSD > 0 {
		spent, err := h.store.RetroSpendThisMonth(ctx)
		if err != nil {
			return 0, err
		}
		if spent >= deps.MonthlyBudgetUSD {
			h.logger.Info("retrospective budget exhausted",
				"spent_usd", spent,
				"ceiling_usd", deps.MonthlyBudgetUSD)
			return 0, nil
		}
	}

	eligibility, err := h.store.RetroStratumEligibility(ctx, since)
	if err != nil {
		return 0, err
	}

	// The stuck-row sweep. The retro Job is the only writer of a
	// retrospective row and is excluded from reconciliation (BOOP-100), so
	// a Job that is OOM-killed or evicted leaves its row at `running`
	// forever. Sweeping it here reuses the sampler's existing tick rather
	// than adding a seventh goroutine, and its deadline is the Job's own
	// (600s) plus the drain window the token already allows.
	if err := h.sweepStuckRetrospectives(ctx); err != nil {
		h.logger.Warn("retro sweep failed", "err", err)
	}

	// The submission-retry pass (BOOP-442). A retrospective row is written
	// BEFORE its Job is submitted, so a transient KMS, store, or K8s failure
	// leaves a row that UNIQUE (run_id) then skips on every later tick. This
	// pass re-attempts those rows, bounded by RetroSubmitMaxAttempts.
	//
	// It runs after the sweep so a row this tick marked failed at run time is
	// already terminal, and after the budget gate so an exhausted ceiling
	// dispatches nothing at all, retries included. Best-effort like the sweep:
	// a broken retry query must not stop this tick's new sampling.
	retried := 0
	if deps.BuildJob != nil {
		n, rerr := h.retryFailedRetrospectiveSubmissions(ctx, repoAllowlist, deps)
		if rerr != nil {
			h.logger.Warn("retro submit retry pass failed", "err", rerr)
		}
		retried = n
	}

	// The scope-violation alarm (BOOP-105). The most important guard in the
	// feature is a prompt line, and prompt lines do not fail loudly when
	// they stop working — they quietly produce the output the feature
	// exists to exclude. The mechanical gate drops what it can catch; this
	// is how a human finds out the gate is no longer keeping up.
	if err := h.checkScopeDrift(ctx); err != nil {
		h.logger.Warn("retro scope drift check failed", "err", err)
	}
	candidates, err := h.store.SelectRetrospectiveCandidates(ctx, store.RetroSampleRequest{
		WindowSeed:    windowSeed,
		RepoAllowlist: repoAllowlist,
		Since:         since,
		MaxPerStratum: maxPerWindow,
	})
	if err != nil {
		return 0, err
	}
	if len(candidates) == 0 {
		h.logger.Info("retrospective sampler: no candidates",
			"window_seed", windowSeed, "eligible_by_stratum", eligibility)
		return retried, nil
	}

	// One audit row per BATCH, not per candidate: a tick is the unit an
	// operator reviews, and 20 rows per half hour is noise. Actor
	// "system:receiver" is the shape store/audit.go documents for
	// non-human actors; there is no client IP to record.
	perStratum := map[store.RetroStratum]int{}
	for _, c := range candidates {
		perStratum[c.Stratum]++
	}
	h.recordDispatchAudit(ctx, candidates[0].TenantID, windowSeed, perStratum)

	dispatched := 0
	for _, c := range candidates {
		row := store.Retrospective{
			ID:         deps.RunID(c.RunID),
			RunID:      c.RunID,
			TenantID:   c.TenantID,
			Stratum:    c.Stratum,
			WindowSeed: c.WindowSeed,
			Status:     store.RetroStatusPending,
			// The insert IS the first submission attempt: it is immediately
			// followed by the K8s call, and the attempt is spent before that
			// side effect so a crash cannot hand the row a fresh budget.
			SubmitAttempts: 1,
			ReviewedOwner:  c.Owner,
			ReviewedRepo:   c.Repo,
			ReviewedPR:     c.PRNumber,
			ReviewedSHA:    c.HeadSHA,
		}
		// UNIQUE (run_id) is the arbiter: on a conflict another sampler
		// won, so skip rather than dispatching a duplicate Job.
		existing, created, err := h.store.CreateRetrospective(ctx, row)
		if err != nil {
			h.logger.Warn("retrospective: create row", "run_id", c.RunID, "err", err)
			continue
		}
		if !created {
			h.logger.Info("retrospective: already sampled, skipping",
				"run_id", c.RunID, "existing_id", existing.ID)
			continue
		}
		h.logger.Info("retrospective dispatched",
			"run_id", c.RunID, "stratum", c.Stratum,
			"window_seed", c.WindowSeed, "rank", c.Rank)

		if deps.BuildJob == nil {
			// Selection-only mode: the row is created but no Job is
			// submitted. Used by tests and by the pre-BOOP-100 window.
			dispatched++
			continue
		}
		if err := deps.BuildJob(c, c.WindowSeed); err != nil {
			// AlreadyExists is the same answer here as on the retry pass: a Job
			// for this run already exists, so the dispatch is done. Counting it
			// as a failure would spend a retry against a Job that is already
			// there (BOOP-442 review, scenario-retry-first-tick-alreadyexists).
			if retrospectiveJobAlreadyExists(err, c.RunID) {
				if h.markRetrospectiveDispatched(ctx, row.ID, c.RunID, row.SubmitAttempts, "already_exists") {
					dispatched++
				}
				continue
			}
			// One bad candidate must not abort the batch. The row was just
			// created with attempt 1 spent, so this records the failure and
			// schedules the next attempt while the budget allows one.
			h.recordSubmitFailure(ctx, row.ID, c.RunID, row.SubmitAttempts, err, deps.SubmitRetryDelay)
			continue
		}
		dispatched++
	}
	return dispatched + retried, nil
}

// retryFailedRetrospectiveSubmissions re-attempts the Jobs whose submission
// failed on an earlier tick (BOOP-442).
//
// Selection is submission failures only: retry_after is written solely by
// recordSubmitFailure, so a row the stuck sweep marked failed (a Job that ran
// and died) can never enter this set. The candidate is rebuilt from the row
// rather than re-selected, so the retry keeps the original run, stratum, and
// window seed and does not depend on the run row still existing.
func (h *Handler) retryFailedRetrospectiveSubmissions(
	ctx context.Context,
	repoAllowlist []string,
	deps RetroSamplerDeps,
) (int, error) {
	now := time.Now().UTC()
	rows, err := h.store.ListRetrospectivesAwaitingSubmitRetry(
		ctx, now, now.Add(-RetroSubmitMaxAge),
		RetroSubmitMaxAttempts, retroRetryBatchLimit, repoAllowlist)
	if err != nil {
		return 0, err
	}
	retried := 0
	for _, r := range rows {
		// The claim is a lease: it spends the attempt and moves retry_after to
		// now + delay in one statement, so a concurrent pass cannot select or
		// claim this row while the submission is in flight. If this process
		// dies mid-submit, the lease expires and the row is retried inside the
		// remaining budget.
		now := time.Now().UTC()
		won, err := h.store.ClaimRetrospectiveSubmitRetry(
			ctx, r.ID, store.RetroSubmitClaim{
				ObservedAttempts: r.SubmitAttempts,
				MaxAttempts:      RetroSubmitMaxAttempts,
				Now:              now,
				LeaseUntil:       now.Add(deps.SubmitRetryDelay),
			})
		if err != nil {
			h.logger.Warn("retrospective retry: claim",
				"retro", r.ID, "run_id", r.RunID, "err", err)
			continue
		}
		if !won {
			continue
		}
		if r.SubmitAttempts == RetroSubmitMaxAttempts {
			if h.reconcileFinalRetrospectiveSubmission(ctx, r) {
				retried++
			}
			continue
		}
		claimedAttempts := r.SubmitAttempts + 1
		submitErr := deps.BuildJob(storedRetroCandidate(r), r.WindowSeed)
		switch {
		case submitErr == nil:
			if h.markRetrospectiveDispatched(ctx, r.ID, r.RunID, claimedAttempts, "created") {
				retried++
			}
		case retrospectiveJobAlreadyExists(submitErr, r.RunID):
			if h.markRetrospectiveDispatched(ctx, r.ID, r.RunID, claimedAttempts, "already_exists") {
				retried++
			}
		default:
			h.recordSubmitFailure(ctx, r.ID, r.RunID, claimedAttempts, submitErr, deps.SubmitRetryDelay)
		}
	}
	return retried, nil
}

// reconcileFinalRetrospectiveSubmission reads the final attempt's outcome.
// No new submission or attempt increment is permitted in this path.
func (h *Handler) reconcileFinalRetrospectiveSubmission(ctx context.Context, r store.Retrospective) bool {
	if h.kube == nil {
		// Only injected builders can reach this: production dispatch needs kube.
		h.logger.Warn("retrospective retry: cannot check final submission without kube client", "retro", r.ID)
		return false
	}
	_, lookupErr := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, retroJobName(r.RunID), metav1.GetOptions{})
	if apierrors.IsNotFound(lookupErr) {
		lastError := "final submission outcome unknown; no Job exists"
		if r.Error != nil {
			lastError = *r.Error
		}
		_, err := h.store.MarkRetrospectiveSubmitFailed(ctx, r.ID, lastError, r.SubmitAttempts, nil)
		if errors.Is(err, store.ErrStaleRetroSubmitAttempt) {
			h.logger.Info("retrospective retry: final claim superseded", "retro", r.ID)
		} else if err != nil {
			h.logger.Warn("retrospective retry: finalize expired claim", "retro", r.ID, "err", err)
		}
		return false
	}
	if lookupErr != nil {
		h.logger.Warn("retrospective retry: check final submission", "retro", r.ID, "err", lookupErr)
		return false
	}
	return h.markRetrospectiveDispatched(ctx, r.ID, r.RunID, r.SubmitAttempts, "found")
}

// Report a recorded dispatch only after the guarded bookkeeping write applies.
func (h *Handler) markRetrospectiveDispatched(ctx context.Context, id, runID string, claimedAttempts int, outcome string) bool {
	_, err := h.store.MarkRetrospectiveJobDispatched(ctx, id, claimedAttempts)
	if errors.Is(err, store.ErrStaleRetroSubmitAttempt) {
		h.logger.Info("retrospective dispatch bookkeeping superseded", "retro", id, "attempt", claimedAttempts)
		return false
	}
	if err != nil {
		h.logger.Error("retrospective Job exists but dispatch bookkeeping failed",
			"retro", id, "run_id", runID, "attempt", claimedAttempts,
			"outcome", outcome, "recovery", "sampler outcome check after lease expiry", "err", err)
		return false
	}
	h.logger.Info("retrospective dispatch recorded", "retro", id, "run_id", runID,
		"attempt", claimedAttempts, "outcome", outcome)
	return true
}

// A Secret collision after rollback is not evidence that a Job exists.
func retrospectiveJobAlreadyExists(err error, runID string) bool {
	var status apierrors.APIStatus
	if !apierrors.IsAlreadyExists(err) || !errors.As(err, &status) {
		return false
	}
	details := status.Status().Details
	return details != nil && details.Kind == "jobs" && details.Name == retroJobName(runID)
}

// storedRetroCandidate rebuilds the candidate a retry needs from the row.
// Every field was snapshotted at dispatch time, so a retry does not re-read the
// run (which may since have been pruned) and keeps the original attribution.
func storedRetroCandidate(r store.Retrospective) store.RetroCandidate {
	return store.RetroCandidate{
		RunID:      r.RunID,
		TenantID:   r.TenantID,
		Owner:      r.ReviewedOwner,
		Repo:       r.ReviewedRepo,
		PRNumber:   r.ReviewedPR,
		HeadSHA:    r.ReviewedSHA,
		Stratum:    r.Stratum,
		WindowSeed: r.WindowSeed,
	}
}

// recordSubmitFailure marks a retrospective failed at submission and schedules
// its next attempt while the budget allows one (BOOP-442). The attempt is
// already spent when this runs: the row insert counts the first, each retry
// claim counts the next.
//
// The last error is kept verbatim in every case. The attempts count and a NULL
// retry_after are what say "gave up"; rewriting the error would lose the only
// record of the real cause.
func (h *Handler) recordSubmitFailure(
	ctx context.Context,
	id, runID string,
	attempt int,
	submitErr error,
	delay time.Duration,
) {
	var retryAfter *time.Time
	if attempt < RetroSubmitMaxAttempts {
		at := time.Now().UTC().Add(delay)
		retryAfter = &at
	}
	if _, err := h.store.MarkRetrospectiveSubmitFailed(ctx, id, submitErr.Error(), attempt, retryAfter); err != nil {
		if errors.Is(err, store.ErrStaleRetroSubmitAttempt) {
			h.logger.Info("retrospective submission failure superseded", "retro", id, "attempt", attempt)
			return
		}
		h.logger.Warn("retrospective: mark submission failed",
			"retro", id, "run_id", runID, "err", err)
		return
	}
	if retryAfter == nil {
		h.logger.Warn("retrospective submission retries exhausted",
			"retro", id, "run_id", runID,
			"attempts", attempt, "max_attempts", RetroSubmitMaxAttempts,
			"err", submitErr)
		return
	}
	h.logger.Warn("retrospective submission failed; retry scheduled",
		"retro", id, "run_id", runID,
		"attempt", attempt, "max_attempts", RetroSubmitMaxAttempts,
		"next_attempt_at", *retryAfter, "err", submitErr)
}

// recordDispatchAudit writes ONE audit row per tick, carrying the strata and
// counts of the batch.
//
// Actor "system:receiver" is the shape store/audit.go documents for
// non-human actions ("a future 'system' actor string is the right shape for
// non-human-initiated events"). There is no client, so there is no IP to
// record.
//
// "tenant.retrospective_dispatch" deliberately stays in the EXISTING tenant
// bucket: the target type is the action's first dotted segment, so a new
// bucket would mean editing ValidAuditTargetType AND the hand-duplicated
// error string in admin_audit.go — a two-place trap for no benefit.
//
// Best-effort: an audit failure must not abort a dispatch that already has
// its rows written.
func (h *Handler) recordDispatchAudit(
	ctx context.Context,
	tenantID, windowSeed string,
	perStratum map[store.RetroStratum]int,
) {
	counts := make(map[string]int, len(perStratum))
	for stratum, n := range perStratum {
		counts[string(stratum)] = n
	}
	total := 0
	for _, n := range perStratum {
		total += n
	}
	details, err := json.Marshal(map[string]any{
		"window_seed": windowSeed,
		"total":       total,
		"by_stratum":  counts,
		"quotas":      store.RetroStratumQuotas(DefaultRetroMaxPerWindow),
	})
	if err != nil {
		h.logger.Warn("retrospective: marshal audit details", "err", err)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "tenant.retrospective_dispatch",
		Actor:    "system:receiver",
		TargetID: tenantID,
		Details:  string(details),
	}); err != nil {
		h.logger.Warn("retrospective: record audit", "err", err)
	}
}

// retroTemplateVars builds the receiver-level knobs the retro Job needs.
// A retrospective has no PR, so the PR-shaped fields stay empty — the
// builder reads only Image, RunnerImage, DashboardURL, JobTokenSecret and
// OpenRouterModel.
func (h *Handler) retroTemplateVars() templateVars {
	return templateVars{
		Image: h.cfg.JobImage,
		// The in-cluster receiver Service URL, derived from the
		// configured target namespace so it resolves from wherever
		// the retro Job runs (BOOP-395 review, F1). BOOP_DASHBOARD_
		// URL is deliberately in-cluster only; the operator-facing
		// link is BOOP_RUN_URL, which a retro Job has no use for.
		DashboardURL:    h.receiverServiceURL(),
		JobTokenSecret:  h.cfg.JobTokenSecret,
		OpenRouterModel: h.cfg.OpenRouterModel,
		// The retro Job selects the same provider as a review Job.
		// Leaving this empty made selectedProviderID() default to
		// OpenRouter on an OpenCode-only cluster.
		LLMProvider: h.cfg.LLMProvider,
	}
}

// StuckRetroDeadline is how long a retrospective may sit at `running`
// before it is presumed dead. It is the Job's own 600s ActiveDeadlineSeconds
// plus a drain window, so a Job that is merely slow is never swept out from
// under itself — K8s kills the Job at 600s regardless, and a Job that
// outlives its deadline has already failed.
const StuckRetroDeadline = 15 * time.Minute

// sweepStuckRetrospectives marks retro rows stuck at `running` as failed.
// Without it those rows are stuck forever, because nothing else transitions
// them (BOOP-102: the Job is the only writer).
func (h *Handler) sweepStuckRetrospectives(ctx context.Context) error {
	stuck, err := h.store.ListStuckRetrospectives(ctx, StuckRetroDeadline, 50)
	if err != nil {
		return err
	}
	for _, r := range stuck {
		if _, err := h.store.UpdateRetrospectiveStatus(ctx, r.ID,
			store.RetroStatusFailed, "retro job did not report within the deadline"); err != nil {
			h.logger.Warn("retro sweep: mark failed", "retro", r.ID, "err", err)
			continue
		}
		h.logger.Warn("retro job killed mid-run; row marked failed",
			"retro", r.ID, "run_id", r.RunID, "stratum", r.Stratum)
	}
	return nil
}

// ScopeDriftThreshold is the share of dropped observations above which the
// rubric is considered to be drifting. 20% is not a tuned number: it is
// "enough to notice", chosen because the gate is a backstop and a small
// amount of drift is normal.
const ScopeDriftThreshold = 0.20

// checkScopeDrift warns when the scope gate is dropping more than its
// threshold share of observations over a recent window.
//
// A guard that never fires is indistinguishable from a guard that is broken,
// so the alarm reads the DROP RATE, not just the presence of drops. A single
// violation is noise; a fifth of everything is the rubric no longer saying
// what the ticket says it says.
func (h *Handler) checkScopeDrift(ctx context.Context) error {
	from := time.Now().UTC().Add(-7 * 24 * time.Hour)
	to := time.Now().UTC()

	dropped, err := h.store.RetroScopeViolations(ctx, from, to)
	if err != nil {
		return err
	}
	if dropped == 0 {
		// Nothing dropped in the window. That is the healthy case, and it
		// is indistinguishable from a broken gate — which is why the metric
		// (boop_retro_scope_violations_total) exists alongside this check:
		// an operator can see both zero drops AND a non-zero observation
		// count and conclude the gate is unreachable.
		return nil
	}
	total, err := h.store.RetroObservationTotal(ctx, from, to)
	if err != nil {
		return err
	}
	if total == 0 {
		return nil
	}
	share := float64(dropped) / float64(total+dropped)
	if share > ScopeDriftThreshold {
		h.logger.Warn("retro rubric appears to be drifting toward the reviewed repo",
			"scope_violation_share", share,
			"dropped", dropped,
			"observations_kept", total,
			"window_days", 7,
			"action", "read the rubric (apps/k8s/base/runner-config/skills/boop/agents/retro.md); "+
				"the mechanical gate is a backstop, not the mechanism")
	}
	return nil
}
