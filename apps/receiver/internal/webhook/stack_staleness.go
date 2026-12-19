package webhook

import (
	"context"
	"errors"
	"fmt"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// ancestorSynchronizeReason is the run reason stamped when a descendant
// pull request is re-enqueued after an ancestor PR's head moved (#1367).
const ancestorSynchronizeReason = "pull_request.ancestor_synchronize"

// stackStalenessStore is the minimal store seam repairStaleStackDescendants
// consumes. *store.Store satisfies it directly; unit tests may inject a
// recording fake.
type stackStalenessStore interface {
	MarkDescendantsStaleForAncestor(
		ctx context.Context,
		tenantID, owner, repo string,
		ancestorPR int,
		beforeSHA, afterSHA string,
	) ([]store.StaleDescendant, error)
	GetPendingReview(ctx context.Context, owner, repo string, prNumber int) (store.PendingReview, error)
	UpsertPendingReview(ctx context.Context, p store.PendingReview) error
}

func (h *Handler) stackStaleness() stackStalenessStore {
	if h.stackStalenessOverride != nil {
		return h.stackStalenessOverride
	}
	if h.store == nil {
		return nil
	}
	return h.store
}

// coalesceAncestorDelta merges a new ancestor move with an existing
// pending row's delta for the same ancestor PR, preserving the earliest
// before SHA and advancing the after SHA to the newest push.
func coalesceAncestorDelta(existingJSON string, incoming store.StackAncestorDelta) store.StackAncestorDelta {
	if prev, ok := store.ParseStackAncestorDelta(existingJSON); ok && prev.AncestorPR == incoming.AncestorPR {
		return store.StackAncestorDelta{
			AncestorPR: incoming.AncestorPR,
			BeforeSHA:  prev.BeforeSHA,
			AfterSHA:   incoming.AfterSHA,
		}
	}
	return incoming
}

// repairStaleStackDescendants runs on a pull_request synchronize delivery
// (#1367). It marks descendant reviews whose recorded stack vector names
// this PR as stale, invalidates their pr_findings dedupe fingerprints, and
// enqueues exactly one follow-up pending review per affected descendant
// carrying only the moved ancestor's before->after delta.
//
// Non-stacked PRs (or PRs with no stacked descendants) return 0 with no
// pending-review writes.
func (h *Handler) repairStaleStackDescendants(
	ctx context.Context,
	delivery string,
	installationID int64,
	tenantID string,
	pr prMeta,
) int {
	st := h.stackStaleness()
	if st == nil || pr.BeforeSHA == "" || pr.AfterSHA == "" || pr.BeforeSHA == pr.AfterSHA {
		return 0
	}
	descendants, err := st.MarkDescendantsStaleForAncestor(
		ctx, tenantID, pr.Owner, pr.Repo, pr.Number, pr.BeforeSHA, pr.AfterSHA,
	)
	if err != nil {
		if h.logger != nil {
			h.logger.Warn("stack staleness repair: mark descendants stale failed",
				"delivery", delivery,
				"pr", fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number),
				"before", pr.BeforeSHA,
				"after", pr.AfterSHA,
				"err", err,
			)
		}
		return 0
	}
	if len(descendants) == 0 {
		return 0
	}

	incomingDelta := store.StackAncestorDelta{
		AncestorPR: pr.Number,
		BeforeSHA:  pr.BeforeSHA,
		AfterSHA:   pr.AfterSHA,
	}

	enqueued := 0
	for _, desc := range descendants {
		delta := incomingDelta
		if existing, gerr := st.GetPendingReview(ctx, desc.Owner, desc.Repo, desc.PRNumber); gerr == nil {
			delta = coalesceAncestorDelta(existing.AncestorDeltaJSON, incomingDelta)
			if existing.HeadSHA != "" {
				// Preserve a newer head SHA already recorded on the
				// descendant's pending row.
				desc.HeadSHA = existing.HeadSHA
			}
			if existing.BaseRef != "" {
				desc.BaseRef = existing.BaseRef
			}
		} else if !errors.Is(gerr, store.ErrUnknownPendingReview) && h.logger != nil {
			h.logger.Warn("stack staleness repair: read pending review failed",
				"delivery", delivery,
				"descendant_pr", fmt.Sprintf("%s/%s#%d", desc.Owner, desc.Repo, desc.PRNumber),
				"err", gerr,
			)
			continue
		}

		instID := desc.InstallationID
		if instID <= 0 {
			instID = installationID
		}
		tID := desc.TenantID
		if tID == "" {
			tID = tenantID
		}
		if err := st.UpsertPendingReview(ctx, store.PendingReview{
			TenantID:          tID,
			Owner:             desc.Owner,
			Repo:              desc.Repo,
			PRNumber:          desc.PRNumber,
			HeadSHA:           desc.HeadSHA,
			BaseRef:           desc.BaseRef,
			InstallationID:    instID,
			AncestorDeltaJSON: delta.CanonicalJSON(),
			Reason:            ancestorSynchronizeReason,
		}); err != nil {
			if h.logger != nil {
				h.logger.Warn("stack staleness repair: enqueue descendant failed",
					"delivery", delivery,
					"descendant_pr", fmt.Sprintf("%s/%s#%d", desc.Owner, desc.Repo, desc.PRNumber),
					"err", err,
				)
			}
			continue
		}
		enqueued++
	}

	if h.logger != nil && enqueued > 0 {
		h.logger.Info("repaired stale stack descendants",
			"delivery", delivery,
			"ancestor_pr", fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number),
			"before", pr.BeforeSHA,
			"after", pr.AfterSHA,
			"descendants_enqueued", enqueued,
		)
	}
	return enqueued
}
