package webhook

// K8s Job reconciler (QUB-108).
//
// The receiver creates a K8s Job at submitJob time, but the
// Job runs in a pod that the receiver does not own. Without
// a reconciler, the dashboard's failure_class column is
// forever empty (the runner POSTs the application-level
// error string in UpdateRunStatus, but never the K8s
// container exit reason). The exception dock's first
// deliverable — "OOMKilled runs light up on day one" —
// requires the exit reason to land in the row.
//
// The reconciler polls Jobs in the receiver's namespace on a
// fixed cadence. For each Job whose status is terminal
// (Succeeded or Failed > 0), it reads the pod's last
// container state, extracts the exit reason
// (OOMKilled/Error/Completed/etc.), and writes it into the
// matching runs row via SetRunFailureClass.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// failureClassFromContainerState maps a pod's last container
// state to a dashboard failure_class string. The mapping
// follows the Phase 1 spec's exception-dock filter values:
//
//   - OOMKilled           → "oom_killed"
//   - Error               → "container_error"
//   - Completed (exit 0)  → "" (success, no class)
//   - CrashLoopBackOff    → "crash_loop"
//   - ImagePullBackOff    → "image_pull"
//   - anything else       → "container_<reason>"
//
// The values are the dashboard's filter chips, not K8s
// internals — keeping the K8s surface contained inside this
// function lets the dashboard evolve its taxonomy without
// touching the reconciler. Empty string means "Job exited
// cleanly"; SetRunFailureClass stores the empty string and
// the dashboard renders the row without a class pill.
func failureClassFromContainerState(cs corev1.ContainerState) string {
	if t := cs.Terminated; t != nil {
		return mapExitReason(t.Reason, t.ExitCode)
	}
	if w := cs.Waiting; w != nil {
		// Waiting means the pod never reached a terminal
		// state, but a stuck ImagePullBackOff /
		// CrashLoopBackOff still tells the dashboard
		// something — the row gets a "stuck" class so the
		// exception dock can highlight it. Without this,
		// an infinite CrashLoopBackOff silently shows up
		// as "running" forever.
		return mapWaitingReason(w.Reason)
	}
	return ""
}

func mapExitReason(reason string, exitCode int32) string {
	switch reason {
	case "":
		// "Completed" is the empty-reason case. Exit 0 is
		// a clean run; non-zero with no reason is the
		// generic Error case.
		if exitCode == 0 {
			return ""
		}
		return "container_error"
	case "Completed":
		return ""
	case "OOMKilled":
		return "oom_killed"
	case "Error":
		return "container_error"
	default:
		// Unknown reason — preserve the K8s value so an
		// operator can grep for it. Prefixed so it can't
		// collide with the dashboard's controlled
		// vocabulary.
		return "container_" + reason
	}
}

func mapWaitingReason(reason string) string {
	switch reason {
	case "CrashLoopBackOff":
		return "crash_loop"
	case "ImagePullBackOff", "ErrImagePull":
		return "image_pull"
	case "CreateContainerConfigError":
		return "config_error"
	default:
		if reason == "" {
			return ""
		}
		return "stuck_" + reason
	}
}

// StartJobReconciler kicks off a background loop that polls
// K8s Jobs in the receiver's namespace and backfills the
// failure_class column on terminal Jobs. It is best-effort:
// every tick is independent and any error is logged and
// swallowed. The returned cancel func stops the goroutine
// (safe to call multiple times).
//
// interval is the polling cadence. 0 → 30s default. The
// floor is 5s — a tight poll against the K8s API is
// wasteful and the dashboard's exception-dock view does
// not need sub-5s freshness.
//
// Why a poll instead of a watch/informer: the receiver is
// one replica and watches against its own in-cluster API
// server; an informer is the textbook answer but the
// restart-recovery complexity is not worth the freshness
// gain. A 30s poll is well below the operator's
// "I clicked the dashboard and didn't see the OOM yet"
// patience threshold.
// orphanGraceSeconds is the floor at which a "running" row with
// no heartbeat is considered orphaned by the reconciler. The
// dashboard's admin endpoint uses 5 minutes for its
// mark-orphaned bulk action; the reconciler needs a longer
// grace to avoid racing with a healthy in-flight review (a
// review can take 5-15 minutes to reach the first heartbeat on
// a slow OpenRouter call). 1 hour matches the K8s Job's
// TTLSecondsAfterFinished (jobbuilder.go:jobTTLSeconds = 3600),
// so any run whose Job has been TTL'd out is a candidate.
const orphanGraceSeconds = 3600

// terminalPodGoneGrace bounds how long a terminal Job with no
// classifiable pod keeps its failure-class concern open. A terminal
// Job's pods are not recreated — the Job controller only creates pods
// while the Job is running — so a missing pod is normally a reaped pod
// and the exit class is unknowable. The grace still covers a pod being
// reaped as the tick lands and a receiver restart inside that window;
// past it the concern closes so the Job settles instead of re-walking
// for its whole TTL with nothing to write.
const terminalPodGoneGrace = 2 * time.Minute

// reconcileTickTimeout bounds one reconciler tick.
const reconcileTickTimeout = 30 * time.Second

// orphanedLeaseGrace bounds how long a held per-repo Lease whose
// holder Job is absent from the namespace is left alone before the
// reconciler reaps it (#1447). AcquireLease stamps acquireTime and
// renewTime right before createJob (bounded by webhookTimeout = 8s),
// and a reconciler tick runs within reconcileTickTimeout (30s);
// keeping orphanedLeaseGrace strictly above both prevents racing a
// Job currently being created while recovering crashed receivers or
// failed cancel releases on the next tick after the window elapses.
const orphanedLeaseGrace = 1 * time.Minute

func (h *Handler) StartJobReconciler(ctx context.Context, interval time.Duration) func() {
	if h.store == nil || h.kube == nil {
		return func() {}
	}
	if interval <= 0 {
		interval = 30 * time.Second
	}
	if interval < 5*time.Second {
		interval = 5 * time.Second
	}
	h.logger.Info("job reconciler starting", "interval", interval, "orphan_grace_seconds", orphanGraceSeconds)
	pollerCtx, cancel := context.WithCancel(ctx)
	go func() {
		t := time.NewTimer(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pollerCtx.Done():
				return
			case <-t.C:
			}
			tickCtx, tickCancel := context.WithTimeout(pollerCtx, reconcileTickTimeout)
			h.reconcileRunLifecycleOnce(tickCtx)
			h.reconcileOnboardingsOnce(tickCtx)
			h.reconcileJobsOnce(tickCtx)
			tickCancel()
			t.Reset(interval)
		}
	}()
	return cancel
}

