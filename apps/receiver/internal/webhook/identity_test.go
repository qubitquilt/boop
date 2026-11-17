package webhook

import "github.com/michaelruelas/boop-receiver/internal/store"

// reviewJobName is the run identity the receiver builds for a review
// Job: the review facet, the given tenant, and the given attempt.
//
// The tests spell their coordinates out rather than reaching for the
// production helper, so a test that means "the canonical name" says
// so: attempt 0.
func reviewJobName(tenantID, owner, repo string, number int, sha string, attempt int) string {
	return store.BuildJobName(reviewIdentity(tenantID, owner, repo, number, sha, attempt))
}
