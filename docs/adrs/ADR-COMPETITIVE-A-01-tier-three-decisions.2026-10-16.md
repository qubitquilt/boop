# ADR-COMPETITIVE-A-01 — Tier-three competitive-adoption decisions

> Status: `Settled`
> Thread: A (`BOO-296` competitive adoption epic; `BOO-331` pricing)
> Source sessions: `ses_ec8b0d2efffe` (competitive deep dive); board reorder applied 2026-10-16
> References: `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md`; `docs/plans/2026-10-16-decisions.md` (supersedes this ADR — this ADR preserves the settled state); `docs/adrs/NAMING.md`

---

## Context

The competitive-adoption epic (`BOO-296`) has 34 build tickets (`297`–`330`) grouped into 7 waves, plus 19 pricing-epic tickets (`BOO-331`). Before any Wave 1 code, six Tier-3 product decisions must be settled (`docs/agents/change-discipline.md` §Always-On Constraints: "a product decision is settled with the maintainer before the code"). This ADR records all six in one container since they share the same source (competitive analysis from `docs/competitive-landscape.md`) and the same decision log (epic `BOO-296` Wave 0, settled 2026-10-14).

---

## Decision

All six Tier-3 gates are settled as follows. Each is independent of the others; no single gate blocks the epic, but `329` (depth tiers) requires `B 371` contract link before build; `300` (chunking) must align with `B 368/369` cascade strategy.

1. **`304` — Auto-fix interaction:** Opt-in (`BOOP-156` default off); write-gated. `BOOP-321` (fix instruction blocks) yes; `BOOP-330` (HITL gate) no — parked.
2. **`311` — Multi-platform provider registry:** GitHub-first, clean seams, refactor only; no new provider this horizon. Gated on `B 367` spec contract (`docs/plans/workflow-plan.md`).
3. **`312` — Merge gating:** Neutral status check (`booppr.com` neutral marker); never approves or blocks. Independent of engine.
4. **`313` — SARIF output:** Only (`BOOP-313` in scope). `/ask` (`314`), scan surfaces (`315`), cross-repo contracts (`328`) deferred.
5. **`324/325/326` — Memory governance:** PR-history substrate built; mined rules (`324`) require human approval; relevance provenance (`325`) and risk-area registry (`326`) built; per-tenant isolation enforced. `454/455/468/470` parked.
6. **`329` — Review-depth tiers:** Auto-selected (`Base`/`Plus`/`Apex`) tied to pricing ladder (`BOO-331`). In scope. Requires `B 371` stage-completion criteria link before tier mapping finalized. `456` (Tier 3 depth tiers) references same mechanism.

**Excluded / deferred:** `330` (HITL gate — parked); `311` deferred if spec contract not finalized; `313` deferred surfaces (`314`, `315`) not in this wave.

---

## Affected threads and tickets

| Thread | Ticket(s)                                                                        | How this decision affects it                                                                                                              |
| ------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A      | `BOOP-297`–`330` (34 build); `BOOP-458`–`480` (pricing, linked)                  | Wave 0 decisions unblock Waves 1–7 sequentially; `329` requires B contract link                                                           |
| B      | `BOOP-367` (spec); `BOOP-371` (Jev); `BOOP-372` (observable); `BOOP-373` (retry) | `329` depth mapping needs `371` criteria; `311` needs `367` extension hooks; pricing/retry contract (`331`↔`373`) not covered by this ADR |
| C      | `BOOP-514`–`521` (retro)                                                         | No direct impact; `297` mechanism shared with C `516` — synchronized separately (`ADR-RETRO-C-01`)                                        |

---

## Consequences

### Positive

- Wave 0 decisions settle all Tier 3 gates in one container; board reorder (`183` cards) proceeds without stalls.
- `329` pricing-tier mapping can reference `371` criteria once the B contract link is established.

### Negative / Trade-offs

- `329` requires cross-thread coordination (A pricing ↔ B Jev criteria) not covered by this ADR alone — see dependency links (`docs/references/2026-10-16-dependency-links.md` Link 7).
- `300` (chunking) strategy not settled here; must align with `B 368/369` cascade independently — see Link 4.
- `311` multi-platform deferred until `367` spec finalized; delay possible.

---

## Open questions

None — all six gates settled (`Settled`). The dependent links (`329`↔`371`, `311`↔`367`, `300`↔`368/369`) are tracked in `docs/references/2026-10-16-dependency-links.md` (Links 4, 5, 7) and the execution plan (§Cross-Thread Synchronization Points).

---

## References

- Source: `docs/competitive-landscape.md` §13 (employment backlog); `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md` (wave order, constraints); board reorder session (`ses_ec8b0d2efffe`)
- Dependency links: `docs/references/2026-10-16-dependency-links.md` (Links 4, 5, 7)
- Execution plan: `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 0, §Overlaps A↔B)
- Board: Kaneo BOO (`BOO-296`, `BOO-331`); tickets `BOOP-297`–`330`, `BOOP-458`–`480`
- Naming convention: `docs/adrs/NAMING.md`
- Template: `docs/adrs/TEMPLATE.md`