// reconcileRunLifecycleOnce is the store-side half of a
// reconciler tick — the rows whose Jobs are no longer (or
// never were) in the namespace.
//
// QUB-135: the orphan pass catches runs whose K8s Job has
// TTL'd out. reconcileJobsOnce only sees Jobs still in the
// namespace; once the Job is gone (TTL expired, GC'd, or
// never created because the receiver crashed), the run is
// orphaned. MarkOrphanedRuns queries the store directly and
// marks any "running" row with no heartbeat and older than
// the grace as failed with a synthetic "orphaned" reason.
// The grace (1h) matches jobTTLSeconds so a healthy review
// that just hasn't heartbeated yet is never caught.
//
// BOOP-143: the cancel transition runs FIRST and
// MarkOrphanedRuns skips cancel-requested rows — a
// deliberately canceled run must never be labeled an
// orphaned failure. The run's row transitions here (30s
// tick) rather than in the cancel handler, because the
// reconciler owns terminal classification and a direct
// write from the handler would race it.
func (h *Handler) reconcileRunLifecycleOnce(ctx context.Context) {
	if _, err := h.store.MarkCanceledRuns(ctx); err != nil {
		h.logger.Warn("reconcile mark canceled", "err", err)
	}
	// BOOP-528: when the durable orchestrator is enabled, the workflow's
	// ReceiveTimeout owns the dead-Job case. Skipping MarkOrphanedRuns
	// enforces one owner per transition and prevents the reconciler from
	// racing a parked workflow on the same running row. Legacy mode
	// (BOOP_ORCHESTRATOR_DBOS off) keeps the orphan pass unchanged.
	if h.cfg.OrchestratorDBOS {
		return
	}
	n, err := h.store.MarkOrphanedRuns(ctx, orphanGraceSeconds*time.Second)
	if err != nil {
		h.logger.Warn("reconcile mark orphaned", "err", err)
	} else if n > 0 {
		h.logger.Info("reconciled orphaned runs", "count", n)
	}
}

// onboardingGrace bounds how long a row may sit in "provisioning"
// with no init Job in the namespace before the reconciler calls the
// attempt dead. OnboardTenantRepo writes the row and then submits the
// Job microseconds later, so the window covers a slow API call and a
// receiver crash between the two — not a slow clone. A Job that is
// merely slow still exists, and existence is what the check tests.
const onboardingGrace = 10 * time.Minute

// onboardingClockSkew is how far behind the attempt's clock a terminal
// Job's creationTimestamp may read and still count as that attempt's
// own Job. The two values are not comparable at full precision, for two
// reasons: they come from different clocks (creationTimestamp from the
// API server, provisioning_since from the receiver on upsert or the
// database on a state write), and the API server records
// creationTimestamp as a whole second while the row clock keeps
// sub-second precision. Either one alone would make an exact comparison
// discard a genuine current-attempt failure — a Job created in the same
// second as the restamp already reads as older than its own attempt.
//
// Two seconds covers both and stays three orders of magnitude below a
// real leftover's age: a resync follows an attempt that has already run
// to its deadline or been TTL'd out.
//
// The tolerance is one-sided on purpose. It absorbs a Job that reads
// OLDER than it is, which is what a lagging API server clock and the
// whole-second truncation both produce. If the receiver's clock instead
// runs ahead of the API server by more than this, a genuine failure is
// not attributed here; it is reported when the Job reaches its TTL and
// the row falls into the not-found branch. Late, never wrong - which is
// the direction to fail in, so there is no symmetric correction.
const onboardingClockSkew = 2 * time.Second

// reconcileOnboardingsOnce is the onboarding half of a reconciler
// tick: it turns a wedged attempt into a "failed" row.
//
// Neither half of this could be answered before: the row said
// "provisioning" whether the clone was running or had died, and the
// Job that would have told the difference is deleted by
// TTLSecondsAfterFinished an hour after it finishes. A tenant seen
// nothing but a pulsing in-flight badge, forever.
//
// The two cases the walk resolves:
//
//   - the init Job exists and is terminal — the attempt is over and
//     the row never reached "ready", so the completion callback
//     never landed. Marked failed immediately.
//   - no init Job exists and the row is older than onboardingGrace —
//     the Job was TTL'd, deleted, or never created. Marked failed.
//
// A running Job is left alone, as is a row younger than the grace.
// Marking failed is not terminal for the user: Resync flips the row
// back to provisioning and submits a fresh Job, and
// createInitJobForTenantRepo replaces the finished one it finds.
//
// The mark is a compare-and-set on the snapshot
// (MarkOnboardingFailedIfProvisioning): the completion callback and a
// resync both legitimately move the row between the List above and the
// write below, and neither may be overwritten by a verdict reached
// before they did.
func (h *Handler) reconcileOnboardingsOnce(ctx context.Context) {
	if h.store == nil || h.kube == nil {
		return
	}
	rows, err := h.store.ListProvisioningTenantRepos(ctx)
	if err != nil {
		h.logger.Warn("reconcile onboardings: list", "err", err)
		return
	}
	for _, row := range rows {
		h.reconcileOneOnboarding(ctx, row)
	}
}

// provisionSystemActor attributes reconciler-observed provisioning
// failures (a terminal or vanished init Job) to the background loop
// rather than to a human admin. RecordAuditEvent rejects an empty
// actor, so the background path needs a stable name of its own.
const provisionSystemActor = "system:onboarding-reconciler"

// reconcilerInitJobFailedAction is reserved for the reconciler's
// verdict row: a terminal or vanished init Job, with the failure
// reason in details. Admin resume submissions use the disjoint
// provision.resume.* vocabulary instead.
const reconcilerInitJobFailedAction = "provision.init_job.failed"

