# BOOP-396: ci — raise the runner ceiling and bound the runner pods

## Status

Implemented: the doc half landed via PR #389; the manifest half
(`maxRunners: 8` + runner requests/limits) lives in `homelab-infra` on
`ci/boop-383-runner-ceiling`. Measured 2026-10-12 evening, post-402/403
(BOOP-418):

- **maxRunners reads 8** on `boop-runner-set` (live `kubectl get
  autoscalingrunnersets -n arc-runners`). First criterion ✓.
- **Queue wait 2.0s median** across the 3 self-hosted jobs that ran
  post-change (target < 120s ✓). Sample is thin by design: 21 other
  self-hosted jobs today were cancelled by BOOP-397's new concurrency
  groups, so superseded pushes no longer queue-build. The criterion's
  "two consecutive pushes" observation still wants a deliberate run.
- **Zero runner evictions** in the window ✓.
- **Node CPU:** the runner pod (node-4) reads 4% during CI; node-5
  reads 90% from production (frigate/plane/datastore), not CI. The
  criterion as written ("no node exceeding ~70% CPU while CI runs")
  cannot distinguish CI-caused load from production load — needs a
  CI-scoped restatement or a deliberate two-push re-measurement.


**Lands in:** `homelab-infra` (this repo only for the doc note).

## Goal

Stop starving CI of runners. Raise `maxRunners` from 3 to a value
the cluster can actually carry, and give runner pods real resource
requests so the scheduler treats them as work rather than as free.

## Background

Self-hosted CI jobs spend **84% of their wall-clock queued**. Across
45 jobs from the last 32 `build-*` and `e2e` runs:

```
self-hosted (boop-runner-set), n=36
  queue wait : median 850s  mean 904s  p90 1478s  max 2378s
  job runtime: median 161s  mean 169s  p90  253s  max  487s
  -> 9.0 hours queued against 1.7 hours building

hosted (ubuntu-latest), n=9
  queue wait : median 3s
  job runtime: median 509s
```

The runner is five times faster per job than the hosted one. It is
not slow, it is queued.

The cause is one line:

```yaml
# apps/dev-tools/github-runner/overlays/pugquilt/boop-runner-scale-set.yaml:14
maxRunners: 3
```

The cluster is six nodes and 52 cores, and it is not the constraint:

```
NAME                CPU   MEM GiB
qubit-quilt-node-1   8      16        CPU  6%   MEM 33%
qubit-quilt-node-2   8      16        CPU  5%   MEM 26%
qubit-quilt-node-3   8      16        CPU 22%   MEM 17%
qubit-quilt-node-4   8      16        CPU  4%   MEM 15%
qubit-quilt-node-5  10      32        CPU 56%   MEM 41%
qubit-quilt-node-6  10      32        CPU  4%   MEM 23%
```

Both runner pods observed during the audit were on `node-4`, which
was at 4% CPU. Nothing is resource-bound.

### Runner pods have no requests or limits

```
NAME                                   CPU_REQ   MEM_REQ   NODE
boop-runner-set-s6gp7-runner-fmhpp     <none>    <none>    qubit-quilt-node-4
```

BestEffort QoS. Two consequences, and only the first is about
speed:

1. The scheduler scores a BestEffort pod as nearly free, so it
   piles onto whichever node happens to be emptiest rather than
   spreading load deliberately.
2. BestEffort pods are **evicted first** under node memory
   pressure. On `node-5` at 41% memory with production and review
   Jobs alongside, the first thing to die would be CI, not a
   tenant review.

Requests are the scheduler's accounting unit. A runner pod that
declares 1 CPU and 2 GiB gets placed deliberately and survives
pressure in the right order.

## Scope

1. Raise `maxRunners: 3` to **8** on `boop-runner-set`.
2. Add `resources.requests` and `resources.limits` to the runner
   container in both `boop-runner-scale-set.yaml` and
   `runner-scale-set.yaml` (the `family-picnic` set). Start at
   `requests: {cpu: "1", memory: "2Gi"}` and
   `limits: {memory: "4Gi"}`. Leave cpu limit unset on purpose so a
   legitimately parallel build step is not throttled; cap memory
   because an unbounded runner is how it takes down a node.
3. Update the `CI` table in this repo's `docs/deployment.md` so the
   stated runner count matches the manifest.

### Why 8 and not higher

Eight concurrent runners, plus up to eight BuildKit pods under the
current per-job builder model, is already a meaningful burst on a
52-core cluster with `node-5` at 56%. Raise it further only after
BOOP-402 lands and the BuildKit side is bounded. If wave C moves
first, 10 to 12 is defensible.

## Non-goals

- **No change to which workflows run on the self-hosted set.** The
  `build-receiver` and `build-cli` test jobs stay on
  `ubuntu-latest`; k8s-pod runners cannot start service containers.
- **No ARC upgrade.** That is BOOP-398.
- **No node labelling or taints.** Worth doing later; not needed to
  relieve the queue.
- **No change to `minRunners: 1`.** Keeping one warm is correct and
  cheap.

## Acceptance

- `maxRunners` reads 8 on `boop-runner-set` and the change is
  visible through ArgoCD.
- Two consecutive pushes to `main` produce median queue wait under
  **120s** across their self-hosted jobs, measured with the same API
  query in `docs/tickets/CI-AUDIT-2026-10-12.md`.
- No runner pod is evicted during the observation window.
- `kubectl top nodes` shows no node exceeding roughly 70% CPU while
  CI runs.

## Risk

Low, and the failure mode is visible rather than silent.

The real risk is that 8 runners plus 8 unbounded BuildKit pods
(BOOP-402 has not landed yet) saturate `node-5` and degrade the
production receiver. That is why requests come in the same change as
the headcount: the runner pods at least become accountable. If
`node-5` crosses 70% during a CI burst, drop back to 5 rather than
mitigating with a limit, because the underlying problem is the
unbounded builder and BOOP-402 is its fix.

An ARC admission webhook caps the scale set, so `maxRunners` above
the webhook's ceiling silently does nothing. Verify the webhook's
own limit before trusting the number.

## Related

- `docs/tickets/CI-AUDIT-2026-10-12.md` — the measurements behind
  this ticket.
- BOOP-402 — bounded persistent builder; the fix that makes a
  higher ceiling safe.
- BOOP-230 — `boop-low` / `boop-medium` / `boop-high`
  PriorityClasses. CI pods are deliberately outside this ladder;
  they are operator infrastructure, not a tenant tier.