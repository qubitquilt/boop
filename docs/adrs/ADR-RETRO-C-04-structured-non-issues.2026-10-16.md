# ADR-RETRO-C-04 — Verified non-issues: structured emission, exempt from kill filter

> Status: `Settled`
> Thread: C (`BOOP-514`–`521`)
> Source: `docs/plans/2026-10-16-decisions.md` (C — D4); `docs/plans/booppr-retro-tickets.md` (T8 / `520`); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 4 step 19; §Overlaps B↔C — 372↔514)

---

## Context

In `#25551`, the best verified non-issue (`k6 || true` — "byte-identical to develop, so not filed here") was rejected by `killFilter` (`kill_filter.ts:125`) because it had no `path:line` anchor (`kill_filter.no_anchor`). The retro's "Non-Issues (explicitly verified)" section exists as prose only in the narrator (`summary_reconcile.ts` ~line 54), not as structured data in `findings.json` or `inlines.json`. The consumer had to go artifact-diving to find the observation.

---

## Decision

Verified non-issues (`kind: "non-issue"`) are emitted structurally: a separate list (either `unanchored` array in `findings.json` or a sibling `unanchored.json`), each row carrying `path` (the file it verifies), `finding_id`, and `path-in-diff` marker. The `killFilter` (`kill_filter.ts`) exempts `kind: "non-issue"` from the `no_anchor` rule — it stays in the Non-Issues section (`summary_reconcile.ts`), never drops to `kill_filter.no_anchor`, and is never promoted to Findings. Counted separately in `kill-filter.json` so the ratio panel stays honest.

**Includes:** `artifact-writer.ts` (`findings.json` shape update); `kill_filter.ts` exemption; `review.ts` (`state.unanchoredInlineCount` threading); `resume.ts` (if new core file added); `docs/runner.md` (artifact bundle list, ~line 17).

**Excludes:** Changing the Non-Issues prose section to Findings; removing `kill_filter.no_anchor` entirely (only the exemption is added); affecting `B 372` observable-entity design directly (but `B 372` artifact model must include the `kind: "non-issue"` field — see dependency link).

---

## Affected threads and tickets

| Thread | Ticket(s)                                     | How this affects it                                                                                         |
| ------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| C      | `BOOP-520` (T8)                               | Defines structural emission + kill-filter exemption                                                         |
| B      | `BOOP-372` (observable entity)                | Artifact model (`findings.json`) must include `kind: "non-issue"`; telemetry count separate                 |
| A      | `BOOP-301` (find identity) + `316` (evidence) | Non-issue identity uses the same identity mechanism; evidence pack structure applies to verified non-issues |

---

## Consequences

### Positive

- Verified non-issues stay visible in structured artifacts; no artifact-diving required.
- `kill-filter.json` ratio stays honest (separate count prevents false suppression ratio).

### Negative / Trade-offs

- `findings.json` contract changes; `artifact-writer.ts` and `resume.ts` readers must handle new structure; generated-file regeneration not required but contract update needed (`docs/agents/change-discipline.md` §Cross-surface contracts).

---

## References

- Source: `docs/plans/2026-10-16-decisions.md` (C — D4); `docs/plans/booppr-retro-tickets.md` (T8); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps B↔C — 372↔514; §Phase 4 step 19)
- Dependency links: `docs/references/2026-10-16-dependency-links.md` (Link 2 — 301↔372 identity prerequisite includes non-issue identity)