// reconcileOneOnboarding classifies one provisioning row. Every
// unknown (a kube read error) leaves the row untouched: the next tick
// retries, and guessing a failure would be worse than the delay.
func (h *Handler) reconcileOneOnboarding(ctx context.Context, row store.TenantRepo) {
	// ListProvisioningTenantRepos filters on the column, so this is
	// structurally unreachable today; the check exists because a nil
	// here would panic a background goroutine, and a receiver crash is
	// a worse outcome than a skipped classification.
	if row.ProvisioningSince == nil {
		return
	}
	jobName := initJobNameFor(row.TenantID, row.Owner, row.Name)
	job, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, jobName, metav1.GetOptions{})
	var reason string
	switch {
	case err == nil:
		if !jobIsTerminal(job) {
			return
		}
		// A terminal Job is this attempt's only if it was created when
		// the attempt started. A resync restamps the clock before it
		// replaces the old terminal Job, so a tick landing in that gap
		// would otherwise read the PREVIOUS attempt's Job and call it
		// this one's failure — a verdict that self-heals at the new
		// Job's callback but shows "failed" until then.
		//
		// The tolerance is the whole comparison: see
		// onboardingClockSkew for why an exact one is unusable.
		//
		// What the tolerance buys in exchange is named here rather than
		// left as an oversight: a Job created inside the window before a
		// NEW attempt's clock is indistinguishable from that attempt's
		// own Job. Reaching it takes a second onboarding within two
		// seconds of the previous one, and the verdict is not durable —
		// the fresh attempt's callback overwrites it when the clone
		// succeeds. Telling them apart needs the attempt's identity on
		// the row (a stored Job UID and a migration), which is more
		// machinery than a self-healing corner earns.
		if job.CreationTimestamp.Time.Before(row.ProvisioningSince.Add(-onboardingClockSkew)) {
			return
		}
		// deriveTerminalState is the package's one derivation of what
		// a terminal Job says, and the string a review run's row
		// carries; an init Job's receipt should read the same way.
		status, errMsg, _ := deriveTerminalState(job)
		if status == store.StatusSucceeded {
			reason = fmt.Sprintf("init job %s succeeded but its completion callback never landed", jobName)
		} else {
			reason = fmt.Sprintf("init job %s failed: %s", jobName, errMsg)
		}
	case isNotFound(err):
		// The clock is guaranteed by the guard at the top of this
		// function; only its age decides whether a vanished Job is
		// evidence yet.
		if time.Since(*row.ProvisioningSince) < onboardingGrace {
			return
		}
		reason = fmt.Sprintf("init job %s is gone", jobName)
	default:
		h.logger.Warn("reconcile onboarding: read init job",
			"tenant", row.TenantID, "owner", row.Owner, "name", row.Name, "err", err)
		return
	}
	// The CAS is the race guard, not decoration: the completion
	// callback or a resync may have moved the row since the List.
	// Silence on a skipped mark is correct — the row's new state is the
	// truer answer than this tick's verdict.
	//
	// The other half of the bargain lives in
	// CompleteTenantRepoOnboarding: a justified failed mark is only
	// recoverable because that write is unconditional, so the resync's
	// fresh Job can still make the row ready. If that site ever grows a
	// prior-state guard, this mark stops being recoverable and this
	// comment is where the coupling is written down.
	marked, err := h.store.MarkOnboardingFailedIfProvisioning(ctx, row.TenantID, row.Owner, row.Name, *row.ProvisioningSince)
	if err != nil {
		h.logger.Warn("reconcile onboarding: mark failed",
			"tenant", row.TenantID, "owner", row.Owner, "name", row.Name, "err", err)
		return
	}
	if !marked {
		// CAS miss: the row moved between List and compare-and-set,
		// most likely because the completion callback won the race
		// (the normal path) or a concurrent reconciler tick already
		// marked it. Log the verdict we would have written so a
		// terminal or vanished init Job leaves a durable record even
		// when the CAS misses.
		h.logger.Warn("reconcile onboarding: skipped mark, CAS miss",
			"tenant", row.TenantID, "owner", row.Owner, "name", row.Name, "reason", reason)
		return
	}
	// Logged at Warn, not Info: paired with the audit row below, it
	// keeps the failure reason visible after the init Job's TTL
	// deletes the evidence an hour later.
	h.logger.Warn("reconcile onboarding: marked failed",
		"tenant", row.TenantID, "owner", row.Owner, "name", row.Name, "reason", reason)
	// #1140: mirror the verdict into the audit trail targeted at the
	// tenant so the admin tenant detail audit tab carries the failure
	// reason after the init Job's TTL reaps the evidence. A failed
	// provisioning pass is not a run, so no run status is written.
	h.recordProvisionAuditEvent(ctx, nil, provisionSystemActor, reconcilerInitJobFailedAction, row.TenantID, map[string]any{
		"owner":    row.Owner,
		"name":     row.Name,
		"init_job": jobName,
		"error":    reason,
	})
}

