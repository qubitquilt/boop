# Cross-Thread Dependency Links (Created from Execution Plan Phase 0)

> Authoring: 2026-10-16 (from Phase 0 decision: apply `boop-ticket-discipline` skill; document gaps as durable objects)
>
> Source: `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps, §Misalignments, §Synchronization Points)
>
> Convention: `docs/agents/ticket-discipline.md` + `docs/agents/pr-discipline.md`
>
> Each entry: dependency gap between threads, observed in independent planning; the link the execution plan requires; the ticket reference that should carry it.

---

## Link 1 — Scope mechanism collision (A 297 ↔ C 516)

- **Gap:** A `BOOP-297` and C `T1` (`516`) both claim ownership of authoritative file-selection mechanism (`changedFiles` / `resolveDiffScope`). A plans 297 as "safe parallel" (Wave 3); C plans 516 as keystone (blocks T2, T7). Independent sequencing risks two implementations of same mechanism.
- **Link required:** `B 368/369` (retrigger cascade) needs accurate scope from mechanism; mechanism output feeds A 297 and C 516; mechanism design settles `D1` (refuse vs degrade) once.
- **Durable reference:** `docs/plans/2026-10-16-decisions.md` (D1 settled — refuse); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔C 297↔516).
- **Kaneo tracking:** `BOO-296` epic (297); `BOOP-516` (retro T1). Dependency: `BOOP-297` mechanism must be synchronized with `BOOP-516`; add board link comment.

---

## Link 2 — Finding identity → Observable entity (A 301 ↔ B 372)

- **Gap:** B `BOOP-372` (observable entity) requires finding identity model (`301`) to scope artifacts/telemetry. A builds identity in Wave 1 (`301` find-close + identity key; `316` evidence pack). No dependency tracking links A output to B design.
- **Link required:** B 372 design document references A 301 contract (`find-close` identity key shape) and A 316 evidence format (`evidence.ts` interface defined in B 367 spec).
- **Durable reference:** `docs/plans/workflow-plan.md` (§Dependencies — 372 requires 370 DB + 514 artifacts + 516/517 scope + 301 identity); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔B 301↔372).
- **Kaneo tracking:** `BOOP-301`, `BOOP-316`; `BOOP-372`. Dependency: `BOOP-372` design blocked until `BOOP-301` contract settled; add board link.

---

## Link 3 — Retrigger resilience + pricing/retry contract (B 373 ↔ A 331 pricing)

- **Gap:** `BOOP-373` (retry resilience) defines bounded retry behavior. `BOO-331` (pricing epic) defines bundled allowance/overage. No contract connects retry count to cost cap. A durable retry could exceed pricing tier allowance.
- **Link required:** Retry cost/retry contract: max retries per tier; BYOK (`477`) allows unbounded retry; platform-token tiers (`462`–`467`) cap retry counts to match allowance.
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔B pricing↔373); `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md` (pricing epic).
- **Kaneo tracking:** `BOO-331` epic (pricing); `BOOP-373`. Dependency: `BOOP-373` spec includes cost/retry contract referencing `BOO-331` ladder before build.

---

## Link 4 — Chunking vs cascade strategy (A 300 ↔ B 368/369)

- **Gap:** `BOOP-300` (large-PR chunking + conservative merge) breaks PRs into pieces. `BOOP-368/369` (retrigger cascade) re-runs full downstream chain for retriggered stages. Different responses to large PRs; no coordination.
- **Link required:** Maintain decision: chunk or cascade as primary large-PR strategy. Record in execution plan; apply to pipeline user experience (`docs/runner.md`).
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Misalignments — A 300 vs B 368/369); `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md` (300 description).
- **Kaneo tracking:** `BOOP-300`; `BOOP-368`, `BOOP-369`. Dependency: decision record linked to both; no code dependency but strategic alignment required.

---

## Link 5 — Multi-platform registry vs workflow spec (A 311 ↔ B 367)

- **Gap:** `BOOP-311` (multi-platform provider registry — in scope, clean seams) could change provider surfaces not covered by `BOOP-367` (workflow spec contract). If 311 lands before 367 finalizes, contract breaks silently.
- **Link required:** 367 spec includes provider-extension hooks; 311 complies with them; both reference same cross-surface contract (`docs/agents/change-discipline.md` §Cross-surface contracts).
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Misalignments — A 311 vs B 367).
- **Kaneo tracking:** `BOOP-311`; `BOOP-367`. Dependency: 367 contract finalized before 311 build; 311 references 367 extension hooks.

---

## Link 6 — Board reorder excludes C dependency chain

- **Gap:** A board reorder (`183` cards) does not include C's 8 cards (`514`–`521`) at correct dependency points (`515` first, `516` after D1, `517` after `516`, `514` after `517`, etc.). Execution order diverges from dependency order.
- **Link required:** Integrate C cards into board sequence at dependency points; update board reorder to reflect `docs/plans/2026-10-16-execution-plan-three-threads.md` §Phase 1 sequence.
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Misalignments — board reorder vs dependency chain).
- **Kaneo tracking:** `BOOP-514`–`521` (retro); board sequence reference. Dependency: board sequence updated before any C code lands.

---

## Link 7 — Depth tiers vs stage-completion criteria (A 329 ↔ B 371)

- **Gap:** `BOOP-329` (review-depth tiers — `Base`/`Plus`/`Apex` tied to pricing ladder) selects pipeline depth per PR. `BOOP-371` (Jev stage-completion verdict) evaluates stage completion. No link means a high-depth tier could run stages with no completion criteria defined.
- **Link required:** 329 tier mapping references 371 stage-completion criteria; 371 criteria documented; both reference same `docs/workflow-engine.md` stage definition.
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Misalignments — A 329 vs B 371).
- **Kaneo tracking:** `BOOP-329`; `BOOP-371`. Dependency: 371 criteria settled before 329 tier mapping finalized.

---

## Link 8 — Evidence format contract (A 316 ↔ B 371)

- **Gap:** `BOOP-316` (evidence-pack ground truth) builds extraction mechanism. `BOOP-371` (Jev stage-completion verdict) consumes evidence. No shared interface (`evidence.ts`) defined between threads.
- **Link required:** B 367 spec defines `evidence.ts` interface; A 316 complies; both reference same file in surfaces.
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔B — 316↔371).
- **Kaneo tracking:** `BOOP-316`; `BOOP-367`; `BOOP-371`. Dependency: 367 interface finalized before 316 implementation; 371 references 367 interface.

---

## Link 9 — Verdict format contract (B 370 ↔ C 519)

- **Gap:** `BOOP-370` (durable-state DB format) must record verdict state. `BOOP-519` (validatorVerdict semantics — `!v` omitted, `"unavailable"` reserved) changes contract. If 370 is designed before 519 settles, format encodes wrong verdict.
- **Link required:** 519 settles verdict contract; 370 includes verdict field with `!v`/`"unavailable"` contract; both reference `docs/runner.md` contract section (BOOP-97).
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Misalignments — B 370 vs C 519).
- **Kaneo tracking:** `BOOP-370`; `BOOP-519`. Dependency: 519 settled before 370 DB schema finalized.

---

## Link 10 — Adversary/retry contract (A 317 ↔ B 373)

- **Gap:** `BOOP-317` (adversary verification stage) produces adversary findings. `BOOP-373` (retry resilience) defines retry behavior but does not specify adversary-stage retry rules. Adversary failure mode not covered.
- **Link required:** 373 retry spec includes adversary-stage retry rules (fail-soft, bounded retry for adversary-stage errors); 317 documents retry behavior in `docs/runner.md`.
- **Durable reference:** `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔B — 317↔373).
- **Kaneo tracking:** `BOOP-317`; `BOOP-373`. Dependency: 373 retry spec references adversary-stage retry; 317 documents retry behavior.

---

## References (Durable Objects)

- Executive plan: `docs/plans/2026-10-16-executive-plan-three-threads.md`
- Execution plan: `docs/plans/2026-10-16-execution-plan-three-threads.md`
- Decisions: `docs/plans/2026-10-16-decisions.md`
- Source: `docs/agents/change-discipline.md`, `docs/agents/pr-discipline.md`, `docs/agents/ticket-discipline.md`
- Board: Kaneo BOOP (`BOO-296`, `BOO-331`, `BOOP-297`–`330`, `BOOP-367`–`375`, `BOOP-514`–`521`)
- Convention: `docs/plans/README.md`
