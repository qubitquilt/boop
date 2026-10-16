# ADR-RETRO-C-02 — Static-analysis stage: mechanical sub-stage (not LLM lens)

> Status: `Settled`
> Thread: C (`BOOP-514`–`521`)
> Source: `docs/plans/2026-10-16-decisions.md` (C — D2); `docs/plans/booppr-retro-tickets.md` (T5 / `518`); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 3 step 14)

---

## Context

The retro (`#25551`) showed that when the classifier fails and deeper lenses drop, a real type finding (double cast on `defineProperty.value`) is missed. The fallback panel has no deterministic type lens. Adding an LLM-based type lens would require a new skill file (`skill_index.gen.ts` regeneration) and introduces non-deterministic behavior. The alternative — a deterministic mechanical pass using the repo's existing `tsc` / `eslint` / `oxlint` — is fail-soft (silent no-op when no toolchain), budget-bounded, and requires no skill-catalog change.

---

## Decision

Adopt the deterministic static-analysis pass (`T5` / `518`) as a **mechanical sub-stage**, modeled after existing mechanical stages (`ste-lint-mechanical`, `rule_escalate.ts`). It is not an LLM lens; no `skill_index.gen.ts` or `skillvolumes_gen.go` regeneration is needed. The stage runs on changed files only (`T1` `changedFiles`), parses toolchain output into findings, and joins the findings list.

**Includes:** `workflows.ts` `REVIEW_SUB_STAGES` row; `checklistUpdatesForStage` update; `docs/runner.md` pipeline walk update; new module beside `ste-lint.ts` (`docs/agents/change-discipline.md` §New pipeline step requires test beside module).

**Excludes:** LLM lens model; `skill_index` regeneration; installation of new toolchains (image pins toolchains per `BOOP-156`).

---

## Affected threads and tickets

| Thread | Ticket(s)                     | How this affects it                                                                                                                  |
| ------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| C      | `BOOP-518` (T5)               | Defines mechanical sub-stage model; no skill-catalog contract                                                                        |
| B      | `BOOP-373` (retry resilience) | Must define retry for deterministic stage failure (`skip` vs `retry` — see `docs/references/2026-10-16-dependency-links.md` Link 10) |
| B      | `BOOP-371` (Jev verdict)      | New stage produces findings that feed verdict; stage-completion criteria must include deterministic-pass results                     |

---

## Consequences

### Positive

- Classifier-free, deterministic, budget-bounded; no LLM cost when no toolchain present.
- No generated-file regeneration required; faster build cycle.

### Negative / Trade-offs

- Toolchain must be present in image; if missing, stage silently skips (fail-soft — user does not know a type check did not run unless docs note it).
- Not a full replacement for deep LLM lenses; covers only mechanical errors (`tsc`, `eslint`, `oxlint`).

---

## References

- Source: `docs/plans/2026-10-16-decisions.md` (C — D2); `docs/plans/booppr-retro-tickets.md` (T5 description); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 3, §Misalignments — T5 vs 373)
- Dependency links: `docs/references/2026-10-16-dependency-links.md` (Link 10 — adversary/retry contract includes static-stage retry)