// reconcileJobsOnce runs one pass of the reconciler. It
// lists Jobs in the receiver's namespace, filters to
// terminal ones (succeeded or failed > 0), reads the
// matching pod's last container state, and backfills
// failure_class. Exposed (lowercase, package-internal) so
// the integration tests can drive a single pass without
// spawning a goroutine.
//
// BOOP-438: a terminal Job whose concerns are all closed
// (failure class classified with nothing left to write, run
// status terminal, Lease released or definitively
// unreleasable) leaves the walk for the rest of its TTL —
// only the BOOP-303 pending-head dispatch keeps firing for
// it. The settled set (h.settledJobs) is in-memory, keyed by
// Job identity rather than name (see settledJobKey), and
// pruned against each List, so a receiver restart costs one
// re-reconciliation per still-listed terminal Job and
// nothing more.
func (h *Handler) reconcileJobsOnce(ctx context.Context) {
	// BOOP-100: scope the walk to review Jobs. Every review Job already
	// carries `app: boop` (jobbuilder.go), so this excludes the retrospective
	// Job, which is labeled `app: boop-retrospective`.
	//
	// Without it, a retro Job walks four no-op writes per tick: it has no
	// `runs` row and no boop/owner or boop/repo annotations, so
	// SetRunFailureClass returns ErrUnknownRun, UpdateRunStatusIfRunning
	// matches 0 rows, MarkPRReviewStatusByRun finds nothing, and
	// releaseLeaseForJob short-circuits. All silent, all pointless, and all
	// confusing to whoever debugs the receiver next.
	//
	// This is a behavior change for any OTHER non-review Job that lacks
	// `app: boop` — but the onboarding init Job carries it, so current
	// behavior for it is preserved.
	jobs, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: "app=boop",
	})
	if err != nil {
		h.logger.Warn("reconcile list jobs", "err", err)
		return
	}
	// BOOP-303: the PRs with a review still in flight, computed from
	// the same List this pass already holds (one extra API call per
	// terminal Job per tick would buy one bit). A stale terminal Job
	// must not dispatch the pending head while a newer review for the
	// same PR is running: the newer run's own terminal transition owns
	// that dispatch, and on a path without the per-repo Lease the
	// duplicate follow-up would really start. Jobs without the
	// owner/repo annotations cannot name their PR and stay out of the
	// set; the in-dispatch job-slot check still covers those.
	activePRs := make(map[string]bool, len(jobs.Items))
	// BOOP-QUEUE: the repos with a live review, keyed owner/repo. The
	// per-repo Lease is held while any of these Jobs is active, so a
	// queued review for that repo must wait for another release.
	activeRepos := make(map[string]bool, len(jobs.Items))
	// BOOP-438: every Job identity the List returned, kept so the
	// settled set can drop entries for Jobs the namespace no longer
	// has.
	listed := make(map[string]bool, len(jobs.Items))
	// #1447: every Job name in the namespace (active or terminal),
	// used by the orphaned-Lease sweep to tell a Lease whose holder
	// Job still exists from one whose Job was deleted or TTL'd out.
	listedJobNames := make(map[string]bool, len(jobs.Items))
	for i := range jobs.Items {
		j := &jobs.Items[i]
		listed[settledJobKey(j)] = true
		listedJobNames[j.Name] = true
		if jobIsTerminal(j) {
			continue
		}
		if key, ok := reviewPRKey(j); ok {
			activePRs[key] = true
		}
		if owner, repo, ok := reviewRepoKey(j); ok {
			activeRepos[owner+"/"+repo] = true
		}
	}
	// Finish terminal concerns across the whole list before dispatching.
	// A follow-up can otherwise exhaust the shared tick context waiting
	// on a Lease whose terminal holder has not reached its release yet.
	pendingDispatch := make([]*batchv1.Job, 0, len(jobs.Items))
	for i := range jobs.Items {
		job := &jobs.Items[i]
		if !jobIsTerminal(job) {
			continue
		}
		name := job.Name
		key := settledJobKey(job)
		// BOOP-438: a settled Job's concerns are all closed; only
		// the BOOP-303 pending-head dispatch keeps firing for it.
		if h.jobSettled(key) {
			pendingDispatch = append(pendingDispatch, job)
			continue
		}
		// proceed, not "classified": a pod-less tick or a failed
		// failure-class write still walks the Job's remaining
		// concerns; done=false keeps the Job unsettled so a later
		// tick retries the write.
		failureClassProceed, failureClassDone := h.reconcileJobFailureClass(ctx, job)
		if !failureClassProceed {
			continue
		}
		statusProceed, statusDone := h.reconcileJobRunStatus(ctx, job, name)
		if !statusProceed {
			continue
		}

		// BOOP-16: release the per-repo Lease. The
		// holderIdentity is the Job name (set by
		// submitJob's acquireLease call), so the
		// release's compare-and-set clears the Lease
		// only if this Job still holds it. A stale
		// release (e.g. the Lease was already taken
		// by a re-submitted Job after the original
		// crashed mid-run) is logged and skipped so
		// the live runner's Lease is preserved.
		//
		// The Lease lookup uses the run row's
		// InstallationID + the Job's owner / repo
		// annotations. We read owner / repo off the
		// Job annotations (rather than the run row)
		// so the lookup does not silently drift if
		// a future schema migration adds an
		// owner / repo override path. The
		// InstallationID has to come from the run row
		// (the Job annotation does not carry it);
		// a pruned run row is logged at Debug and
		// skipped, which is the right behaviour for a
		// 365-day-old run whose Lease should already
		// have been released.
		leaseSettled := true
		if h.store != nil && h.kube != nil {
			leaseSettled = h.releaseLeaseForJob(ctx, name, job)
		}
		if failureClassDone && statusDone && leaseSettled {
			h.markJobSettled(key)
		}
		pendingDispatch = append(pendingDispatch, job)
	}
	// BOOP-438: drop entries for Jobs the namespace no longer
	// lists (the K8s TTL reaped them). A Job that somehow
	// re-appears simply re-reconciles once.
	h.pruneSettledJobs(listed)
	// #1447: reap Boop tenant-repo Leases whose holder Job no longer
	// exists in the namespace (past orphanedLeaseGrace so we never
	// race a Job currently being created). Runs before pendingDispatch
	// so any terminal-Job follow-up for the same repo sees the freed
	// Lease immediately.
	freedOrphanRepos := h.reapOrphanedLeases(ctx, listedJobNames)
	// BOOP-528: when the durable orchestrator is enabled, the workflow's
	// reconcile step and ReviewQueue own pending-review reconciliation
	// and queue scheduling. Stop before any Job-creating dispatch or
	// drain (pending-head dispatch, orphan-Lease repo drain, and
	// isolated-mode tenant drain) so the reconciler creates no Jobs.
	if h.cfg.OrchestratorDBOS {
		return
	}
	drainedRepos := make(map[string]bool, len(pendingDispatch))
	for _, job := range pendingDispatch {
		h.dispatchPendingHeadIfIdle(ctx, job, activePRs, activeRepos)
		if owner, repo, ok := reviewRepoKey(job); ok {
			drainedRepos[owner+"/"+repo] = true
		}
	}
	for _, r := range freedOrphanRepos {
		key := r.owner + "/" + r.repo
		if activeRepos[key] || drainedRepos[key] {
			continue
		}
		drainedRepos[key] = true
		h.drainQueuedReviewForRepoExcluding(ctx, r.owner, r.repo, 0, activePRs)
	}
	// BOOP-551: the tenant's concurrency budget. A tenant's work
	// waits for a tenant's slot, not for one repository's Lease, so
	// the drain is tenant-scoped. It runs once per tick, after the
	// terminal Jobs have released their leases, so a slot freed by a
	// finished review is filled in the same tick.
	//
	// The tenants are the ones with work queued: a tenant whose
	// budget blocked a submission has no live Job to trigger the
	// drain, and its work would otherwise sit until some other
	// tenant's review ended.
	//
	// A tenant whose run just terminated is in that set too - it has
	// queued work precisely because it was busy - so the terminal
	// Jobs' own tenant annotations add nothing to it.
	h.drainQueuedReviewsForTenants(ctx, activePRs)
}

// drainQueuedReviewsForTenants starts at most one queued review for
// each tenant that has a free slot.
//
// The tenants considered are the ones whose runs terminated in this
// pass and the ones with work queued. A tenant in the second set has
// no live Job of its own, so nothing else would ever wake it.
func (h *Handler) drainQueuedReviewsForTenants(ctx context.Context, activePRs map[string]bool) {
	if h.store == nil || h.kube == nil {
		return
	}
	// The tenant drain is the budget's drain, and the budget is only
	// consulted in the isolated mode. In the shared mode the per-repo
	// Lease is the limiter, and a budget-gated drain would be MORE
	// restrictive than it: a solo tenant with two repositories would
	// lose the second repository's concurrent review, because the
	// budget counts the tenant's runs across repositories.
	if h.cfg.RepoMode != RepoModeIsolated {
		return
	}
	// A tenant whose submissions were parked has no Job at all, so
	// it has to be found by the queue itself.
	queued, err := h.store.ListTenantIDsWithPendingReviews(ctx)
	if err != nil {
		h.logger.Warn("queue: list tenants with pending reviews", "err", err)
		return
	}
	// The tenants are drained in a stable order. The list arrives
	// in whatever order the query returned, so without the sort the
	// tenant that gets the tick's remaining budget is different
	// every time, and a tenant at the back of the queue can wait
	// several ticks under load for no reason other than the order
	// the query happened to produce.
	ids := make([]string, 0, len(queued))
	ids = append(ids, queued...)
	sort.Strings(ids)
	// The sort alone makes the starvation deterministic: the tenant
	// at the back of the order is the same one every tick, so under
	// load it waits for ever. The rotation is what breaks that -
	// each tick starts at a different tenant, so every tenant is
	// first once.
	ids = h.rotateTenantDrain(ids)
	// The tick's own budget for the drain. The tenants share it, so
	// the loop cannot spend the tick the reconciler needs for the
	// work that is not the drain.
	deadline := tickDrainDeadline(ctx, time.Now())
	for _, tenantID := range ids {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			h.logger.Debug("queue: tick drain budget spent", "tenants", len(ids))
			return
		}
		h.drainQueuedReviewForTenant(ctx, tenantID, activePRs, tenantDrainBudget(remaining))
	}
}

// tickDrainDeadline is the point in time the tenant drain stops
// spending this tick.
//
// It is the drain's own budget for the tick, capped by the context's
// deadline: the drain can never spend the tick the reconciler needs
// for the work that is not the drain.
func tickDrainDeadline(ctx context.Context, now time.Time) time.Time {
	deadline := now.Add(queueTickDrainBudget)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		return ctxDeadline
	}
	return deadline
}

