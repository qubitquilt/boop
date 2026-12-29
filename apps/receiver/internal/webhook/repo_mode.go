package webhook

// BOOP-551: how a review obtains its working tree.
//
// This file is the canonical statement of the two modes. Every other
// place that mentions a mode — the submit path, the runner's checkout,
// the docs — restates it in one line and points here, so the copies
// cannot drift apart.
//
// The shared mode is what BoopPr has always done: every review of
// a repository checks out into the same directory on the tenant's
// PVC, so a per-repo Kubernetes Lease serialises the reviews of
// one repository. That Lease is why a tenant runs one review of a
// repository at a time.
//
// The isolated mode gives each review its own directory on its own
// emptyDir. The tenant PVC keeps a git CACHE instead of a working
// tree: the review refreshes the cache with the pull request's head
// and clones a private repository that borrows the cache's objects
// through git's alternates.
//
// Two things follow from the working tree being private, and both
// are part of this mode:
//
//  1. The review path takes no Lease. Nothing two reviews of one
//     repository share needs a serialisation lock, so the per-repo
//     Lease has nothing left to guard. The submit path clears the
//     intent's Lease name in this mode (submit.go), and a submission
//     for a repository whose Lease another holder has starts instead
//     of parking.
//  2. Several reviews of one repository may run at once. What bounds
//     them is the tenant's concurrency budget (#1452) — how many
//     reviews the tenant may have in flight — and, before that
//     budget lands, the cluster's own resources.
//
// The mode is a platform setting rather than a tenant setting: it
// changes what the tenant PVC holds, and the PVC is provisioned by
// the onboarding controller for the whole platform.
//
// The default is the shared mode. A receiver that has never heard
// of this flag keeps the behaviour every existing review was
// written against; the deployed boop-config selects the isolated
// mode so up to ten reviews of one repository can run at once
// (workflow.ReviewPartitionConcurrency), bounded by the tenant's
// concurrency budget.
const (
	// RepoModeShared checks out into the tenant PVC's shared
	// directory and takes the per-repo Lease.
	RepoModeShared = "shared"
	// RepoModeIsolated gives each review its own directory and
	// borrows objects from a git cache on the tenant PVC.
	RepoModeIsolated = "isolated"
)

// repoModes is every mode this receiver knows, and the ONE place
// the vocabulary is written down.
//
// Both mode functions and the boot warning read this list. The
// vocabulary used to be written out in four places, and one of the
// drift directions - a mode added to the parse but not to the "is
// this known" check - silently restored the fallback: the mode would
// work and the warning would say it was unknown.
//
// The list is unexported and handed out as a copy: an exported
// slice is a mutable global, and a caller that appended to it would
// have changed what the receiver accepts.
var repoModes = []string{RepoModeShared, RepoModeIsolated}

// RepoModeNames returns every mode the receiver knows.
func RepoModeNames() []string {
	out := make([]string, len(repoModes))
	copy(out, repoModes)
	return out
}

// RepoModeDefault is the mode an unset value means.
const RepoModeDefault = RepoModeShared

// ParseRepoMode reads the mode from its configured value.
//
// An unknown value falls back to the shared mode, the same
// direction every other unknown setting in this package falls: a
// typo must not silently put the tenant on a path whose behaviour
// nobody has reviewed.
//
// The fallback is silent HERE, and the caller logs it: a typo in
// the env var would otherwise disable the isolated mode with
// nothing in the logs to say why the reviews still serialise.
func ParseRepoMode(raw string) string {
	for _, mode := range repoModes {
		if raw == mode {
			return mode
		}
	}
	return RepoModeDefault
}

// IsIsolatedMode reports whether the mode is the isolated one.
//
// The consume sites ask this question instead of comparing against
// the constant, so the comparison lives beside the vocabulary it
// compares and the two cannot drift apart.
func IsIsolatedMode(mode string) bool {
	return mode == RepoModeIsolated
}

// KnownRepoMode reports whether the configured value names a mode
// this receiver knows. The empty value is known: it means the
// default, the shared mode.
func KnownRepoMode(raw string) bool {
	if raw == "" {
		// The empty value means the default, which is known.
		return true
	}
	for _, mode := range repoModes {
		if raw == mode {
			return true
		}
	}
	return false
}
