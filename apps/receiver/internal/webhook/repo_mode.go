package webhook

// BOOP-551: how a review obtains its working tree.
//
// The shared mode is what BoopPr has always done: every review of
// a repository checks out into the same directory on the tenant's
// PVC, so a per-repo Kubernetes Lease serialises the reviews of
// one repository. That Lease is why a tenant runs one review at a
// time.
//
// The isolated mode gives each review its own directory on its own
// emptyDir. The tenant PVC keeps a git CACHE instead of a working
// tree: the review refreshes the cache with the pull request's head
// and clones a private repository that borrows the cache's objects
// through git's alternates. Nothing two reviews of one repository
// share, which is what makes a tenant's concurrency possible.
//
// The mode is a platform setting rather than a tenant setting: it
// changes what the tenant PVC holds, and the PVC is provisioned by
// the onboarding controller for the whole platform. A tenant's own
// concurrency is a separate thing — how many reviews it runs at
// once — and that is the per-tenant budget.
//
// The default is the shared mode. A receiver that has never heard
// of this flag keeps the behaviour every existing review was
// written against, and an operator who wants the isolated mode
// flips one env var.
const (
	// RepoModeShared checks out into the tenant PVC's shared
	// directory and takes the per-repo Lease.
	RepoModeShared = "shared"
	// RepoModeIsolated gives each review its own directory and
	// borrows objects from a git cache on the tenant PVC.
	RepoModeIsolated = "isolated"
)

// ParseRepoMode reads the mode from its configured value.
//
// An unknown value falls back to the shared mode, the same
// direction every other unknown setting in this package falls: a
// typo must not silently put the tenant on a path whose behaviour
// nobody has reviewed.
func ParseRepoMode(raw string) string {
	switch raw {
	case RepoModeIsolated:
		return RepoModeIsolated
	default:
		return RepoModeShared
	}
}