// tenantDrainBudget is what one tenant gets of the tick's drain
// budget: its own budget, or what is left of the tick.
func tenantDrainBudget(remaining time.Duration) time.Duration {
	if remaining < queueTenantDrainBudget {
		return remaining
	}
	return queueTenantDrainBudget
}

// rotateTenantDrain returns the tenant order rotated so the tenant
// that loses the tick's remaining budget is a different one every
// tick.
//
// The rotation is relative to the order it is given, and it returns
// a new slice: rotating a list that was already rotated would turn
// the rotation into a shuffle, and the tenant at the front would
// come back after two ticks instead of after a full turn.
//
// The cursor belongs to the reconciler goroutine: the drain runs on
// the reconciler's tick and nowhere else, so nothing else writes it.
func (h *Handler) rotateTenantDrain(ids []string) []string {
	if len(ids) < 2 {
		return ids
	}
	start := h.tenantDrainCursor % len(ids)
	h.tenantDrainCursor = (start + 1) % len(ids)
	rotated := make([]string, 0, len(ids))
	rotated = append(rotated, ids[start:]...)
	rotated = append(rotated, ids[:start]...)
	return rotated
}

// settledJobKey names a settled entry by object identity, not by Job
// name. checkJobSlot deletes a failed Job and lets the replacement
// claim the same deterministic name; the List on the tick between the
// delete and the create can never show the name absent, so a
// name-keyed entry would suppress the replacement Job's terminal
// reconciliation for its whole life. UID is what distinguishes the
// two objects. The fake clientset in tests assigns no UID, so the
// name is the fallback there.
func settledJobKey(job *batchv1.Job) string {
	if job.UID != "" {
		return string(job.UID)
	}
	return job.Name
}

// jobSettled reports whether the Job identity already settled.
func (h *Handler) jobSettled(key string) bool {
	h.settledJobsMu.Lock()
	defer h.settledJobsMu.Unlock()
	_, ok := h.settledJobs[key]
	return ok
}

// markJobSettled records the Job identity as settled.
func (h *Handler) markJobSettled(key string) {
	h.settledJobsMu.Lock()
	defer h.settledJobsMu.Unlock()
	if h.settledJobs == nil {
		h.settledJobs = make(map[string]struct{})
	}
	h.settledJobs[key] = struct{}{}
}

// pruneSettledJobs drops identities the namespace no longer lists.
func (h *Handler) pruneSettledJobs(listed map[string]bool) {
	h.settledJobsMu.Lock()
	defer h.settledJobsMu.Unlock()
	for key := range h.settledJobs {
		if !listed[key] {
			delete(h.settledJobs, key)
		}
	}
}

// reconcileJobFailureClass writes the pod's K8s exit reason into the
// run row (QUB-108). A pruned run row (retention race) is the normal
// answer for old Jobs and logs at Debug, not Warn.
//
// The first bool answers "may the Job's remaining concerns run", NOT
// "was the exit classified": a pod-less tick or a failed
// SetRunFailureClass still proceeds. The second bool (BOOP-438)
// answers "is this concern closed for good": a transient write failure,
// or a pod that is not classifiable yet, keeps it open so a later tick
// retries, while ErrUnknownRun (the row was pruned) and a pod that has
// been gone past terminalPodGoneGrace close it — there is nothing left
// to write to. Only a pod-list failure returns proceed=false, because
// the Job's terminal state could not be read at all.
func (h *Handler) reconcileJobFailureClass(ctx context.Context, job *batchv1.Job) (proceed bool, done bool) {
	name := job.Name
	fc, classified, err := h.classifyJobExit(ctx, name)
	if err != nil {
		h.logger.Warn("reconcile classify", "job", name, "err", err)
		return false, false
	}
	if !classified {
		if since, ok := terminalSince(job); ok && time.Since(since) >= terminalPodGoneGrace {
			// Past the grace the pod is either reaped or stuck
			// without ever reporting a terminal state: the class is
			// unknowable, so the concern closes and the Job can
			// settle.
			h.logger.Debug("reconcile classify: pod gone past grace", "job", name)
			return true, true
		}
		// The pod is gone but still inside the grace, or its
		// containers have not reported a terminal state yet.
		// Writing "" here would erase a class an earlier pass
		// recorded, so leave the row alone and keep the concern
		// open for a later tick.
		return true, false
	}
	if err := h.store.SetRunFailureClass(ctx, name, fc); err != nil {
		// ErrUnknownRun = the run was pruned (retention
		// race). Not a reconciler error, just nothing
		// left to write to — the concern is closed. Any
		// other error is transient: log at Debug so the
		// noise floor stays low and let a later tick
		// retry the write.
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Debug("reconcile set failure class: run pruned", "job", name)
			return true, true
		}
		h.logger.Debug("reconcile set failure class", "job", name, "err", err)
		return true, false
	}
	return true, true
}

// runStatusStore is the narrow store surface the run-status concern
// owns. Handler.store is the production implementation; a test that
// needs a write failure injects a fake through
// Handler.runStatusStoreOverride.
type runStatusStore interface {
	UpdateRunStatusIfRunning(ctx context.Context, id string, status store.RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (bool, error)
	MarkPRReviewStatusByRun(ctx context.Context, runID string, status store.PRReviewStatus) (int64, error)
}

// runStatusSink resolves the store the run-status concern writes
// through. Production leaves the override nil.
func (h *Handler) runStatusSink() runStatusStore {
	if h.runStatusStoreOverride != nil {
		return h.runStatusStoreOverride
	}
	return h.store
}

// reconcileJobRunStatus backfills the run's terminal status
// (QUB-114) and completes the tracked PR's review status (BOOP-29).
//
// QUB-114: previously this loop only wrote failure_class, which left
// status="running" forever on any run whose runner never called
// /api/runs/{id}/status (a container_error / OOMKilled job where the
// process died before reaching the post-summary status post). The
// dashboard's live view showed these as in-progress until the 365-day
// retention tick pruned them. UpdateRunStatusIfRunning is a no-op when
// the runner already finalised the row, so a healthy run that finished
// via the normal stage → done transition is never overwritten.
//
// BOOP-29: the PR was marked in_flight with this Job name as
// last_review_run_id; the terminal condition completes it. A no-op
// result (0 rows) is the normal answer for runs that never anchored a
// tracked PR and for PRs whose last_review_run_id a newer review has
// already re-pointed — the stale completion must not overwrite the
// newer state.
//
// The first bool answers "may the Job's remaining concerns run": false
// when the terminal state is not derivable, or the run-row write
// failed. The second (BOOP-438) answers "is this concern closed for
// good" for every write it owns — the run row and the tracked PR. A
// failed MarkPRReviewStatusByRun keeps it open so a later tick retries,
// because the settle set would otherwise stop the only re-attempt.
func (h *Handler) reconcileJobRunStatus(ctx context.Context, job *batchv1.Job, name string) (proceed bool, done bool) {
	sink := h.runStatusSink()
	status, errMsg, endedAt := deriveTerminalState(job)
	if status == "" {
		return false, false
	}
	written, err := sink.UpdateRunStatusIfRunning(ctx, name, status, endedAt, nil, errMsg)
	if err != nil {
		h.logger.Debug("reconcile set status", "job", name, "err", err)
		return false, false
	}
	if written {
		h.logger.Info("reconciled orphaned run", "job", name, "status", status)
		// written=true means the runner never finalised the row, so
		// this is the only terminal count for the run (#872).
		h.recordReconciledTerminalOutcome(ctx, name, status, errMsg)
	}
	done = true
	switch status {
	case store.StatusSucceeded:
		if n, err := sink.MarkPRReviewStatusByRun(ctx, name, store.PRReviewReviewed); err != nil {
			h.logger.Debug("reconcile pr review status", "job", name, "err", err)
			done = false
		} else if n > 0 {
			h.logger.Debug("reconcile pr reviewed", "job", name, "rows", n)
		}
	case store.StatusFailed:
		if n, err := sink.MarkPRReviewStatusByRun(ctx, name, store.PRReviewFailed); err != nil {
			h.logger.Debug("reconcile pr review status", "job", name, "err", err)
			done = false
		} else if n > 0 {
			h.logger.Debug("reconcile pr failed", "job", name, "rows", n)
		}
	}
	return true, done
}

// recordReconciledTerminalOutcome folds a reconciler-finalised run into
// the #872 SLO counters. The tenant comes from the run row; a read
// failure skips the count rather than recording an optimistic one.
func (h *Handler) recordReconciledTerminalOutcome(ctx context.Context, id string, status store.RunStatus, errMsg string) {
	if h.store == nil || (status != store.StatusSucceeded && status != store.StatusFailed) {
		return
	}
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		return
	}
	h.CounterAccess().IncReviewTerminal(run.TenantID, status == store.StatusSucceeded)
	if status == store.StatusFailed && isDeadlineExceededError(errMsg) {
		h.CounterAccess().IncRunDeadlineExceeded()
	}
}

