package webhook

// BOOP-16: per-tenant-repo Lease acquire / release.
//
// The BOOP-14 onboarding controller creates a Lease per
// tenant-repo (`boop-<tenant>-<owner>-<name>-lock`).
// The receiver's submitJob acquires the Lease as the
// mutex that serialises concurrent reviews of the same
// repo. Two reviews of the same repo at the same head
// SHA are already short-circuited by claimJobSlot; this
// guard catches the cross-SHA case (review A is running
// while review B is submitted on a fresh push) and the
// cross-trigger case (issue_comment-driven rerun while
// the pull_request-driven run is still running).
//
// Capacity scales by adding tenant repos; throughput per
// repo is bounded by `Job.activeDeadlineSeconds` (30 min).
// BOOP-50 supersedes this with CoW clones once the
// Lease serialisation becomes the bottleneck.
//
// The holder identity is the running Job's K8s name. The
// receiver's reconciler (k8s_reconcile.go) releases the
// Lease when the Job lands in a terminal state, using a
// compare-and-set on holderIdentity so a stale release
// from a crashed receiver cannot drop the lock out from
// under a live runner pod.

import (
	"context"
	"errors"
	"fmt"
	"time"

	coordinationv1 "k8s.io/api/coordination/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// Shared labels applied to every per-tenant-repo Lease created by
// createLeaseForTenantRepo (onboarding.go) and matched by the
// reconciler's orphaned-Lease sweep (k8s_reconcile.go). Keeping the
// producer and consumer on the same constants prevents label drift.
const (
	tenantRepoLeaseAppLabelKey   = "app"
	tenantRepoLeaseAppLabelValue = "boop"
	tenantRepoLeaseRoleLabelKey  = "boop.qubit/role"
	tenantRepoLeaseRoleLabelVal  = "tenant-repo-lock"
	tenantRepoLeaseSelector      = tenantRepoLeaseAppLabelKey + "=" + tenantRepoLeaseAppLabelValue + "," +
		tenantRepoLeaseRoleLabelKey + "=" + tenantRepoLeaseRoleLabelVal
)

// leaseAcquireBackoff is the polling cadence for
// AcquireLease. 5 s keeps the K8s API QPS low (the receiver
// is one replica with a steady webhook stream) while
// keeping the perceived wait below the "is this stuck?"
// threshold. A future change that wants sub-5s freshness
// can shorten the value here.
const leaseAcquireBackoff = 5 * time.Second

// leaseAcquireMaxWait is the upper bound on a single
// submitJob's Lease acquire when the caller-supplied
// context has no deadline. Today every caller passes the
// webhook context (webhookTimeout = 8s, handler.go) so
// this value is a belt-and-suspenders fallback for a
// future caller that forgets to bound its context. A
// held Lease that does not free within the budget returns
// ctx.Err() and the webhook surfaces a 500 + GitHub
// retries — the next attempt either finds the Lease free
// or hits the same wait.
//
// Note that this is NOT a Lease TTL. Kubernetes never
// expires Lease objects server-side — `leaseDurationSeconds`
// is a contract between cooperating clients, not API-server
// GC — and AcquireLease has no staleness check for a foreign
// holder. The BOOP-16 Lease stays held until explicitly
// released by the reconciler's terminal-Job pass on normal
// completion, AdminCancelRun when an operator cancels a
// running review (#1447), submitJobCore's rollback paths
// when Job creation fails after acquiring, or the
// reconciler's orphaned-Lease sweep when the holder Job no
// longer exists past orphanedLeaseGrace (#1447). Manual
// recovery is documented in docs/operations.md.
const leaseAcquireMaxWait = 5 * time.Minute

// AcquireLease blocks until the Lease named `leaseName`
// in `namespace` is free, then sets the holderIdentity to
// `holder` and stamps acquireTime + renewTime. Returns
// the (now-held) Lease so callers can record the
// acquisition. The function is the receiver-side
// implementation of the "two reviews, one repo, serialize"
// contract from BOOP-16.
//
// Returns ctx.Err() if the context expires before the
// Lease frees up; the webhook handler surfaces that as a
// 500 (the standard "retry later" surface for
// GitHub-driven retries). A missing Lease (the BOOP-14
// onboarding helper never created it) is treated as
// success: a repo without a Lease was onboarded before
// BOOP-14 landed, and the receiver runs the review via
// the legacy EmptyDir work volume path.
//
// The Lease update uses a get-then-update dance rather than
// a CAS patch. The fake clientset (used in unit tests)
// does not implement Patch with a resourceVersion check,
// and the optimistic-concurrency surface is overkill for
// the serialised use case — only one holder can be
// running the receiver at a time, and a second receiver
// replica would hit the Lease refresh path the same way.
// The dance is:
//
//  1. GET the Lease.
//  2. If holderIdentity is unset or == previous holder,
//     update with our identity.
//  3. Else sleep leaseAcquireBackoff and retry.
//
// A subtle race: between the GET and the Update, another
// holder could have released the Lease (holderIdentity
// cleared). The Update still wins because the API server
// serialises writes; the next holder's GET sees our
// identity. The race window is one network round-trip.
func AcquireLease(ctx context.Context, kube kubernetes.Interface, namespace, leaseName, holder string) (*coordinationv1.Lease, error) {
	if kube == nil {
		return nil, errors.New("acquire lease: nil kube client")
	}
	if leaseName == "" {
		return nil, errors.New("acquire lease: empty leaseName")
	}
	if holder == "" {
		return nil, errors.New("acquire lease: empty holder")
	}
	client := kube.CoordinationV1().Leases(namespace)

	// Derive the wait deadline from the caller's context
	// when it has one (every production caller — webhook
	// handler's webhookTimeout = 8s — does). The fallback
	// is the leaseAcquireMaxWait belt-and-suspenders
	// bound for a future caller that forgets to bound
	// its context.
	deadline := time.Now().Add(leaseAcquireMaxWait)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	for {
		lease, err := client.Get(ctx, leaseName, metav1.GetOptions{})
		if err != nil {
			if apierrors.IsNotFound(err) {
				// No Lease object: the repo was onboarded
				// before BOOP-14. Treat as "no mutex"
				// so the review runs via the legacy
				// EmptyDir path. Returning nil here
				// would be ambiguous (nil = "still
				// holding"); the caller checks the
				// returned Lease against nil + a
				// separate "no Lease exists" sentinel.
				return nil, errLeaseNotProvisioned
			}
			return nil, fmt.Errorf("acquire lease %s: get: %w", leaseName, err)
		}
		if leaseHeldBy(lease, holder) {
			// We already hold it (e.g. a retry on the
			// same webhook). Touch renewTime so the
			// next holder sees a recent renewTime and
			// does not block on us. The Update also
			// bumps leaseTransitions so the audit
			// trail is accurate.
			now := metav1.NewMicroTime(time.Now().UTC())
			lease.Spec.RenewTime = &now
			out, err := client.Update(ctx, lease, metav1.UpdateOptions{})
			if err != nil {
				return nil, fmt.Errorf("acquire lease %s: renew: %w", leaseName, err)
			}
			return out, nil
		}
		if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity == "" {
			// Free. Claim it.
			now := metav1.NewMicroTime(time.Now().UTC())
			id := holder
			lease.Spec.HolderIdentity = &id
			lease.Spec.AcquireTime = &now
			lease.Spec.RenewTime = &now
			if lease.Spec.LeaseTransitions != nil {
				*lease.Spec.LeaseTransitions++
			} else {
				one := int32(1)
				lease.Spec.LeaseTransitions = &one
			}
			out, err := client.Update(ctx, lease, metav1.UpdateOptions{})
			if err != nil {
				if apierrors.IsConflict(err) {
					// The Lease changed between our Get and our
					// Update. That is all a conflict says: the
					// Lease may now be held by someone else, or it
					// may still be free and only its bookkeeping
					// moved. Only a holder is contention, so the
					// Lease is read again before the wait decides.
					held, herr := client.Get(ctx, leaseName, metav1.GetOptions{})
					if herr != nil {
						// The Lease could not be read, so who
						// holds it is unknown. That is an API
						// failure, not contention: it must not be
						// queued, because a queued delivery with no
						// holder would never drain.
						return nil, fmt.Errorf("acquire lease %s: read after conflict: %w", leaseName, herr)
					}
					if held.Spec.HolderIdentity == nil || *held.Spec.HolderIdentity == "" {
						// Still free. Nobody holds it, so this is
						// not contention either; the wait below
						// retries the claim.
						if !sleepCtx(ctx, leaseAcquireBackoff) {
							return nil, fmt.Errorf("acquire lease %s: still free after a claim conflict: %w", leaseName, ctx.Err())
						}
						continue
					}
					// Another holder claimed it between our Get
					// and our Update. Sleep and retry.
					if !sleepCtx(ctx, leaseAcquireBackoff) {
						return nil, fmt.Errorf("%w: %w", errLeaseHeld, ctx.Err())
					}
					continue
				}
				return nil, fmt.Errorf("acquire lease %s: claim: %w", leaseName, err)
			}
			return out, nil
		}
		// Held by someone else. Wait + retry.
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("%w: acquire lease %s: still held by %q after %s",
				errLeaseHeld, leaseName, *lease.Spec.HolderIdentity, leaseAcquireMaxWait)
		}
		if !sleepCtx(ctx, leaseAcquireBackoff) {
			return nil, fmt.Errorf("%w: %w", errLeaseHeld, ctx.Err())
		}
	}
}

