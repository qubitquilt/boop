# Executive Plan — Three Independent Threads Toward One Workflow Objective

> Authoring date: 2026-10-16
>
> Source sessions: `ses_ec8b0d2efffe` (competitive / board), `ses_ebb06928` (workflow redesign), `ses_ebe58b63` (retro / pipeline)
>
> Epic references: BOOP-296 (competitive adoption, 34 build + 19 pricing tickets), BOOP-331 (pricing), BOOP-367–375 (workflow redesign), BOOP-514–521 (retro pipeline fix)
>
> Status: Planning document — not a ticket replacement. Exit criteria live on the Kaneo board.

---

## 1. The Three Threads (Planned Independently)

| Thread                       | Session            | Deliverable                                                                            | Scope                                                                                         | Kaneo tickets                                                                                                                                                          | Planning reference                                                             |
| ---------------------------- | ------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **A — Strategic adoption**   | `ses_ec8b0d2efffe` | Board reorder (183 cards → execution sequence); epic BOOP-296 build + BOOP-331 pricing | What to build and in what order; competitive-parity selection                                 | BOOP-296 (34: 297–330) + BOOP-331 pricing (19: 458–480)                                                                                                                | `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md`                  |
| **B — Workflow redesign**    | `ses_ebb06928`     | Design spec + 9 tickets for durable engine, observable stages, Jev gates               | How the workflow should work architecturally                                                  | BOOP-367 (spec), 368 (macro cascade), 369 (sub cascade), 370 (durable state), 371 (Jev verdict), 372 (observable entity), 373 (retry), 374 (admin UI), 375 (tenant UI) | Kaneo epic BOOP-367–375 (board; the drafted plan file is not in `docs/plans/`) |
| **C — Retro / pipeline fix** | `ses_ebe58b63`     | 8 pipeline-fix tickets from `#25551` retro                                             | What's broken in the current pipeline that must work before the durable engine can rely on it | BOOP-514 (local artifacts T3), 515 (clone T4), 516 (scope T1), 517 (anchor T2), 518 (static stage T5), 519 (verdict T6), 520 (tiering T7), 521 (kill filter T8)        | Kaneo epic BOOP-514–521 (board; the drafted plan file is not in `docs/plans/`) |

No thread references the others in its source planning. Each was authored by a different agent/session (`plan` for A, `plan` for B, `plan` for C) against different reference docs (`competitive-landscape.md`, intended-design notes, retro document).

---

## 2. The Single Objective All Three Point To

**Thread B defines the objective explicitly:**

> Durable workflow with observable stage entities, Jev-evaluated stage-completion gates, retrigger-cascade (a completed stage retriggered runs all downstream), resilient bounded retries, durable state persisting beyond the GitHub status comment, and stage-scoped artifacts/telemetry visible in admin and tenant UI.

Threads A and C do not state this objective in their planning — they converge on it only through dependency direction:

- **A selects which pipeline features to build first** (the competitive-parity backlog under BOOP-296) and in what sequence (waves 0→7). The features selected (scope authority, anchor integrity, evidence packs, chunking, depth tiers) are prerequisites for making the pipeline trustworthy enough to host a durable workflow.
- **B designs the durable engine** (database contracts, retrigger rules, Jev verdict integration, observable-entity model).
- **C fixes the broken prerequisites** (scope resolution, anchor resolution, artifact structure, clone depth) that the durable engine requires to function correctly.

Convergence is **sequential, not structural**: C fixes → A selects → B builds on both.

---

## 3. Overlap Assessment (Every Ticket)

### 3.1 Real mechanism collisions (same mechanism, independent design)