// dispatchPendingHeadIfIdle is the BOOP-303 post-exit re-dispatch. A
// push that landed while this Job ran is recorded in
// pr_pending_reviews; the terminal transition is where it becomes
// exactly one follow-up. The deferral precondition is computed across
// the whole Job list this pass already holds: while a newer review for
// the PR is still in flight, that run's own terminal transition owns
// the dispatch and the pending row survives until then — on a path
// without the per-repo Lease the duplicate follow-up would really
// start. The call is idempotent (job-slot check + head-guarded delete)
// and runs on every tick, so a dispatch that lost the Lease to the
// still-exiting pod retries here.
func (h *Handler) dispatchPendingHeadIfIdle(ctx context.Context, job *batchv1.Job, activePRs, activeRepos map[string]bool) {
	if key, ok := reviewPRKey(job); ok && activePRs[key] {
		h.logger.Debug("reconcile: newer review in flight; deferring the pending dispatch", "job", job.Name)
		return
	}
	// If the coalesced dispatch just claimed the repo Lease, do not
	// make the queue drain wait on it for the rest of this tick.
	if h.dispatchPendingReview(ctx, job.Name) {
		return
	}
	if owner, repo, ok := reviewRepoKey(job); ok && !activeRepos[owner+"/"+repo] {
		h.drainQueuedReviewForRepo(ctx, job, owner, repo, activePRs)
	}
}

// releaseLeaseForJob releases the BOOP-16 Lease for a
// terminal Job, if any. The Lease lookup goes through
// the store: the run row carries the InstallationID, the
// Job annotations carry the owner + repo, and the
// tenant_repo row carries the Lease name. The lease
// helper's compare-and-set on holderIdentity ensures a
// stale release (the Lease has been re-acquired by a
// newer Job since this one terminated) is a no-op rather
// than a corrupt clear.
//
// The function is best-effort. BOOP-438: the returned bool
// answers "is the release concern closed for good", which
// the walk uses to stop re-processing the Job. It closes
// on: a release that cleared the holder (logged once, at
// Info), a Lease that was already free (no log — nothing
// changed), no owner/repo annotations, a pruned run row,
// an unknown tenant or tenant_repo, an empty Lease name,
// and errLeaseNotProvisioned. A stale release also closes
// it: the CAS preserved the live holder (BOOP-16), the
// current holder's own terminal pass owns the release,
// and retrying cannot change the answer — surfaced once at
// Warn instead of on every tick. A transient lookup or
// K8s error reports the concern still open so a later
// tick retries.
func (h *Handler) releaseLeaseForJob(ctx context.Context, jobName string, job *batchv1.Job) bool {
	if job == nil {
		return true
	}
	owner := job.Annotations["boop/owner"]
	repo := job.Annotations["boop/repo"]
	if owner == "" || repo == "" {
		// Job without our annotations — most likely
		// not a Boop Job (e.g. an init Job that the
		// onboarding helper created). The init Job
		// does not hold a Lease, so there is nothing
		// to release.
		return true
	}
	run, err := h.store.GetRun(ctx, jobName)
	if err != nil {
		// ErrUnknownRun = pruned run. There is no row to
		// resolve the tenant through, and a pruned run is
		// a long-dead run whose Lease should already have
		// been released by an earlier reconciler pass —
		// the concern is closed. Anything else is
		// transient: log at Warn and retry next tick.
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Debug("reconcile release lease: run pruned", "job", jobName)
			return true
		}
		h.logger.Warn("reconcile release lease: run lookup", "job", jobName, "err", err)
		return false
	}
	leaseName, err := h.resolveTenantRepoLeaseName(ctx, run.TenantID, run.InstallationID, owner, repo)
	if err != nil {
		h.logger.Warn("reconcile release lease: tenant_repo lookup", "job", jobName, "owner", owner, "repo", repo, "err", err)
		return false
	}
	if leaseName == "" {
		return true
	}
	released, err := ReleaseLease(ctx, h.kube, h.cfg.TargetNamespace, leaseName, jobName)
	if err != nil {
		// errLeaseNotProvisioned is the "repo was
		// offboarded between submit and reconcile"
		// case; not a reconciler error. A stale
		// release is definitive too: the CAS preserved
		// the live holder (BOOP-16) and the current
		// holder's own terminal pass owns the release.
		// Both are logged so the dashboard surfaces
		// them, then closed — retrying cannot change
		// the answer. Every other error (conflict,
		// transient K8s failure) keeps the concern open
		// and is logged at Warn so a later tick
		// retries.
		if !errors.Is(err, errLeaseNotProvisioned) && !errors.Is(err, errLeaseStaleRelease) {
			h.logger.Warn("reconcile release lease", "job", jobName, "lease", leaseName, "err", err)
			return false
		}
		h.logger.Warn("reconcile release lease", "job", jobName, "lease", leaseName, "err", err)
		return true
	}
	// BOOP-438: the Info line fires only when the release
	// actually cleared a holder, and at most once per Job —
	// a settled Job never re-enters this path.
	if released {
		h.logger.Info("released lease", "job", jobName, "lease", leaseName)
	}
	return true
}

