# BOOP-418: ci — closeout ledger for the 396 → 406 wave

## Goal

Drive the CI wave to done: close out the mid-audit landing, finish
the outstanding acceptance items, and run the measurements that gate
the rest. Every number below is from `CI-AUDIT-2026-10-12.md`, the
README's implementation notes, or git history.

## Open state (2026-10-12)

| Ticket | State | Outstanding |
|---|---|---|
| 396 | Implemented (manifest half in `homelab-infra`, doc half landed) | Exit criteria never measured: median queue wait < 120s over two pushes, no evictions, no node > 70% CPU |
| 397 | Landed mid-audit (PR #397, `8ed3e5f`, 14:14 PT) | What the merge cannot self-report: the e2e wall-clock −30s measurement against the audit baseline, and the cancelled-run observation on a stacked push |
| 398 | Landed (PR #385) | — |
| 399 | Implemented (PR #388) | Two acceptance items: mark `checks` a required status check (repo settings), deliberately-broken-lint verification on a web PR after merge |
| 400 | Landed (PR #387) | — |
| 401 | Landed (PR #386) | — |
| 402 | Implemented | Exit criteria unmeasured: builder ready < 3s, 100% local cache hit, bounded pod |
| 403 | Implemented | Exit criteria unmeasured: cold build via registry `cache-from`, GHA cache usage < 1 GiB within 3 days |
| 404 | Gated | Needs 402 + 403 verified; only the `buildkitd.toml` placeholder is in |
| 405 | Gated | Needs three clean cache-usage days **after 403 is verified** |
| 406 | Gated | Needs 399 merged |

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