| A (BOOP-296)                                                           | B (BOOP-367–375)                                              | C (BOOP-514–521)                              | Overlap assessment                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **297** — deterministic file selection + `--preview` + coverage footer | —                                                             | **516** — authoritative scope resolver (`T1`) | **Collision.** Both own the authoritative changed-file set. A plans it as Wave 3 "safe second workstream" (parallel to Waves 1–2); C plans it as the keystone (`T1`) that blocks T2, T7. Same mechanism (`resolveDiffScope` / `changedFiles`), different sequencing claims. Running both concurrently creates merge risk on `diff_scope` / file-selection code. |
| **298** — snippet-anchored inline comments                             | —                                                             | **517** — anchor resolution (`T2`)            | **Collision.** Same mechanism (`line_anchor` / snippet matching). A builds it as Wave 1 spine (serial first); C fixes it as T2 (depends on T1). Divergent sequencing: A could implement before C's prerequisite scope fix lands.                                                                                                                                |
| **300** — large-PR chunking + conservative merge                       | **368/369** — retrigger cascade (macro/sub)                   | —                                             | **Domain overlap, different mechanism.** Chunking breaks PRs into pieces; cascade re-runs downstream stages. Both respond to large PRs but with opposite strategies. No coordination — could conflict in pipeline behavior.                                                                                                                                     |
| **301** — fail-closed checkpoint + location-independent finding key    | **372** — observable entity / **370** — durable state         | —                                             | **Prerequisite, not design link.** Finding identity (301) and evidence identity (316) are prerequisites for stage-scoped observable entities (372). A builds them as Wave 1 spine; B assumes them but doesn't reference A. C fixes scope/anchors (516/517) which finding identity depends on. No dependency tracking links them.                                |
| **316** — evidence-pack ground truth                                   | **371** — Jev stage-completion verdict / **372** — observable | —                                             | **Related, independent design.** Evidence pack feeds the validator; Jev verdict uses validated evidence. No shared contract defined between threads.                                                                                                                                                                                                            |
| **317** — adversary verification stage                                 | **373** — retry resilience / **371** — Jev verdict            | —                                             | **Related by failure mode, not design.** Adversary stage challenges findings; retry policy handles adversary failure. No contract connects adversary output to retry count or Jev verdict.                                                                                                                                                                      |
| **329** — review-depth tiers (Tier 3, decision-gated)                  | **371** — Jev stage-completion / **367** — spec               | —                                             | **Conceptual gap.** Depth tiers select pipeline depth; Jev verdict evaluates stage completion. No link between tier selection and stage-completion criteria. A high-depth tier could run more stages without a Jev gate defining when they're complete.                                                                                                         |
| **311** — multi-platform provider registry (Tier 3)                    | **367** — workflow engine spec                                | —                                             | **Surface gap.** 311 changes provider registry (new surfaces); 367 defines cross-surface contracts for stages. 367's contract does not mention provider surfaces, so 311 could break 367's contract silently.                                                                                                                                                   |
| — (pricing epic: 331)                                                  | **373** — retry resilience                                    | —                                             | **Cost/resilience gap.** 331 defines bundled allowance/overage. 373 defines bounded retry. No contract connects retry count to cost cap. A durable retry could exceed pricing allowance.                                                                                                                                                                        |

### 3.2 Real prerequisite/dependency links (not designed together)

| Prerequisite (C)                               | Consumer (B)                    | Assessment                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 (516) — scope resolution                    | 368/369 — retrigger cascade     | Cascade needs correct scope; wrong scope = cascade on wrong files. Dependency real, untracked.                                                                                          |
| T2 (517) — anchor fix                          | 372 — observable entity         | Observable entities need anchored findings; unanchored findings break stage-scoped artifacts. Dependency real, untracked.                                                               |
| T3 (514) — structured artifacts                | 372 — observable entity         | Observable entities require artifact structure; C fixes artifact writer (`artifact-writer.ts`); B defines DB/artifact model. Dependency real, untracked.                                |
| T4 (515) — local clone (usable merge base)     | 368/369 — cascade / 373 — retry | Retrigger needs a working base for diff computation. T4 fixes shallow clone; 368/369 assume working base. Dependency real, untracked.                                                   |
| T6 (519) — validatorVerdict semantics          | 370 — durable state format      | Durable state records verdict; if 370 is designed before 519 settles, the persisted format encodes the wrong verdict contract (`"unavailable"` vs omitted). Dependency real, untracked. |
| T5 (518) — deterministic static-analysis stage | 373 — retry resilience          | New stage needs retry behavior defined; T5 is fail-soft; 373 must define retry for stage failures. Dependency real, untracked.                                                          |