// resolveTenantRepoLeaseName resolves the provisioned K8s Lease name
// for (owner, repo) using tenantID when present or falling back to
// installationID for legacy runs. Returns ("", nil) when the tenant
// or tenant_repo row does not exist or has no Lease configured.
// Shared by releaseLeaseForJob (which reads owner/repo from Job
// annotations) and releaseLeaseForCanceledRun (which reads owner/repo
// from the run row after the Job has been deleted).
func (h *Handler) resolveTenantRepoLeaseName(ctx context.Context, tenantID string, installationID int64, owner, repo string) (string, error) {
	if owner == "" || repo == "" {
		return "", nil
	}
	if tenantID == "" && installationID != 0 {
		tenant, err := h.store.LookupTenantByInstallation(ctx, installationID)
		if err != nil {
			if errors.Is(err, store.ErrUnknownTenant) {
				return "", nil
			}
			return "", err
		}
		tenantID = tenant.ID
	}
	if tenantID == "" {
		return "", nil
	}
	repoRow, err := h.store.GetTenantRepo(ctx, tenantID, owner, repo)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenantRepo) {
			return "", nil
		}
		return "", err
	}
	return repoRow.LeaseName, nil
}

type orphanLeaseRepo struct {
	owner string
	repo  string
}

// reapOrphanedLeases lists Boop tenant-repo Leases in the target
// namespace and releases any held Lease whose holder Job is absent
// from listedJobNames and whose acquire/renew timestamp is older
// than orphanedLeaseGrace (#1447). ReleaseLease's CAS on
// holderIdentity preserves any live holder that acquired the Lease
// between the List and the Update. Returns the (owner, repo) pairs
// whose Leases were freed so the caller can drain queued reviews.
func (h *Handler) reapOrphanedLeases(ctx context.Context, listedJobNames map[string]bool) []orphanLeaseRepo {
	leases, err := h.kube.CoordinationV1().Leases(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: tenantRepoLeaseSelector,
	})
	if err != nil {
		h.logger.Warn("reconcile list leases", "err", err)
		return nil
	}
	now := time.Now()
	var freed []orphanLeaseRepo
	for i := range leases.Items {
		lease := &leases.Items[i]
		if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity == "" {
			continue
		}
		holder := *lease.Spec.HolderIdentity
		if listedJobNames[holder] {
			continue
		}
		if leaseWithinOrphanGrace(lease, now) {
			continue
		}
		// Confirm the holder Job is genuinely absent with an unfiltered
		// Get before releasing: a live Job missing the `app=boop` label
		// would be omitted from listedJobNames, and a transient Get error
		// must fail closed rather than dropping a live holder's Lease.
		if _, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, holder, metav1.GetOptions{}); err == nil {
			continue
		} else if !isNotFound(err) {
			h.logger.Warn("reconcile verify orphaned lease holder", "lease", lease.Name, "holder", holder, "err", err)
			continue
		}
		released, err := ReleaseLease(ctx, h.kube, h.cfg.TargetNamespace, lease.Name, holder)
		if err != nil {
			if !errors.Is(err, errLeaseNotProvisioned) {
				h.logger.Warn("reconcile release orphaned lease", "lease", lease.Name, "holder", holder, "err", err)
			}
			continue
		}
		if !released {
			continue
		}
		h.logger.Info("released orphaned lease", "lease", lease.Name, "holder", holder)
		if h.store != nil && !h.cfg.OrchestratorDBOS {
			if owner, repo, ok := h.resolveRepoForLease(ctx, holder, lease.Name); ok {
				freed = append(freed, orphanLeaseRepo{owner: owner, repo: repo})
			} else {
				h.logger.Warn("released orphaned lease but could not resolve repo for queue drain",
					"lease", lease.Name, "holder", holder)
			}
		}
	}
	return freed
}

// leaseWithinOrphanGrace reports whether the Lease was acquired or
// renewed within orphanedLeaseGrace of now, protecting a Job that is
// still being created right after AcquireLease succeeded.
func leaseWithinOrphanGrace(lease *coordinationv1.Lease, now time.Time) bool {
	if lease.Spec.RenewTime != nil && !lease.Spec.RenewTime.Time.IsZero() {
		return now.Sub(lease.Spec.RenewTime.Time) < orphanedLeaseGrace
	}
	if lease.Spec.AcquireTime != nil && !lease.Spec.AcquireTime.Time.IsZero() {
		return now.Sub(lease.Spec.AcquireTime.Time) < orphanedLeaseGrace
	}
	return false
}

// resolveRepoForLease maps a released orphaned Lease back to its
// (owner, repo) so queued reviews for that repository can drain.
func (h *Handler) resolveRepoForLease(ctx context.Context, holder, leaseName string) (string, string, bool) {
	if h.store == nil {
		return "", "", false
	}
	if run, err := h.store.GetRun(ctx, holder); err == nil && run.Owner != "" && run.Repo != "" {
		return run.Owner, run.Repo, true
	}
	if repoRow, err := h.store.GetTenantRepoByLeaseName(ctx, leaseName); err == nil && repoRow.Owner != "" && repoRow.Name != "" {
		return repoRow.Owner, repoRow.Name, true
	}
	return "", "", false
}

// deriveTerminalState maps a terminal K8s Job to the
// (status, error, ended_at) triple to write into the runs
// row. Returns ("", nil, nil) when the Job is not actually
// terminal (e.g. Failed=0/Succeeded=0 with only the Active
// counter ticking down — K8s marks the conditions a beat
// late, so callers should check jobIsTerminal first).
//
// The error message comes from the Job's Failed condition
// when present ("BackoffLimitExceeded" / "DeadlineExceeded"
// / a custom message), and from a synthetic
// "reconciled: <N> failed pods" line otherwise. The
// empty-status guard lets callers skip the write for a Job
// that the conditions haven't settled on yet.
func deriveTerminalState(job *batchv1.Job) (store.RunStatus, string, *time.Time) {
	var (
		status  store.RunStatus
		errMsg  string
		endedAt *time.Time
	)
	if job.Status.CompletionTime != nil {
		t := job.Status.CompletionTime.Time
		endedAt = &t
	}
	for _, c := range job.Status.Conditions {
		if c.Status != "True" {
			continue
		}
		switch c.Type {
		case batchv1.JobComplete:
			status = store.StatusSucceeded
		case batchv1.JobFailed:
			status = store.StatusFailed
			if c.Reason != "" {
				errMsg = c.Reason
				if c.Message != "" {
					errMsg = c.Reason + ": " + c.Message
				}
			} else if c.Message != "" {
				errMsg = c.Message
			} else if job.Status.Failed > 0 {
				errMsg = fmt.Sprintf("reconciled: %d failed pods", job.Status.Failed)
			}
		}
	}
	if status == "" && job.Status.Failed > 0 {
		status = store.StatusFailed
		if errMsg == "" {
			errMsg = fmt.Sprintf("reconciled: %d failed pods", job.Status.Failed)
		}
	}
	if status == "" && job.Status.Succeeded > 0 {
		status = store.StatusSucceeded
	}
	return status, errMsg, endedAt
}

