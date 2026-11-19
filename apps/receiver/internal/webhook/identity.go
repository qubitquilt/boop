package webhook

// The run identity (BOOP-522).
//
// The run id is the K8s Job name, the runs table's primary key and
// the URL path segment in every runner POST. The store builds it (see
// store.JobIdentity); this file is the receiver's side of it: the
// parts every review path has to agree on.
//
// The identity's parts:
//
//   - the tenant, so two tenants on one GitHub org are two runs;
//   - the facet, the runner profile's name, so a review and a coding
//     run on one head SHA are two runs;
//   - the repository;
//   - the anchor, the pull request the run is about. It leaves the
//     visible part of the name and rides the digest instead, because
//     a name that carried the pull request could not also carry a
//     length budget;
//   - the head SHA;
//   - the attempt, 0 for the first run of a head SHA and the next
//     number for a re-run.
//
// Every path that names a review Job builds its identity here, so the
// parts cannot drift between the paths: a webhook delivery, a
// coalesced push, an on-demand review and a re-run all have to agree
// on what a run is called.

import (
	"context"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// reviewFacet is the facet of a review run: the review profile's
// name (BOOP-538).
//
// The facet and the profile are one axis, not two: the facet values
// are the profile names, so a Job's name and its run's profile agree
// by construction.
const reviewFacet = store.ProfileReview

// anchorIdentity builds the identity for an explicit anchor
// (BOOP-559). Both halves of the anchor ride the digest, so the
// same SHA under two anchors produces two run ids. The caller
// owns what a subject is; the identity only hashes it.
func anchorIdentity(tenantID, owner, repo, anchorType, anchorRef, sha string, attempt int, facet string) store.JobIdentity {
	return store.JobIdentity{
		TenantID:   tenantID,
		Facet:      facet,
		Owner:      owner,
		Repo:       repo,
		AnchorType: anchorType,
		AnchorRef:  anchorRef,
		SHA:        sha,
		Attempt:    attempt,
	}
}

// facetIdentity is reviewIdentity for an explicit facet (BOOP-522,
// BOOP-565). The run's facet is the profile it runs under, so an
// auto-fix run and a review of the same head SHA are two runs with
// two ids. Its anchor is the pull request: the PR number is both
// the anchor reference and the pr_number column (BOOP-559).
func facetIdentity(tenantID, owner, repo string, number int, sha string, attempt int, facet string) store.JobIdentity {
	return anchorIdentity(tenantID, owner, repo,
		string(store.AnchorTypePR), strconv.Itoa(number),
		sha, attempt, facet)
}

// reviewIdentity builds the run identity for a review Job.
//
// attempt is 0 for the first run of a head SHA. A re-run passes the
// number the run's coordinate has reached: the count of the runs
// already recorded for the tenant's, the repository's, the pull
// request's and the facet's coordinate.
func reviewIdentity(tenantID, owner, repo string, number int, sha string, attempt int) store.JobIdentity {
	return facetIdentity(tenantID, owner, repo, number, sha, attempt, reviewFacet)
}

// countRunsForAnchor returns the attempt count for a run's coordinate.
// PR anchors keep the pr_number-keyed count, which also sees rows
// written before the anchor columns existed. Other anchors count by
// their stored type and reference: their pr_number is NULL, so the
// PR count sees none of them and a re-run would reuse attempt 0.
func (h *Handler) countRunsForAnchor(ctx context.Context, tenantID, owner, repo, anchorType, anchorRef string, prNumber int, facet string) (int, error) {
	if anchorType == string(store.AnchorTypePR) {
		return h.store.CountRunsForCoordinate(ctx, tenantID, owner, repo, prNumber, facet)
	}
	return h.store.CountRunsForAnchor(ctx, tenantID, owner, repo, anchorType, anchorRef, facet)
}