### 3.3 Genuine independence (no overlap, no dependency)

| Thread | Ticket                                                | Why independent                                                                                                          |
| ------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A      | All pricing epic (331: 458–480)                       | Pricing ladder, billing page, Stripe rail, depth-to-price mapping — no shared surfaces with pipeline or workflow engine. |
| A      | Board reorder (183 cards)                             | Planning/sequencing activity; no code impact.                                                                            |
| B      | 374/375 — admin/tenant UI stages                      | UI surfaces independent of pipeline implementation; can be built once 372's data model exists.                           |
| C      | T4 (515) — local clone (`review.ts`, `repo-cache.ts`) | Local script fix; independent of global DB/state work.                                                                   |
| C      | T6 (519) — `validatorVerdict` contract fix            | Module-level artifact contract; independent of workflow engine design.                                                   |
| B      | 367 — workflow spec contract                          | Defines cross-surface contracts; does not depend on any C fix, but C fixes must eventually comply with it.               |

---

## 4. Misalignment Summary (What Independent Planning Breaks)

### 4.1 Sequencing conflicts

- **A Wave 3 calls 297 "parallel safe track"; C calls T1 (516) "keystone blocking T2, T7".** Same mechanism, opposite sequencing claims. If executed independently, both could start simultaneously and collide on `diff_scope` / file-selection implementation.
- **A Wave 1 serial (298 → 301 → 316) runs before C's prerequisites (T1 → T2 → T3).** A builds finding identity and evidence packs before C fixes the scope/anchor mechanism those features depend on. Risk: A's implementation works against broken prerequisites.
- **C's dependency chain (T4 → T1 → T2 → T3) is not reflected in A's board reorder.** The 183-card sequence from A does not include C's 8 cards; execution order from the board diverges from dependency order from the retro.

### 4.2 Design conflicts

- **300 (chunking) vs 368/369 (retrigger cascade).** Chunking breaks large PRs; cascade re-runs downstream for stage retriggers. Different responses to the same problem (large PRs). No coordination — could produce contradictory user experience.
- **329 (depth tiers) vs 371 (Jev stage verdict).** Tier selection and stage-completion evaluation are independent contracts. A high-depth tier could run stages that the Jev verdict hasn't approved, with no link between them.
- **311 (multi-platform registry) vs 367 (spec contract).** New surfaces not covered by spec contract; risk of silent break.
- **Pricing (331) vs retry (373).** No cost-cap/retry-count contract; durable retry could exceed pricing tier allowance.
- **Durable state (370) vs verdict format (519).** Design order risk: 370 could encode the wrong verdict contract if 519 isn't settled first.

### 4.3 Constraint alignment (not conflicts, but shared rules)

- **Wave 0 decisions (BOOP-296) and retro gates (D1–D5)** enforce
  the same "settle before code" discipline independently. D1–D5
  are thread C's decision gates — refuse-vs-degrade on an
  unscopable base, static-analysis adoption, adjacent-observation
  handling, structured non-issue emission, validatorVerdict
  semantics — defined in
  [the execution plan](./2026-10-16-execution-plan-three-threads.md).
- **"One checkout, live platform; one PR per batch; one parallel track" (A)** aligns with **change-discipline validation rules (C)** and **surface-boundary rules (B)** — all enforce small-batch landing independently.
- **A's "finding identity is the spine" (Wave 1)** aligns with **B's observable-entity prerequisite (372)** — same direction, different planning sources.

---