// terminalSince reports when the Job reached a terminal state. The
// grace is anchored to that moment, never to StartTime: a review can run
// for 15 minutes, and a Job read before its CompletionTime lands would
// otherwise lose the grace before its first reconciliation. The terminal
// condition's transition time is the same moment, for a Job object read
// mid-update. ok is false when neither stamp exists, in which case the
// concern stays open rather than settling early.
func terminalSince(job *batchv1.Job) (since time.Time, ok bool) {
	if job.Status.CompletionTime != nil {
		return job.Status.CompletionTime.Time, true
	}
	for _, c := range job.Status.Conditions {
		if c.Status != corev1.ConditionTrue {
			continue
		}
		if c.Type != batchv1.JobComplete && c.Type != batchv1.JobFailed {
			continue
		}
		if !c.LastTransitionTime.IsZero() {
			return c.LastTransitionTime.Time, true
		}
	}
	return time.Time{}, false
}

// reviewPRKey names the PR a review Job belongs to, derived from the
// Job itself: the boop/owner and boop/repo annotations plus the
// pr-number label. This is NOT the same match hasActiveReviewForPR
// performs — that one selects on app=boop,pr-number and reads the
// annotations off each Job, so it never builds a key. A Job carrying
// pr-number but no annotations is therefore in flight to
// hasActiveReviewForPR and absent from a deferral set built on
// reviewPRKey; the in-dispatch job-slot check still covers such Jobs.
// Jobs that carry neither (the retro Job deliberately does not;
// onboarding-era Jobs may predate them) report not-ok here.
//
// The key is the coordinate itself, not a name. BOOP-522 made the run
// id a digest, so a name cannot be matched against a coordinate any
// more: the digest hides the pull request, the SHA and the attempt
// behind ten characters.
func reviewPRKey(job *batchv1.Job) (string, bool) {
	owner, repo := job.Annotations["boop/owner"], job.Annotations["boop/repo"]
	number := job.Labels["pr-number"]
	if owner == "" || repo == "" || number == "" {
		return "", false
	}
	n, err := strconv.Atoi(number)
	if err != nil || n <= 0 {
		return "", false
	}
	return reviewPRCoordinate(owner, repo, n), true
}

// reviewPRCoordinate names the pull request a review belongs to:
// owner/repo#number. It is the key the reconciler's deferral set is
// built on, so every lookup of a live review by pull request goes
// through this one function.
//
// It exists because the two sides drifted apart once. BOOP-522 made
// the run id a digest, so reviewPRKey stopped returning a Job name
// and started returning this coordinate, while the queue's drain
// kept looking up a Job name in the same map. The lookup never
// matched, the drain dispatched a queued review for a pull request
// that already had a live review, and that dispatch then waited out
// the Lease backstop instead of deferring.
func reviewPRCoordinate(owner, repo string, number int) string {
	return strings.ToLower(owner) + "/" + strings.ToLower(repo) + "#" + strconv.Itoa(number)
}

// reviewRepoKey names the repository a review Job belongs to. The
// BOOP-QUEUE drain uses it to decide whether this repo's Lease is
// free: an active Job for the repo means the Lease is held, whatever
// PR the queued work targets.
func reviewRepoKey(job *batchv1.Job) (string, string, bool) {
	owner, repo := job.Annotations["boop/owner"], job.Annotations["boop/repo"]
	return owner, repo, owner != "" && repo != ""
}

// jobIsTerminal reports whether the Job is in a state
// worth reconciling. Both "Succeeded > 0" and "Failed > 0"
// are terminal; "Active > 0" is not.
func jobIsTerminal(j *batchv1.Job) bool {
	return j.Status.Succeeded > 0 || j.Status.Failed > 0
}

// classifyJobExit reads the pod for the given Job and returns the
// failure_class to write plus whether the exit is classifiable at all.
// classified is false when the Job's pod is gone or any container has
// not reported a terminal (or stuck-waiting) state: the caller must not
// treat "" as a clean exit then, or a terminal Job whose pod is missing
// at classification time would settle with failure_class never
// populated. A clean exit is classified=true with an empty class — a
// clean container never closes the pod while a sibling is unresolved —
// and SetRunFailureClass stores it so the dashboard renders no class
// pill.
func (h *Handler) classifyJobExit(ctx context.Context, jobName string) (class string, classified bool, err error) {
	pods, err := h.kube.CoreV1().Pods(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: "job-name=" + jobName,
	})
	if err != nil {
		return "", false, err
	}
	// No pods yet — the Job might be queued, or the pod was reaped
	// before this pass. Nothing definitive to write; the caller
	// keeps the concern open.
	if len(pods.Items) == 0 {
		return "", false, nil
	}
	// Pick the most recent pod by start time. A
	// retry-on-failure Job creates multiple pods over
	// its lifetime; we want the LAST one because that's
	// the one whose exit reason should classify the
	// run.
	var latest *corev1.Pod
	for i := range pods.Items {
		p := &pods.Items[i]
		if latest == nil || podStartAfter(p, latest) {
			latest = p
		}
	}
	if latest == nil {
		return "", false, nil
	}
	// Walk the container states in reverse so the LAST state (e.g.
	// Terminated after a Waiting ImagePullBackOff) wins. A terminated
	// state is definitive even when it maps to the empty (clean-exit)
	// class, but a clean container must not close the pod while a
	// sibling is still unresolved: scan every container, let any
	// failure class win, and report the clean exit only when every
	// container has terminated.
	if len(latest.Status.ContainerStatuses) == 0 {
		return "", false, nil
	}
	unresolved := false
	for i := len(latest.Status.ContainerStatuses) - 1; i >= 0; i-- {
		c := latest.Status.ContainerStatuses[i]
		if t := c.LastTerminationState.Terminated; t != nil {
			if cls := mapExitReason(t.Reason, t.ExitCode); cls != "" {
				return cls, true, nil
			}
		}
		if t := c.State.Terminated; t != nil {
			if cls := mapExitReason(t.Reason, t.ExitCode); cls != "" {
				return cls, true, nil
			}
			continue
		}
		// A waiting container contributes a class only when the
		// taxonomy has one (ImagePullBackOff, CrashLoopBackOff, ...).
		// failureClassFromContainerState is that single mapping; an
		// empty return means there is nothing to write yet.
		if cls := failureClassFromContainerState(c.LastTerminationState); cls != "" {
			return cls, true, nil
		}
		if cls := failureClassFromContainerState(c.State); cls != "" {
			return cls, true, nil
		}
		// No terminal state and no sticky reason (running, or waiting
		// without a class): this container has not resolved.
		unresolved = true
	}
	if unresolved {
		return "", false, nil
	}
	return "", true, nil
}

// podStartAfter reports whether p started strictly after q.
// Used to pick the most recent pod when a Job has retried.
func podStartAfter(p, q *corev1.Pod) bool {
	if p.Status.StartTime == nil {
		return false
	}
	if q.Status.StartTime == nil {
		return true
	}
	return p.Status.StartTime.After(q.Status.StartTime.Time)
}
