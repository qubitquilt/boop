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
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// reviewFacet is the facet of a review run: the review profile's
// name (BOOP-538).
//
// The facet and the profile are one axis, not two: the facet values
// are the profile names, so a Job's name and its run's profile agree
// by construction. The review profile is the only profile that
// exists today; the auto-fix profile (BOOP-565) gets its own
// sibling of reviewIdentity when it lands.
const reviewFacet = store.ProfileReview

// reviewIdentity builds the run identity for a review Job.
//
// attempt is 0 for the first run of a head SHA. A re-run passes the
// number the run's coordinate has reached: the count of the runs
// already recorded for the tenant's, the repository's, the pull
// request's and the facet's coordinate.
func reviewIdentity(tenantID, owner, repo string, number int, sha string, attempt int) store.JobIdentity {
	return store.JobIdentity{
		TenantID: tenantID,
		Facet:    reviewFacet,
		Owner:    owner,
		Repo:     repo,
		Anchor:   strconv.Itoa(number),
		SHA:      sha,
		Attempt:  attempt,
	}
}