## 5. How Each Thread Moves Toward the Objective

| Thread                 | Role in convergence                                                                                                                         | What it delivers for the objective                                                                                                                                     | What's missing (independence gap)                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (BOOP-296 + 331)** | **Selector / sequencer** — picks which competitive-parity features to build and in what order (waves 0→7); defines pricing framework        | Scope authority (297), anchor integrity (298), evidence identity (301, 316), depth tiers (329), chunking (300) — prerequisites for a trustworthy pipeline              | No durable-state design, no retrigger contract, no Jev integration spec, no observable-entity model                                                  |
| **B (367–375)**        | **Architect / target-definer** — defines how the durable workflow, observable stages, Jev gates, retrigger cascade, and retries should work | The durable-state DB model (370), retrigger rules (368/369), Jev verdict contract (371), observable-entity model (372), retry resilience (373), UI contracts (374/375) | No fix for broken scope resolution (depends on C); no pricing-cost contract (depends on A pricing); no pipeline-artifact structure (depends on C T3) |
| **C (514–521)**        | **Prerequisite-fixer / operational base** — fixes what's broken in the pipeline that B requires and A assumes works                         | Authoritative scope (516), anchor fix (517), structured artifacts (514), clone fix (515), verdict semantics (519), tiering (521) — operational prerequisites           | No durable-state design; no retrigger contract; no stage-observable model; no pricing integration                                                    |

**The convergence is sequential and unidirectional:**

```
C fixes prerequisites  →  A selects sequence from fixed prerequisites
                               ↓
                    B builds durable engine on selected + fixed base
                               ↓
                    Pricing (331) governs cost of retry/stage depth
```

No thread can reach the objective alone:

- A selects features but doesn't define the durable engine.
- B defines the engine but requires C's fixes to function.
- C fixes prerequisites but doesn't select what to build or how stages should work.
- All three miss pricing/retry cost contracts unless 331 and 373 are explicitly linked.

---

## 6. Execution Recommendation (From the Plan, Not Replacing Tickets)

This document references but does not replace the Kaneo board. Exit criteria for each ticket remain on the board.

**Immediate (no block):**

- C: T4 (515) — local clone fix (`review.ts`, `repo-cache.ts`); no decision gate.
- A: Board sequence verification; pricing epic review.
- C: T6 (519) — verdict contract fix; D5 gate only.

**After D1 settled (C T1 / A 297):**

- C: T1 (516) — scope resolver; A: 297 can begin once mechanism is settled.
- A: Wave 1 (298, 301, 316) — serial spine; requires 297 mechanism but not full T1 implementation.

**After T1 + T2 complete (C):**

- C: T3 (514) — artifacts; B: 372 (observable) can begin design.
- A: Wave 2 (302, 303, 318) — re-review integrity; Wave 3 (297, 308, 306, 323) — parallel track (only if 297 mechanism is shared/synced with T1).

**After B spec (367) settled:**

- B: 368/369 (retrigger cascade) — requires 370 contract; 371 (Jev) — requires 519 verdict format.
- B: 374/375 (UI) — requires 372 data model.

**Pricing/retry link (missing):** A pricing epic (331) and B retry (373) need an explicit cost/retry contract before either lands in production.

---

## 7. References

- Thread A source: `docs/competitive-landscape.md` (employment backlog §13); `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md`; board reorder (`ses_ec8b0d2efffe`)
- Thread B source: Kaneo epic BOOP-367–375 (workflow redesign); session `ses_ebb06928` (the plan that session drafted has not landed in `docs/plans/`)
- Thread C source: Kaneo epic BOOP-514–521 (retro pipeline fix); session `ses_ebe58b63`; `docs/agents/change-discipline.md`
- Planning format reference: `docs/plans/README.md`
- Kaneo board: https://kaneo.qubitquilt.dev (BOOP board; epic BOOP-296, BOOP-331; tickets BOOP-297–375, BOOP-514–521)
