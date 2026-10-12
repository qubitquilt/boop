# BOOP-418: ci — closeout ledger for the 396 → 406 wave

## Status

In progress. The measurement pass ran 2026-10-12 evening: the table
below is the live state, each measured ticket's numbers are recorded
in its own Status section (396, 397, 402, 403, 399). Scope item 2
(the broken-lint verification) executed and cleaned up — PR #405,
branch deleted. Remaining: the deliberate two-push observation for
396, the warm apt-cache reading (one more e2e run), the warm-build
and cold-build observations for 402/403, the 403 three-day cache
verdict (2026-10-15), and the required-check decision on 399.

## Goal

Drive the CI wave to done: close out the mid-audit landing, finish
the outstanding acceptance items, and run the measurements that gate
the rest. Every number below is from `CI-AUDIT-2026-10-12.md`, the
README's implementation notes, or git history.

## Open state (2026-10-12)

| Ticket | State (measured 2026-10-12 evening) | Outstanding |
|---|---|---|
| 396 | Implemented + measured: `maxRunners: 8` live, queue 2.0s median (n=3, target <120s), zero evictions; runner node at 4% CPU during CI | The deliberate two-push observation; node-CPU criterion needs a CI-scoped restatement (node-5 sits at 90% from production, not CI) |
| 397 | Landed (PR #397) + measured: 27 superseded runs cancelled today; e2e wall-clock 421s vs 509s baseline (−88s, target −30s) | The <5s warm apt-cache install (needs one more e2e run). **New finding → BOOP-421:** e2e flaked red on main at 21:14/21:57 (app-level assertion failures, drifting failure sets, rerun of the same sha green) — not this ticket's infrastructure |
| 398 | Landed (PR #385) | — |
| 399 | Landed (PR #388) + verified: broken-lint capture done — `checks` fails in 1m13s naming file and rule; `build` skips behind it | **Required status check blocked at the plan level** (private repo, free plan — protection API 403s). Needs paid plan, public repo, or a documented decision to leave the gate advisory |
| 400 | Landed (PR #387) | — |
| 401 | Landed (PR #386) | — |
| 402 | Implemented + measured: setup-buildx 1.0s (target <3s), builder pod bounded (2 CPU/4Gi → 8Gi), 20Gi PVC live | Build-and-push 192s on the one cold sample (target <120s); 100%-local-cache-hit needs a warm build |
| 403 | Implemented + infra live (`buildcache` + 40Gi PVC) | Cold-build-via-registry unmeasured; GHA usage day 0 of the 3-day drain: 10.01 GiB / 261 entries (was 8.32/346) — verdict 2026-10-15 |
| 404 | Gated | Needs 402 + 403 verified; only the `buildkitd.toml` placeholder is in |
| 405 | Gated | Needs three clean cache-usage days **after 403 is verified** |
| 406 | Gated | Needs 399 merged (it is) + the `TURBO_TOKEN` secret in all four places per the ticket's own note |

## Scope

1. **Close 397** (landed mid-audit, PR #397 — the concurrency groups
   and the Playwright apt cache are in): record the e2e wall-clock
   delta against the audit baseline and the cancelled-run observation
   in the ticket's Status section.
2. **Finish 399:** flip the required-status-check setting after merge;
   run the deliberately-broken-lint verification on a web PR.
3. **Measure 396 / 402 / 403:** run the three acceptance queries from
   the audit doc (same API query, same `kubectl get`) and record the
   numbers in each ticket's new Status section.
4. **Then 404 → 405 → 406 in order:** 404 once 402/403 numbers are
   recorded, 405 after three clean usage days, 406 after 399's merge
   plus the `TURBO_TOKEN` secret in all four places per the ticket's
   own note.
5. Fix the stale README sentence ("Untouched by design: 402–406",
   line 928) as each lands — or once, up front, by BOOP-412.

## Non-goals

- No ARC upgrade, no node labelling/taints (396's non-goals stand).
- No `prune-action-cache` revival; the runbook reasoning moves to the
  Dockerfile per 405's own text.

## Acceptance

- Every row in the table above reads landed-or-gated-with-a-date.
- The three measurements are recorded with the query used, matching
  the audit doc's methodology.

## Depends on

BOOP-412 for the README fix; the gates in the table are the wave's
own ordering (A ∥ B, then C, then D).

## Related

- `docs/tickets/CI-AUDIT-2026-10-12.md` — every measurement's source.
- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G7.