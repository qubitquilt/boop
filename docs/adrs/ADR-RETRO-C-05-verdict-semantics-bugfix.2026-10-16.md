# ADR-RETRO-C-05 — Verdict semantics: omit when not-run (`!v`), reserve `"unavailable"` for failure

> Status: `Settled` (bug-fix confirmation per `D5` gate — `docs/agents/change-discipline.md` allows settled product-decision confirmation without full maintainer debate for contract-bug fixes)
> Thread: C (`BOOP-514`–`521`)
> Source: `docs/plans/2026-10-16-decisions.md` (C — D5); `docs/plans/booppr-retro-tickets.md` (T6 / `519`); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 3 step 15; §Overlaps B↔C — 370↔519; §Overlaps A↔B — 316↔371)

---

## Context

Every finding in the retro (`#25551`) carried `validatorVerdict: "unavailable"`. Cause: `llmPass` (`validate.ts`) fail-forwards when `isDecisionEnabled("verdict")` is off (default). `applyVerdicts` (`validate.ts`:467) stamps `"unavailable"` on the fallback. Consumers cannot distinguish a validated finding from an unvalidated one — a contract ambiguity.

This ADR settles the semantics change (`D5`): `"unavailable"` is reserved for an attempted validation call that actually failed; when the validator was disabled (never attempted), the field is omitted (`!v` — the `not judged` path already exists at `applyVerdicts`:467). The change is read as a bug fix (`docs/agents/change-discipline.md` §Always-On Constraints: a crash, wrong data, or contract fix is a bug, not a product decision) but edits an on-disk artifact contract.

---

## Decision

`validatorVerdict` contract change (`docs/runner.md` BOOP-97 section):

- When validator disabled (`isDecisionEnabled("verdict")` = false): **omit field** (`!v`). Do not emit `"unavailable"`.
- When validator attempted and call failed: **`"unavailable"`** — this is real evidence of a failed validation attempt (`BOOP-97` intent preserved).
- When validator succeeds: the actual verdict value emitted.

**Includes:** `validate.ts` change (`applyVerdicts` logic); `docs/runner.md` contract update; tests (`validate.test.ts`, `validator_verdict.test.ts`).

**Excludes:** Changing `BOOP-97`'s core intent (`"unavailable"` remains meaningful for failed attempts); enabling the validator by default (remains off); changing `B 371` Jev verdict contract (independent — see link below).

---

## Affected threads and tickets

| Thread | Ticket(s)                              | How this affects it                                                                                                                                     |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C      | `BOOP-519` (T6 — verdict contract fix) | Defines new contract; changes `docs/runner.md`                                                                                                          |
| B      | `BOOP-370` (durable state — DB format) | Durable-state format (`run_stages` / verdict persistence) must include the revised `validatorVerdict` contract (`!v` omitted; `"unavailable"` reserved) |
| B      | `BOOP-371` (Jev verdict)               | Jev verdict output format must match the same `!v` / `"unavailable"` contract; no divergence between Jev verdict and validator verdict                  |
| A      | `BOOP-316` (evidence pack)             | Evidence pack feeds both validator and Jev verdict; verdict semantics must be consistent with evidence availability                                     |

---

## Consequences

### Positive

- Consumers can distinguish validated (`value present`) from unvalidated (`field absent`) findings — no false `"unavailable"` stamp.
- `BOOP-97` contract preserved: `"unavailable"` remains evidence of a real failed attempt.

### Negative / Trade-offs

- On-disk contract change (`findings.json` / `inlines.json` / `telemetry` index); any external consumer relying on `"unavailable"` as a default value must update.
- Requires synchronization with `B 370` durable-state format (Link 9 — `370`↔`519`) and `B 371` Jev verdict format; risk of divergence if 370/371 designed before 519 settles.

---

## References

- Source: `docs/plans/2026-10-16-decisions.md` (C — D5); `docs/plans/booppr-retro-tickets.md` (T6); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps B↔C — 370↔519; §Overlaps A↔B — 316↔371; §Phase 3 step 15)
- Dependency links: `docs/references/2026-10-16-dependency-links.md` (Link 9 — `370`↔`519`; Link 8 — `316`↔`371`)
- Discipline: `docs/agents/change-discipline.md` (§Always-On Constraints — bug-fix confirmation); `docs/agents/pr-discipline.md` (§Commit subject: `(BOOP-NNN)` with scope)