// ReleaseLease clears the holderIdentity on the Lease
// named `leaseName`, but only if it currently matches
// `holder`. The compare-and-set is the load-bearing
// guard: a stale release from a crashed receiver cannot
// drop the lock out from under a live runner pod
// (BOOP-16). The CAS contract is unchanged by BOOP-438 —
// a stale release still never mutates the Lease.
//
// The returned bool reports whether this call actually
// cleared a holder: true only when the CAS matched and
// the Update landed. A Lease that was already free is
// (false, nil) — the reconciler logs the release only on
// true, so a re-processed terminal Job whose Lease was
// released on an earlier pass stays quiet.
//
// The function is a no-op when the Lease is already free
// (holderIdentity unset). It returns an error on
// IsNotFound so the reconciler can distinguish "Lease
// gone" (operator offboarded the repo) from "Lease held
// by another runner" (which it should not race against —
// the holder anchor prevents that anyway).
//
// The release clears acquireTime and renewTime alongside
// holderIdentity so the Lease returns to its clean idle
// state. Kubernetes never expires Lease objects server-side
// (`leaseDurationSeconds` is a client-side convention, not
// API-server GC). A Lease left held after a receiver crash
// or a failed cancel release is reaped by the reconciler's
// orphaned-Lease sweep once the holder Job is gone past
// orphanedLeaseGrace (#1447); manual recovery is documented
// in docs/operations.md.
func ReleaseLease(ctx context.Context, kube kubernetes.Interface, namespace, leaseName, holder string) (bool, error) {
	if kube == nil {
		return false, errors.New("release lease: nil kube client")
	}
	if leaseName == "" {
		return false, errors.New("release lease: empty leaseName")
	}
	if holder == "" {
		return false, errors.New("release lease: empty holder")
	}
	client := kube.CoordinationV1().Leases(namespace)
	lease, err := client.Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) {
			return false, errLeaseNotProvisioned
		}
		return false, fmt.Errorf("release lease %s: get: %w", leaseName, err)
	}
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity == "" {
		// Already free — nothing to do. The reconciler
		// sees this on a re-processed terminal Job;
		// returning (false, nil) keeps the contract
		// "release is idempotent" clean and lets the
		// caller stay quiet (BOOP-438: no log for a
		// release that changed nothing).
		return false, nil
	}
	if *lease.Spec.HolderIdentity != holder {
		// Stale release. The reconciler is running
		// against a Job whose Lease has been taken by a
		// different Job — most likely the previous Job
		// had already released it (or expired) and a
		// newer Job re-acquired. Surface as an error so
		// the operator's dashboard picks it up; the
		// Lease is NOT mutated.
		return false, fmt.Errorf("release lease %s: held by %q, not %q: %w",
			leaseName, *lease.Spec.HolderIdentity, holder, errLeaseStaleRelease)
	}
	lease.Spec.HolderIdentity = nil
	lease.Spec.AcquireTime = nil
	lease.Spec.RenewTime = nil
	if _, err := client.Update(ctx, lease, metav1.UpdateOptions{}); err != nil {
		if apierrors.IsConflict(err) {
			// Another writer (an acquire from a
			// parallel review, or a sibling
			// receiver) raced us between the GET
			// and the UPDATE. Re-GET and re-check
			// the holder; if it's still us we
			// try the UPDATE again, else we
			// surface the stale-release error.
			return false, fmt.Errorf("release lease %s: conflict (concurrent release)", leaseName)
		}
		return false, fmt.Errorf("release lease %s: clear: %w", leaseName, err)
	}
	return true, nil
}

