# Phase 0 — Decision Log (2026-10-16)

> Source: `docs/plans/2026-10-16-execution-plan-three-threads.md` §Phase 0
>
> Not an epic board entry. Dedicated file per user decision (dedicated file, not BOOP-296 epic comments).
>
> Each entry: decision, which thread(s) it serves, which tickets it unblocks, status.

---

## A — Wave 0 (BOOP-296 competitive adoption epic)

| Decision / Gate                                                                                                                                                                                                                                                                                     | Tickets served | Unblocks                                                                                        | Status                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **304** — Auto-fix interaction: opt-in (`BOOP-156` default off), write-gated; `auto_fix` stays off by default. `BOOP-321` (fix instruction blocks) yes; `BOOP-330` (HITL gate) no — parked.                                                                                                         | 304, 321, 330  | A Wave 4 (memory + rules + fix)                                                                 | Settled 2026-10-14 (recorded in epic BOOP-296 decision log) |
| **311** — Multi-platform provider registry: GitHub-first, clean seams, refactor only; no new provider this horizon.                                                                                                                                                                                 | 311            | A Wave 3 (input + context) — if 311 lands, 297 mechanism unaffected; if deferred, no dependency | Settled — in scope but gated on 367 spec contract           |
| **312** — Merge gating: neutral status check (`booppr.com` neutral), never approves or blocks merge.                                                                                                                                                                                                | 312            | Independent of B/C engine                                                                       | Settled                                                     |
| **313** — SARIF output only (not `/ask` or scan surfaces). `BOOP-313` in scope; 314/315 deferred.                                                                                                                                                                                                   | 313            | Independent                                                                                     | Settled                                                     |
| **324/325/326** — Memory governance: PR-history substrate built (`324` rules mined; `325` relevance provenance; `326` risk-area registry); mined rules require human approval; learned data per-tenant isolated; owner-controlled. `BOOP-324`/`325`/`326` in scope; `454`/`455`/`468`/`470` parked. | 324, 325, 326  | A Wave 6 (memory governance)                                                                    | Settled                                                     |
| **329** — Review-depth tiers: auto-selected (`Base`/`Plus`/`Apex`) tied to pricing ladder (`BOOP-331`). `BOOP-329` in scope. `BOOP-456` (Tier 3 review-depth tiers) links to same mechanism.                                                                                                        | 329, 456       | A pricing epic (331); B 371 (Jev stage verdict) — must reference 329 tier criteria              | Settled — requires B 371 contract link before build         |
| **330** — HITL review gate (`BOOP-330`): no — parked (`BOOP-330` deferred).                                                                                                                                                                                                                         | 330 (parked)   | Not started                                                                                     | Settled (parked)                                            |

---

## C — Gates D1–D5 (Retro pipeline fix — `BOOP-514`–`521`, session `ses_ebe58b63`)

| Gate                                                                                                                                                                                         | Decision                  | Affects C tickets                                                            | Unblocks B / A tickets                                                                         | Status                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **D1** — Unscopable base: **refuse the run** with explicit "cannot scope diff" error (not degraded). Retro argues for refuse.                                                                | 516 (T1 — scope resolver) | T1 blocks T2, T7; T1 mechanism shared with A 297                             | B 368/369 (cascade needs accurate scope); A 297 (same mechanism)                               | **Settled — refuse**                              |
| **D2** — Static-analysis stage (`T5` / `518`): **adopt as permanent mechanical sub-stage** (not LLM lens). Modeled like `ste-lint-mechanical`; no `skill_index` regen required.              | 518 (T5)                  | T5 independent of scope chain; T5 failure mode (skip vs retry) affects B 373 | B 371 (Jev verdict — new stage adds new verdict source); B 373 (retry — must cover T5 failure) | **Settled — mechanical sub-stage**                |
| **D3** — Proximity tiering (`T7` / `521`): **add "Adjacent observations" section**; stop tiering out-of-scope findings as "follow-up".                                                       | 521 (T7)                  | T7 depends on T1 + D3; D3 settled → T7 can proceed                           | A 329 (tier mapping — adjacent observations affect tier presentation)                          | **Settled — adjacent observations section added** |
| **D4** — Verified non-issues (`T8` / `520`): **emit structurally** (`kind: "non-issue"` with file anchor); exempt from `no_anchor` kill filter.                                              | 520 (T8)                  | T8 independent of D1; T8 depends on T3 artifacts structure                   | B 372 (observable entity — non-issue structural emission affects artifact shape)               | **Settled — structured emission**                 |
| **D5** — `validatorVerdict` (`T6` / `519`): **bug-fix confirmation** (`"unavailable"` reserved for failed attempts; omitted when validator never ran — `!v` path). On-disk contract changes. | 519 (T6)                  | T6 independent; T6 contract informs B 370 durable-state format               | B 370 (durable state — must encode verdict contract); B 371 (Jev — consumes verdict)           | **Settled — bug fix; contract change confirmed**  |

---

## Phase 0 Output — What Opens Immediately (Reference Only; Phase 0 Stays Gate-Only)

Per user decision (`Keep Phase 0 to gates only`): Phase 0 does not list open paths in execution sequence. Open paths documented here for reference:

- **C T4 (`515`)** — unblocked now (no gate; local clone `review.ts`/`repo-cache.ts`).
- **C T6 (`519`)** — opens after D5 settled (D5 settled; T6 can proceed independently).
- **C T1 (`516`)** — opens after D1 settled (D1 settled — mechanism implementation starts).
- **C T2 (`517`)** — opens after T1 mechanism complete.
- **C T3 (`514`)** — opens after T2 complete; requires T2 anchor state.
- **C T5 (`518`)** — opens after D2 settled (D2 settled — sub-stage can start).
- **C T7 (`521`)** — opens after T1 + D3 (D3 settled; needs T1 mechanism).
- **C T8 (`520`)** — opens after D4 + T3 (D4 settled; needs T3 artifacts).
- **A 297 (`297`)** — opens after D1 mechanism settled; applies same mechanism; runs in parallel with C steps only after mechanism shared.
- **A 298 (`298`)** — opens after C T2 complete (anchor mechanism applied).
- **A 301/316** (`301`/`316`) — Wave 1 spine; opens after 297 mechanism + 298 anchor.
- **B 367 (`367`)** — workflow spec; independent; can design now but must include 519 verdict contract and 514 artifact extensions.
- **B 370 (`370`)** — durable state; requires 367 contract; must include 519 verdict format and 514 artifact extensions.
- **B 371 (`371`)** — Jev verdict; requires 370 format + 519 contract + 316 evidence (if verdict consumes evidence).
- **A pricing epic (331)** — pricing ladder; independent but requires 373 retry cost/retry contract before numbers publish.

---

## References

- Executive plan: `docs/plans/2026-10-16-executive-plan-three-threads.md`
- Execution plan: `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 0, §Phase 1–5)
- Source sessions: `ses_ec8b0d2efffe` (competitive), `ses_ebb06928` (workflow redesign), `ses_ebe58b63` (retro)
- Planning format: `docs/plans/README.md`
- Discipline: `docs/agents/change-discipline.md`, `docs/agents/pr-discipline.md`, `docs/agents/ticket-discipline.md`
- Board: Kaneo BOOP (BOOP-296 epic, BOOP-331 pricing); tickets BOOP-297–375, BOOP-514–521
