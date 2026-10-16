# ADR-RETRO-C-01 — Unscopable base: refuse the run (not degraded)

> Status: `Settled`
> Thread: C (`BOOP-514`–`521`; retro pipeline fix; session `ses_ebe58b63`)
> Source: `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 0, `D1`); `docs/plans/booppr-retro-tickets.md` (T1 / `516`); retro document (`handoff-booppr-retro.md`, `#25551`)
> References: `docs/adrs/NAMING.md`; `docs/adrs/TEMPLATE.md`

---

## Context

The retro (`#25551`, session `ses_ebe58b63`) showed that when the PR base cannot be established (`git diff base...head` fails due to shallow clone or missing merge base), the pipeline falls back to a two-dot full-tree delta (~8.9k of 10,145 changed files in the retro run). Every downstream stage inherits the wrong file set. The current behavior is best-effort (snapshot fallback, `source: "snapshot"` implicit). The retro argues for an explicit, visible failure rather than a silent degraded run.

This decision gates `C T1` (`516` — authoritative scope resolver) and affects `B 368/369` (retrigger cascade needs accurate scope) and `A 297` (same mechanism).

---

## Decision

When the authoritative changed-file set (`changedFiles`) cannot be established through any of the three sources (GitHub API changed-file list; 3-dot `git diff` after `ensureMergeBase`; snapshot fallback), the run is **refused** with an explicit non-retryable error: `"cannot scope diff"` (or equivalent visible message). It is not degraded (no snapshot fallback used). The user sees a clear error rather than a review based on a widened, incorrect file set.

**Includes:** Non-retryable error thrown before stage dispatch; visible in Job logs, webhook response, and artifact log (if any); no second Job submitted for same `SHA + delivery ring` key (dedupe holds).

**Excludes:** A degraded mode (snapshot fallback as success); retrying the scope lookup; suppressing the error silently.

---

## Affected threads and tickets

| Thread | Ticket(s)                                  | How this decision affects it                                                                                        |
| ------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| C      | `BOOP-516` (T1 — scope resolver)           | Defines the `refuse` branch of `resolveDiffScope()`; the mechanism must implement `throw` on `changedFiles` failure |
| A      | `BOOP-297` (Wave 3 — file selection)       | Uses same mechanism; must implement `refuse` behavior, not `degraded` fallback                                      |
| B      | `BOOP-368`, `BOOP-369` (retrigger cascade) | Cascade relies on accurate scope; `refuse` prevents cascade on wrong file set                                       |

---

## Consequences

### Positive

- Explicit failure is observable; user knows review did not run rather than receiving a degraded (possibly wrong) result.
- The mechanism (`resolveDiffScope`) has a clear contract: `success` (authoritative) or `refuse` (`throw`); no ambiguous `degraded` state.

### Negative / Trade-offs

- A PR with an unresolvable base produces zero review output; the user must fix the clone/branch state before retry.
- The `refuse` error must propagate through webhook, Job creation, and artifact log; requires cross-surface error-handling updates (`docs/agent/change-discipline.md` §Cross-surface contracts).

---

## References

- Source: `docs/plans/2026-10-16-decisions.md` (C — D1); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 0, §Phase 1 step 2); `docs/plans/booppr-retro-tickets.md` (T1 description)
- Retro document: `handoff-booppr-retro.md`
- Related ADR: `ADR-COMPETITIVE-A-01` (Tier 3 decisions, includes `311` provider registry; no direct link but same epic `BOO-296`)
- Naming: `docs/adrs/NAMING.md`