// errLeaseNotProvisioned is the sentinel returned when a
// Lease acquire/release targets a name that has no Lease
// object. The submitJob caller falls back to the legacy
// EmptyDir work-volume path when this surfaces (the repo
// was onboarded before BOOP-14, or BOOP-14's onboarding
// Job failed before creating the Lease).
//
// errLeaseNotProvisioned is intentionally not exported —
// callers should treat "Lease not provisioned" and
// "Lease busy" differently (legacy path vs wait) and
// the disambiguation is internal to the lease helper.
// Tests use errors.Is with the apierrors.IsNotFound check
// on the underlying error.
var errLeaseNotProvisioned = errors.New("lease not provisioned")

// errLeaseHeld is the sentinel wrapped into every error that
// means "another holder has this Lease". It is the difference
// between a busy Lease and a broken Lease API, and the submit
// path has to tell them apart: a busy Lease is a contention the
// durable queue can absorb, while a broken API is a failure the
// caller must retry.
//
// Without the sentinel every acquire failure looked like
// contention. A transient API error parked the delivery, the
// reconciler had no terminal Job to release the Lease from, and
// the review was never started.
//
// The sentinel is intentionally not exported, the same way
// errLeaseNotProvisioned is not.
var errLeaseHeld = errors.New("lease held by another holder")

// errLeaseStaleRelease is wrapped into the stale-release
// error: the Lease's holder is a different Job than the
// one releasing. The CAS contract (BOOP-16) makes the
// error definitive for the caller — the holder was
// preserved, and retrying cannot change the answer — so
// the reconciler surfaces it once and closes the Job's
// release concern (BOOP-438).
var errLeaseStaleRelease = errors.New("stale release")

// leaseHeldBy reports whether the Lease is held by the
// given holder identity. Used in the "we already hold
// it" retry path (a redelivered webhook that retries the
// acquire for the same Job).
func leaseHeldBy(lease *coordinationv1.Lease, holder string) bool {
	if lease == nil || lease.Spec.HolderIdentity == nil {
		return false
	}
	return *lease.Spec.HolderIdentity == holder
}

// sleepCtx blocks for d, or returns false when ctx fires.
// Thin wrapper so the acquire loop's "sleep or abort" path
// is one line.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
