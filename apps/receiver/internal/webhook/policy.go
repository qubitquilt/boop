package webhook

// The admission policy (BOOP-524).
//
// The policy answers "should this review run at all?", and the answer
// changes on its own schedule: an operator pauses a tenant, an
// allow-list changes, a budget runs out, a skill set is emptied. None
// of that is part of the intent's wire shape, so the policy lives here
// and not beside the intent model: a policy change is a change to
// this file, and the wire contract (intent.go) is a change to that
// one.
//
// The gates run before anything is submitted: a refused review writes
// no run row and creates no Job.

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// checkReviewGates runs the predicate gates.
//
// The gates answer "should this review run at all?", and they run
// before anything is submitted: a refused review writes no run row and
// creates no Job. Each gate keeps its current answer:
//
//   - pause: a paused tenant is refused with no reset time (an
//     operator resumes it), and an unverifiable pause fails closed
//     as pause_unverified rather than as a pause;
//   - allowed repos: a repository outside the tenant's allow-list is
//     refused, and never offers a Retry-After (time does not fix an
//     out-of-allowlist repository);
//   - monthly budget: a tenant over its monthly cap is rate-limited
//     until the period rolls over;
//   - empty skill set: a resolved set with nothing in it is a 422,
//     because a review without a dispatch menu cannot run.
//
// The empty-skill-set gate needs the tenant's inline configuration,
// so it is a gate of its own: checkEmptySkillSet. The submit service
// runs the gates here first, reads the configuration only once they
// have passed, and then runs that one gate.
//
// The split is what keeps the read after the gates. The gates here
// answer without the configuration, so a request the pause,
// allow-list or budget gate refuses never reads the tenant's row.
//
// The skip-review-label gate is not here: it is a property of the
// delivery, and the delivery's handler answers it before it asks for
// a review at all.
func (h *Handler) checkReviewGates(ctx context.Context, intent ReviewIntent, labels []string) (submitJobResult, error) {
	res := submitJobResult{}

	// The skip-review label: a pull request that carries it is not
	// reviewed. The webhook's delivery handler answers it before it
	// asks for a review at all, so this arm is the second answer:
	// the same one, for the paths that arrive with the labels.
	if hasLabel(labels, skipReviewLabel) {
		res.Outcome = outcomeRefused
		res.ResetReason = "skip_review_label"
		res.Detail = "the pull request carries the skip-review label"
		return res, nil
	}

	// The pause gate. A paused tenant is refused with no reset time:
	// an operator resumes it, and time does not fix a pause. An
	// unverifiable pause fails closed as pause_unverified rather
	// than as a pause, so the ack never promises a reset the
	// receiver cannot see.
	pause := h.tenantPauseState(ctx, intent.TenantID)
	if pause != pauseClear {
		res.Outcome = outcomeRateLimited
		if pause == pauseSet {
			res.ResetReason = "tenant_paused"
			h.logger.Info("tenant paused", "delivery", intent.DeliveryID, "installation", intent.InstallationID, "tenant", intent.TenantID)
		} else {
			res.ResetReason = "pause_unverified"
			h.logger.Warn("tenant pause unverified; failing closed", "delivery", intent.DeliveryID, "installation", intent.InstallationID, "tenant", intent.TenantID)
		}
		return res, nil
	}

	if intent.TenantID == "" {
		// The legacy path (no tenant) keeps the pre-tenant
		// behaviour: no tenant policy gates. The pause gate above
		// still runs, because an unverifiable pause fails closed
		// whoever it belongs to.
		return res, nil
	}

	reason, detail := h.checkAllowedRepos(ctx, intent.TenantID, intent.Owner, intent.Repo)
	if reason != "" {
		res.Outcome = outcomeRefused
		res.ResetReason = reason
		res.Detail = detail
		h.logger.Info("repo not in tenant allowlist", "delivery", intent.DeliveryID, "tenant", intent.TenantID, "repo", fmt.Sprintf("%s/%s", intent.Owner, intent.Repo))
		return res, nil
	}
	if reason, resetAt := h.checkMonthlyBudget(ctx, intent.TenantID); reason != "" {
		res.Outcome = outcomeRateLimited
		res.ResetReason = reason
		res.ResetAt = resetAt
		h.logger.Info("monthly budget cap hit", "delivery", intent.DeliveryID, "tenant", intent.TenantID, "reason", reason, "reset_at", resetAt.Format(time.RFC3339))
		return res, nil
	}
	return res, nil
}

// checkEmptySkillSet is the BOOP-49 D7 gate: a resolved set that is
// empty (every eligible skill disabled, or the allow-list excludes
// everything) is a 422, because a review without a dispatch menu
// cannot run.
//
// It is separate from the other gates because it is the one gate that
// needs the tenant's inline configuration. The caller reads the
// configuration once the other gates have passed and hands it here.
func checkEmptySkillSet(inline *tenantInline) error {
	if inline == nil || inline.SkillsJSON == "" {
		return nil
	}
	var resolved struct {
		Skills []json.RawMessage `json:"skills"`
		Quota  int               `json:"quota"`
	}
	if err := json.Unmarshal([]byte(inline.SkillsJSON), &resolved); err == nil && len(resolved.Skills) == 0 {
		return errEmptySkillSet
	}
	return nil
}

// evaluateReviewGates runs the synchronous admission gates in order:
// first checkReviewGates (skip-review-label, pause, allowed-repos,
// monthly-budget), and only when those pass, loads the tenant inline
// configuration via loadInline and checks checkEmptySkillSet (BOOP-526).
//
// Both resolveIntentFromDelivery and CreateRerunJob route through this
// single helper so future gates apply consistently across every review
// path while preserving the BOOP-524 invariant that a refused request
// never reads the tenant_config row.
func (h *Handler) evaluateReviewGates(
	ctx context.Context,
	intent ReviewIntent,
	labels []string,
	loadInline func() *tenantInline,
) (*tenantInline, submitJobResult, error) {
	gate, err := h.checkReviewGates(ctx, intent, labels)
	if err != nil {
		return nil, submitJobResult{JobName: intent.JobName()}, err
	}
	if gate.Outcome != outcomeAccepted {
		gate.JobName = intent.JobName()
		return nil, gate, nil
	}
	var inline *tenantInline
	if loadInline != nil {
		inline = loadInline()
	}
	if serr := checkEmptySkillSet(inline); serr != nil {
		return nil, submitJobResult{JobName: intent.JobName()}, serr
	}
	return inline, submitJobResult{Outcome: outcomeAccepted, JobName: intent.JobName()}, nil
}
