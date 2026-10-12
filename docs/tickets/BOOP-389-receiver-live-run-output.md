# BOOP-389: receiver — live output for running runs

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

While a review Job runs, the only evidence of progress is the
heartbeat column and whatever stage rows have landed — there is no
way to watch the run. The runner's real-time narrative goes to pod
stdout, which `kubectl logs -f` reaches but the admin console
cannot. This ticket streams the running Job's container logs to a
platform admin through the receiver, which already holds K8s
credentials for the reconciler (`classifyJobExit` lists pods the
same way, `k8s_reconcile.go:448-500`).

**Decision recorded: SSE, not polling.** A long review produces a
slow, uneven trickle — polling at a sane interval either hammers
the receiver or lags minutes behind. `EventSource` auto-reconnects,
which matters because receiver restarts will break the stream
mid-review. The fallback polling mode is a sub-task, not the
primary mechanism.

## Scope

### 1. `GET /api/admin/runs/{id}/logs/stream`

```go
mux.HandleFunc("GET /api/admin/runs/{id}/logs/stream", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLogStream))))
```

(enforceJSONAccept must be skipped or adapted for this route — the
response is `text/event-stream`, not JSON. Check its behavior; the
route may need to bypass it explicitly with a comment saying why.)

Behavior:

- Resolve the run row; if not `running`/`pending` → `409` pointing
  at BOOP-388's artifact path. Never stream for a terminal run.
- Find the Job's pod by name (the run id **is** the Job name —
  `runs.id` is the Job name per `UpsertRun`'s comment,
  `runs.go:87-89`). Multiple pods = the Job retried; pick the
  newest by start time, same rule as `classifyJobExit`
  (`k8s_reconcile.go:467-476`).
- Stream `CoreV1().Pods(ns).GetLogs(..., follow=true)` relayed as
  SSE `data:` events (one event per log line), with a periodic
  comment/keepalive (the K8s stream can idle >30s between runner
  log lines).
- Pod disappears mid-stream (Job completes or dies): emit a final
  `event: end` with the run's terminal state read fresh from the
  store, then close. The client falls back to the artifact logs.
- No pod yet (pending) → emit a `waiting` event and keep the stream
  open until the deadline, re-probing every few seconds.

### 2. Server timeout exemption

`http.Server.WriteTimeout` is 30s (`main.go:841`) — a streaming
route **will** be killed by it. The response must hijack or the
route must run under a server/conn wrapper with the timeout
disabled for this path only. Document the chosen mechanism in the
handler; "it worked in dev" is not the exit criterion — the stream
must survive >30s on the real server struct.

### 3. Bound the stream

Hard cap: 30 minutes (the review Job's `activeDeadlineSeconds`).
A context deadline closes the stream with an `end` event. No
unbounded relay.

## Non-goals

- No log storage, no persistence of streamed lines (stdout is
  canonical; BOOP-387 owns the persisted copy).
- No tenant-facing stream. Runner logs expose expert reasoning and
  per-tenant prompts — admin-only until someone makes that product
  call deliberately.
- No interactivity (no exec, no kubectl-style attach).

## Acceptance

- Admin session streams live lines from a running Job (verified
  with a fake pod/log source injected through the K8s client
  interface — the receiver's K8s collaborators are injectable, follow
  the reconciler test's pattern).
- A terminal run gets 409; a non-admin gets 403; an unknown run
  gets 404.
- The stream survives past 30s wall time on the real server.
- `make -C apps/receiver test && make vet` green; e2e note: the
  Playwright suite asserts the UI's fallback-to-poll path, not a
  real stream.

## Effort

~300 lines: ~180 handler/stream, ~40 timeout exemption, ~80 tests.

## Related

- BOOP-388 — the artifact fallback this hands off to
- BOOP-390 — the EventSource client
- `k8s_reconcile.go` — the pod-selection and K8s-injection patterns
  to copy
- BOOP-395 — this route is admin-gated from birth; it must not be
  added to the ungated legacy surface
