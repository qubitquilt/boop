# BOOP-351: receiver — retrospective K8s Job builder

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-413 runs the gate) and the sampler ships disabled.


## Goal

Build the K8s Job that runs the retrospective analyzer, and stop the reconciler from trying to reconcile it.

`buildJob` is thoroughly review-specific and cannot be reused. Its first 22 lines are five mandatory validations that all assume a PR exists (`validateBaseRef`, `validateInstallationIDString`, `validatePreviousHeadSHA`, `validateHeadSHA`, positive PR number), then it hardwires `store.BuildJobName(owner, repo, pr, sha7)` and mints a Job token against that PR-shaped name. A retrospective has no PR.

## Background

Precedent for a second builder: `buildInitJobForTenantRepo` (`onboarding.go:173-323`) is a from-scratch ~150-line builder that deliberately **duplicates** the security contexts rather than extracting them. That duplication is the thing to fix while adding the third builder.

Two receiver paths will misbehave against a retro Job, and both are visible symptoms of the same missing piece — a way to say "this Job is not a review":

1. **`GET /api/reviews` reports it as a failed review.** `ListReviews` (`reviews.go:58`) selects `LabelSelector: "app=boop"` with no further filter, and buckets anything terminal within `failedWindow = 7d` as failed. A retrospective Job that exits non-zero appears to the operator as a failed customer review.
2. **The reconciler walks four no-op writes per tick.** `reconcileJobsOnce` (`k8s_reconcile.go:194`) lists with **no** label selector at all. For a retro Job with no `runs` row and no `boop/owner`/`boop/repo` annotations: `SetRunFailureClass` returns `ErrUnknownRun` → `Debug`; `UpdateRunStatusIfRunning` matches 0 rows → `(false, nil)` → no log; `MarkPRReviewStatusByRun` → `Debug`; `releaseLeaseForJob` short-circuits on the missing annotations. Four indexed lookups per tick, all silent. Harmless but wasteful, and it will produce confusing `Debug` lines for whoever debugs the receiver next.

The `onboarding` init Job is the accepted-noise precedent — it carries `app: boop` *and* both annotations, so it pollutes `/api/reviews` and walks the lease path today. A retro Job should not repeat that.

## Scope

### 1. Extract the shared security contexts

In `jobbuilder.go:252-279`, lift the two literals into package functions:

```go
func podSecurityContext() *corev1.PodSecurityContext
func containerSecurityContext() *corev1.SecurityContext
```

Both `buildJob` and `buildRetrospectiveJob` call them. Same values as today: `RunAsNonRoot`, `seccompProfile: RuntimeDefault`, `ReadOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, `Capabilities.Drop: [ALL]`.

**The `templateVars` struct keeps its exact field names** — 21 call sites across `pvc_test.go`, `handler_test.go`, and `k8s_reconcile_test.go` construct it by hand. This extraction moves literals out of one function; it does not touch the struct.

### 2. `buildRetrospectiveJob` in a new `internal/webhook/retro_job.go`

```go
func (h *Handler) buildRetrospectiveJob(c store.RetroCandidate, seed string) (*batchv1.Job, error)
```

Reuses: `jobRunAsUser` / `jobRunAsGroup` / `jobFSGroup`, `jobTTLSeconds`, `jobBackoffLimit`, `jobCPURequest` / `MemRequest` / `CPULimit` / `MemLimit`, `tmpVolume` / `tmpMountPath` (required — rootfs is read-only), `boopJobServiceAccount`, `mintJobToken` + `jobTokenDeadline`, `tenantRunnerImage`, and the shared security contexts.

Differences from `buildJob`, all deliberate:

| | Review Job | Retro Job |
|---|---|---|
| Name | `boop-<owner>-<repo>-<pr>-<sha7>` | `boop-retro-<runid-suffix>` — the Job token HMAC anchors on this, so it must be unique and URL-safe |
| Deadline | 1800 s (sized for a 25-min OpenRouter call) | **600 s.** A retro is 3 bounded LLM calls over a pre-fetched packet; if it has not finished in 10 min it is not going to. |
| Labels | `app: boop`, `pr-number`, `sha` | `app: boop-retrospective`, `boop.qubit/role: retrospective`, `boop.qubit/tenant`, `boop.qubit/stratum` |
| Annotations | 6 × `boop/*` | **`boop/owner` and `boop/repo` deliberately omitted** — this is what short-circuits `releaseLeaseForJob` |
| Env | ~35 `PR_*` vars | `BOOP_RETRO_MODE=1`, `BOOP_RETRO_RUN_ID`, `BOOP_RETRO_WINDOW_SEED`, `BOOP_DASHBOARD_URL`, `BOOP_DASHBOARD_TOKEN`, `BOOP_JOB_NAME`, `BOOP_RUN_URL` |
| Volumes | runner-config, private-key, openrouter-key, work/PVC, tmp | **runner-config** (the `retro.md` rubric mount), **openrouter-key only**, tmp |

The retrospective does **not** get the GitHub private key. It never calls the GitHub API — all evidence is already in the DB and RustFS. Dropping the mount is the point.

It does not get a work volume or PVC either.

### 3. Reconciler opt-out

`k8s_reconcile.go:195`:

```go
LabelSelector: "app=boop",
```

Every review Job already carries `app: boop` (`jobbuilder.go:294`), so this narrows the reconciler to reviews and nothing else. **This is a behavior change**: the `onboarding` init Job also carries `app: boop` today, so it stays in scope, which preserves current behavior for it. The retro Job is the first Job excluded.

`/api/reviews` needs no change — its selector is already `app=boop`, and `boop-retrospective` does not match it. Verify this with a test rather than trusting it; the whole reason retro Jobs get `app: boop-retrospective` is that one selector, and a future edit to either string is easy.

### 4. Tests

- `TestRetroJobExcludedFromReviews` — a built retro Job is not matched by the `app=boop` selector.
- `TestRetroJobNoReviewAnnotations` — no `boop/owner` / `boop/repo`, so `releaseLeaseForJob` returns before touching the Lease store.
- `TestRetroJobTokenAnchorsOnJobName` — a token minted for Job A fails against Job B (the HMAC anchor property from `jobtoken.go:78`).
- `TestReconcilerIgnoresNonReviewJobs` — a terminal retro Job in the fake clientset produces no run-status write.
- `TestSharedSecurityContextsUnchanged` — a golden compare of the two contexts against the pre-extraction values. This is the test that makes the extraction safe.

## Non-goals

- **No change to `buildJob`'s validation, env block, or volume set.** The extraction is the only edit to it.
- No cron-managed Job (the receiver does not have RBAC for it and the loop already owns dispatch).
- No retro Job per stratum type. One shape, one builder.
- No retry-on-failure wiring. `jobBackoffLimit = 0` matches every other Job here; a failed retro is recorded as failed and the run stays available for a manual re-run.

## Effort

~250 lines including tests. The extraction is 20 lines; the builder is 150; the reconciler selector is 1.

## Related

- BOOP-350 — the sampler that calls this
- BOOP-352 — the runner-side `BOOP_RETRO_MODE=1` entry point
- BOOP-349 — `store.RetroCandidate`, the input type
- BOOP-334 — "every audited run was local-recorder, so the live posting path has not been exercised"; this Job is another path that needs a live smoke test before it is trusted