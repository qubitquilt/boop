# Execution Plan — Three Threads Converging on Durable Observable Workflow

> Date: 2026-10-16
> Type: Execution plan (not a ticket; does not replace Kaneo exit criteria)
> References: `docs/plans/2026-10-16-executive-plan-three-threads.md` (executive summary); `docs/agents/change-discipline.md` (validation rules); `docs/plans/README.md` (plan format)
>
> Threads covered:
>
> - A: BOOP-296 (competitive adoption epic, 34 build + 19 pricing) + BOOP-331 pricing
> - B: BOOP-367–375 (workflow redesign — durable engine, observable stages, retrigger, Jev)
> - C: BOOP-514–521 (retro pipeline fix — scope, anchors, artifacts, clone, static pass, verdict, tiering, kill filter)

---

## 1. Planning Discipline (From `docs/agents/change-discipline.md`)

Every change follows:

1. Smallest complete change per surface.
2. Validated at the narrowest level that covers real risk.
3. Cross-surface contracts (OpenAPI, DB schema, status markers, Job env) updated together.
4. Generated files (`types.gen.*`, `types.gen.go`, `skill_index.gen.ts`, etc.) regenerated in the same commit.
5. Migrations (`migrations.go`) ordered and additive; never edit landed migrations.
6. Product decisions settled before code (D1–D5 for C; Tier 3 gates for A).

   The C-thread decision gates, settled on the board epic
   BOOP-514–521 before any ticket builds (definitions live with
   the epic, not in this file): **D1** refuse vs degrade on an
   unscopable base, **D2** static-analysis stage adoption, **D3**
   adjacent-observation handling, **D4** structured non-issue
   emission, **D5** validatorVerdict semantics.

7. Conventional Commits (`fix(web-tenant):`, `feat(runner):`, `docs:`) — matches recent history.

---

## 2. Thread A — Execution Sequence (From Board Reorder + Epic Plan)

Source: `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md`

### 2.1 Wave order (execution sequence, 183-card reorder applied by session `ses_ec8b0d2efffe`)

| Wave | Tickets                                                                                                                                                                  | Phase                                          | Validation rules from discipline                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 0    | Decisions (D decisions for 304/312/324/329/330; 311 scope; 313 SARIF; 330 HITL)                                                                                          | Product decision settlement                    | Confirm with maintainer before any Wave 1 code                                             |
| 1    | 298 (snippet anchor) → 316 (evidence pack) → 301 (find-close + identity) → 317 (adversary) → 310 (filter framing)                                                        | Finding fact-base                              | `pnpm --filter boop-runner test`; live smoke review on scratch PR; `docs/runner.md` update |
| 2    | 302 (`range-diff`) → 303 (coalesce) → 318 (addressed-detection)                                                                                                          | Re-review integrity                            | Runner + receiver tests; re-push + mid-run-commit scenario                                 |
| 3    | **297** (deterministic selection/preview/coverage) → 308 (reading coverage) → 306 (`AGENTS.md` + skills) → 307 (CI artifacts) → 323 (codegraph) → 327 (verified handoff) | Input + context (parallel safe track per plan) | `pnpm --filter boop-runner test`; preview dry-run; large-PR smoke test                     |
| 4    | 319 (obligations) → 320 (verification scripts) → 305 (per-language rules) → 304 (fix triggers) → 321 (fix instruction blocks) → 322 (collision-safe delimiter)           | Memory + rules + fix                           | `pnpm --filter boop-runner test`; `docs/skills.md` update for 305                          |
| 5    | 309 (diff-size routing) → 308-adjacent (reading coverage, if deferred)                                                                                                   | Scale + depth                                  | `pnpm --filter boop-runner test`                                                           |
| 6    | 325 (relevance provenance) → 324 (rule mining) → 326 (risk registry) → 451/452/453 (Tier 3 surface work, in scope)                                                       | Memory governance (Tier 3 in scope)            | Per-tenant isolation tests; `docs/runner.md` contract updates                              |
| 7    | 454/455 (parked: cross-repo contracts, advanced surfaces) → 468/470 (parked)                                                                                             | Parked / deferred                              | Not started until Waves 1–6 complete                                                       |

**Parallel workstream constraint (A plan):** "Two workstreams safe in parallel only when they share no files; this plan allows exactly one." Therefore Waves 1–2 are serial; Wave 3 is the safe parallel track (independent of Waves 1–2); no other parallel pairs allowed.

**Conflict with C (see §5):** Wave 3 claims 297 as "safe parallel"; C claims T1 (516) as keystone blocking T2. Same mechanism. Must be synchronized, not run independently.

---

## 3. Thread B — Execution Sequence (Workflow Design → Implementation)

Source: Kaneo epic BOOP-367–375; session `ses_ebb06928` (the design spec that session drafted has not landed in `docs/plans/`)

### 3.1 Dependency chain (B-internal)

```
367 (spec/contract) [first]
  → 370 (durable state DB contract) [foundational; must settle before 368/369/371/372]
    → 368 (macro cascade) + 369 (sub cascade) [parallel once 370 contract settled]
    → 371 (Jev verdict) [needs 370 format + 519 contract from C]
    → 372 (observable entity) [needs 370 DB + 514 artifacts + 516/517 scope/anchor]
      → 374 (admin UI stages) + 375 (tenant UI stages) [need 372 model]
  → 373 (retry resilience) [independent of cascade/observable; depends on 370 for retry-state persistence]
```

### 3.2 Validation rules per B ticket

| Ticket   | Surface                                                                       | Validation command (from discipline matrix)                                                                                                |
| -------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 367      | `workflow.ts`, `docs/runner.md`                                               | `pnpm --filter boop-runner test`; `docs/receiver.md` update if contract changes                                                            |
| 368, 369 | `workflow.ts` (`STAGES` / `REVIEW_SUB_STAGES`), `checklistUpdatesForStage`    | `pnpm --filter boop-runner test`; extend `workflow.test.ts`                                                                                |
| 370      | DB (`run_stages` / new migration), `docs/receiver.md`, `docs/runner.md`       | Migration test (`migrations.go` ordered); schema test; never edit landed migrations                                                        |
| 371      | `decisions/` (`new.ts`, `client.ts`), `docs/runner.md`                        | `pnpm --filter boop-runner test`; extend decision tests                                                                                    |
| 372      | DB, artifacts (`streamDir` / telemetry), `docs/receiver.md`, `docs/runner.md` | `pnpm --filter boop-runner test`; `make -C apps/receiver api-drift` if OpenAPI changes                                                     |
| 373      | `withRetry` (`workflows.ts`?), `docs/runner.md`                               | `pnpm --filter boop-runner test`; extend retry tests                                                                                       |
| 374, 375 | Next.js (`run-detail.tsx`, `run-checklist`), `tokens.css`                     | `pnpm lint` + `pnpm typecheck` (note: `web-admin` has no `typecheck` script; use `next build`); `pnpm test:e2e` for user-facing validation |

---

## 4. Thread C — Execution Sequence (Retro Pipeline Fix)

Source: Kaneo epic BOOP-514–521; session `ses_ebe58b63`; `docs/agents/change-discipline.md`

### 4.1 Dependency chain (C-internal)

```
T4 (515) — local clone [unblocked; no gate]
  (independent of T4, but needs D1 for T1 to proceed safely)
D1 → T1 (516) — scope resolver [keystone; blocks T2, T7]
  → T2 (517) — anchor resolution [needs T1 range]
    → T3 (514) — structured artifacts [needs T2 anchor state]
      (independent of T3 chain: D5 gate for T6)
    → D3 → T7 (521) — proximity tiering [needs T1 + D3]
  → D2 → T5 (518) — static-analysis stage [independent after D2]
    (independent of scope chain: D4 gate for T8)
  → D4 → T8 (520) — kill-filter exemption [independent after D4]
    → D5 → T6 (519) — validatorVerdict [independent; bug-fix gate only]
```

### 4.2 Validation rules per C ticket

| Ticket / T-id | What                                                                                                | Surface                                                                                                                                        | Validation                                                                                                      | Gate                      |
| ------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------- |
| 514 / T3      | Structured `unanchored.json` / `findings.json` extension                                            | `scripts/artifact-writer.ts`, `scripts/review.ts`                                                                                              | `pnpm --filter boop-runner test`; `artifact-writer.test.ts`                                                     | T2 complete               |
| 515 / T4      | Fetch base as ref (not SHA only); deepen clone                                                      | `scripts/review.ts`, `scripts/repo-cache.ts`                                                                                                   | `pnpm --filter boop-runner test`; `repo-cache.test.ts`; manual `bun run review <stacked-PR>`                    | None                      |
| 516 / T1      | `resolveDiffScope()` — GitHub API + 3-dot + snapshot fallback                                       | New `diff_scope.ts` (+ test); `workflow.ts`, `walkthrough.ts`, `tools.ts`, `summary_artifact.ts`, `codegraph.ts`, `validate.ts`, `classify.ts` | `pnpm --filter boop-runner test`; `diff_scope.test.ts` (API/3-dot/snapshot/refuse paths)                        | D1                        |
| 517 / T2      | Anchor follows T1 range; in-diff no-match never demoted                                             | `line_anchor.ts`, `workflow.ts`                                                                                                                | `pnpm --filter boop-runner test`; `line_anchor.test.ts` (new cases)                                             | T1 complete               |
| 518 / T5      | Mechanical sub-stage (not skill): `tsc`/`eslint`/`oxlint` output → findings; no `skill_index` regen | New module beside `ste-lint.ts`; `workflow.ts` (`REVIEW_SUB_STAGES`); `docs/runner.md`                                                         | `pnpm --filter boop-runner test`; test beside new module (required by validation matrix)                        | D2                        |
| 519 / T6      | `validatorVerdict`: omit when not-run (`!v`), reserve `"unavailable"` for failed attempt            | `validate.ts` (+ `validate.test.ts`, `validator_verdict.test.ts`); `docs/runner.md` (BOOP-97 contract)                                         | `pnpm --filter boop-runner test`                                                                                | D5 (bug-fix confirmation) |
| 520 / T8      | Structured non-issue emission (`kind: "non-issue"`) with file anchor; exempt from `no_anchor`       | `kill_filter.ts` (+ test); narrator; `summary_reconcile.ts`; `artifact-writer.ts`; `docs/runner.md`                                            | `pnpm --filter boop-runner test`; `kill_filter.test.ts`, `summary_reconcile.test.ts`, `artifact-writer.test.ts` | D4                        |
| 521 / T7      | "Adjacent observations" section; no out-of-scope finding gets a PR tier                             | Narrator prompt + `summary_reconcile.ts`; `docs/runner.md`                                                                                     | `pnpm --filter boop-runner test`; `summary_reconcile.test.ts`, `openrouter.test.ts`                             | T1 + D3                   |

---

## 5. Cross-Thread Alignment, Overlaps, and Conflicts (Every Ticket)

### 5.1 Overlap matrix (repeated from executive plan, detailed per ticket)

| A ticket                             | B ticket                                              | C ticket                       | Overlap type                                                                 | Resolution / sequencing requirement                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **297** (selection/preview/coverage) | —                                                     | **516** (scope resolver `T1`)  | Same mechanism (`changedFiles` / `diff_range` / `source: git/api/snapshot`)  | Must be synchronized: A claims 297 as "parallel"; C claims 516 as keystone. **Recommendation:** settle D1 (refuse vs degrade) once; implement mechanism once; apply result to both 297 and 516. Do not build two versions.                                                                                                                                                                |
| **298** (snippet anchor)             | —                                                     | **517** (anchor `T2`)          | Same mechanism (`line_anchor` / snippet resolution)                          | A builds 298 as Wave 1 spine; C fixes 517 as T2 (after T1). **Sequence:** T1 (C) completes mechanism → 517 (C) applies it → 298 (A) builds on it. Do not start A Wave 1 before C T1/T2 mechanism is settled.                                                                                                                                                                              |
| **300** (chunking)                   | **368/369** (cascade)                                 | —                              | Domain: large-PR handling                                                    | Different mechanisms (chunking breaks PR; cascade re-runs stages). **No design link.** Can run independently, but user experience must be consistent: if chunking is adopted, cascade must handle chunked stages; if not adopted, cascade handles full downstream. **Recommendation:** settle decision with maintainer (chunk or cascade as primary strategy) before implementing either. |
| **301** (find-close + identity)      | **372** (observable entity) / **370** (durable state) | —                              | Prerequisite: finding identity needed for stage-scoped observable model      | A builds identity; B consumes it. **Sequence:** A Wave 1 (301 → 316) before B 372 design starts. **Gap:** No dependency tracking links them; B could design 372 against wrong identity model. **Fix:** add dependency link: B 372 depends on A 301 contract.                                                                                                                              |
| **316** (evidence pack)              | **371** (Jev verdict)                                 | —                              | Related: evidence feeds validator; independent contracts                     | A builds extraction mechanism; B defines Jev verdict contract that consumes evidence. **Sequence:** A 316 before B 371. **Gap:** no shared contract for evidence format. **Fix:** define `evidence.ts` interface in B spec (367) before A 316 builds it.                                                                                                                                  |
| **317** (adversary)                  | **373** (retry resilience)                            | —                              | Related by failure mode: adversary challenge → retry for retryable failures? | No contract connects adversary output to retry policy. **Sequence:** B 373 design includes retry for adversary-stage failures; A 317 does not reference retry. **Gap:** retry policy could ignore adversary results. **Fix:** B 373 spec must include adversary-stage retry rules; A 317 must document retry behavior.                                                                    |
| **329** (depth tiers)                | **371** (Jev verdict)                                 | —                              | Conceptual gap: tier selects depth; verdict evaluates completion; no link    | **Sequence:** B 371 defines stage-completion criteria; A 329 maps tiers to stage depth. **Gap:** no link means a tier could select stages with no completion criteria. **Fix:** A 329 must reference B 371's stage-completion contract.                                                                                                                                                   |
| **311** (multi-platform)             | **367** (spec contract)                               | —                              | Surface gap: new provider surfaces not in contract                           | **Sequence:** B 367 defines contract; A 311 adds surfaces. **Gap:** if 311 changes provider registry after 367 is finalized, contract breaks. **Fix:** 367 contract must include provider-extension hooks; 311 must comply with them.                                                                                                                                                     |
| — (pricing: 331 epic)                | **373** (retry)                                       | —                              | Cost/resilience gap                                                          | **Sequence:** 331 defines pricing ladder (bundled allowance, overage, BYOK); 373 defines retry behavior. **Gap:** retry could exceed allowance. **Fix:** add cost/retry contract — retry count bounded by pricing tier (e.g., max retries per tier, or BYOK unlimited allows unbounded retry).                                                                                            |
| — (board sequence)                   | —                                                     | Dependency chain (T4→T1→T2→T3) | Board reorder excludes C dependency chain                                    | **Gap:** execution order from A (183 cards) and dependency order from C (8 cards) diverge. **Fix:** add C cards to board sequence at correct dependency points; ensure T4 (515) is first, T1 (516) follows D1, T2 (517) follows T1, etc.                                                                                                                                                  |

### 5.2 Misalignment summary (repeated with resolution)

| Conflict                                   | Description                                 | Resolution step                                                         |
| ------------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------- |
| A 297 vs C 516 (parallel claims)           | Same mechanism, opposite sequencing         | Synchronize: settle D1 once; implement once; apply to both              |
| A 298 vs C 517 (serial vs dependency)      | A builds before C's prerequisite            | Sequence: C T1 → T2 → A Wave 1                                          |
| A 300 vs B 368/369 (chunking vs cascade)   | Opposite strategies for large PRs           | Maintain decision: chunk or cascade? Record in plan; apply consistently |
| A 301/316 vs B 372 (identity prerequisite) | B assumes identity model A hasn't delivered | Add dependency: B 372 depends on A 301/316 contract                     |
| A 316 vs B 371 (evidence format)           | No shared contract                          | Define `evidence.ts` interface in B 367; A 316 complies                 |
| A 317 vs B 373 (adversary/retry)           | No retry contract for adversary             | B 373 includes adversary-stage retry rules                              |
| A 329 vs B 371 (tier/completion gap)       | No link between depth tier and stage gate   | A 329 references B 371 stage-completion criteria                        |
| A 311 vs B 367 (provider/contract gap)     | Provider surfaces outside spec              | 367 includes extension hooks; 311 complies                              |
| Pricing (331) vs B 373 (cost/retry)        | Retry could exceed pricing cap              | Add cost/retry contract to 373 spec                                     |
| Board reorder vs C dependency chain        | Divergent execution/dependency order        | Integrate C cards into board sequence at dependency points              |

---

## 6. Full Execution Order (Synchronized Across Threads)

This sequence respects C's dependency chain, A's wave constraints (one safe parallel track), B's internal dependencies, and the discipline's small-batch rule.

### Phase 0 — Decisions (no code)

- A: Wave 0 (product decisions: D-equivalent gates for 304, 311, 312, 313, 324, 329, 330)
- C: D1 (refuse vs degrade on unscopable base), D2 (static-analysis stage adoption), D3 (adjacent observations section), D4 (structured non-issue emission), D5 (validatorVerdict semantics — bug-fix confirmation)
- **Output:** Decision log entries recorded to a dedicated
  `2026-10-16-decisions.md` file (to be created in `docs/plans/`
  when the decisions land — not on the BOOP-296 epic board, since
  D1–D5 are retro decisions independent of the competitive epic).
  Board comments will reference the file URL.

### Phase 1 — Prerequisite fixes + scope mechanism (C first; A starts after mechanism settled)

1. C: T4 (515) — local clone fix (`review.ts`, `repo-cache.ts`) — **unblocked**.
2. C: D1 settled → T1 (516) — scope resolver (`diff_scope.ts`).
3. C: T2 (517) — anchor resolution (`line_anchor.ts`).
4. C: T3 (514) — structured artifacts (`artifact-writer.ts`).
5. A: 297 (Wave 3 — file selection/preview/coverage) — starts after T1 mechanism settled; applies the same mechanism.
6. A: 298 (Wave 1 — snippet-anchored inline comments) — starts after T2 complete.

**Parallel safe pair (A constraint: one only):** Phase 1 steps 1–4 (C pipeline) run serially; step 5 (A 297) runs in parallel with C steps 1–2 only after mechanism is settled. Per A's plan, only one parallel workstream is safe; Phase 1 does not exceed this.

### Phase 2 — Finding identity + evidence (A Wave 1 spine) + workflow spec (B starts)

7. A: 301 (find-close + identity key) — depends on 297 mechanism and 298 anchor.
8. A: 316 (evidence-pack ground truth) — depends on 301 identity model.
9. B: 367 (workflow spec contract) — **independent of A/C**; defines cross-surface contracts.
10. B: 370 (durable state DB contract) — requires 367 spec settled.

**Note:** B 367 and 370 do not depend on C fixes directly, but the durable-state format must eventually record verdict state from C T6 (519) and artifacts from C T3 (514). Design 370 with extension points.

### Phase 3 — Retrigger + observable entities + retry (B core; A continues; C completes)

11. B: 368 (macro cascade) + 369 (sub cascade) — parallel once 370 contract settled; requires T1 (516) scope accurate.
12. B: 371 (Jev stage-completion verdict) — requires 370 format + 519 (C T6) verdict contract; requires 316 (A) evidence format (if evidence feeds verdict).
13. A: Wave 2 (302 `range-diff`; 303 coalesce; 318 addressed-detection) — requires 301 identity model.
14. C: T5 (518) — static-analysis stage; requires D2 settled.
15. C: T6 (519) — validatorVerdict contract; requires D5 settled; informs B 371 format.
16. B: 373 (retry resilience) — requires 370 retry-state format; must include cost/retry contract linking to A pricing epic (331); must include adversary-stage retry rules (A 317); must handle T5 (518) deterministic stage failure (skip vs retry).

### Phase 4 — Tiering + observable UI + pricing/retry contract (integration phase)

17. A: Wave 4 (memory + rules: 319 obligations; 320 verification scripts; 305 rules; 304 fix triggers; 321 fix instructions; 322 delimiter) — requires 301 identity + 316 evidence.
18. B: 372 (observable entity — DB + artifacts + telemetry) — requires 370 DB + 514 artifacts (C) + 516/517 scope/anchor (C) + 301 identity (A) + 367 spec.
19. C: T8 (520) — kill-filter exemption; requires D4 + T3 artifacts.
20. C: T7 (521) — proximity tiering; requires T1 + D3.
21. A: 329 (depth tiers) — Tier 3; requires 371 stage-completion criteria (B) and 373 retry contract (B) for depth/retry/cost alignment.
22. A: Pricing epic (331: ladder, free tier, BYOK, retention, depth mapping, unit economics) — requires 329 tier mapping + 373 retry cost contract.
23. B: 374 (admin UI stages) + 375 (tenant UI stages) — requires 372 model.

### Phase 5 — Tier 3 surfaces + parked items (after core complete)

24. A: Tier 3 in scope (451, 452, 453: memory governance surfaces) — requires 301/316/324/325/326 completed.
25. A: Tier 3 parked (454 cross-repo contracts; 455 advanced surfaces; 468/470 deferred) — deferred until Waves 1–6 complete.
26. A: Wave 5 (scale/depth) + Wave 6 (rules/verify/fix) + Wave 7 (new surfaces, in scope) — sequential after previous waves.

---

## 7. Per-Ticket Reference (Every Kaneo Ticket, Every Thread)

### Thread A — BOOP-296 (34 build) + BOOP-331 (pricing, 19)

| Ticket | Wave                   | What it builds                                                 | Overlap / dependency with B/C                                    | Validation (discipline matrix)                                            |
| ------ | ---------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 297    | 3                      | File selection + preview + coverage footer                     | **Collision with C 516** — same mechanism                        | `pnpm --filter boop-runner test`; preview dry-run; large-PR smoke         |
| 298    | 1                      | Snippet-anchored inline comments                               | **Collision with C 517** — same mechanism                        | `pnpm --filter boop-runner test`; `line_anchor.test.ts`                   |
| 299    | 1                      | Repo-level learnings document                                  | Related to memory; independent of pipeline                       | `pnpm --filter boop-runner test`                                          |
| 300    | 1                      | Large-PR chunking + conservative merge                         | **Conflict with B 368/369** — opposite strategies                | `pnpm --filter boop-runner test`; large-PR smoke                          |
| 301    | 1                      | Fail-closed checkpoint + identity key                          | **Prerequisite for B 372**                                       | `pnpm --filter boop-runner test`; finding-identity tests                  |
| 302    | 2                      | `range-diff` synthetic squash                                  | Independent of pipeline fixes; uses `git` mechanism              | Runner + receiver tests                                                   |
| 303    | 2                      | Coalesce mid-run commits                                       | Uses webhook/job builder; independent of C scope                 | Receiver webhook tests                                                    |
| 304    | 4                      | In-comment fix triggers (`Fix B1`, `Fix 👍`)                   | Requires 301 identity; no link to 371 Jev verdict                | `pnpm --filter boop-runner test`; `docs/skills.md`                        |
| 305    | 4                      | Per-language rules + `boop rules check`                        | Requires 301 identity; independent of C pipeline                 | `pnpm --filter boop-runner test`                                          |
| 306    | 3                      | Repo context (`AGENTS.md`) + skills loader                     | Independent; uses `docs/` surface only                           | `pnpm --filter boop-runner test`                                          |
| 307    | 3                      | CI artifact injection (untrusted)                              | Independent; feeds 304 fix triggers                              | `pnpm --filter boop-runner test`                                          |
| 308    | 3                      | Reading-coverage pre-flight nudge                              | Uses 297 selection mechanism; depends on 297                     | `pnpm --filter boop-runner test`                                          |
| 309    | 5                      | Diff-size model routing                                        | Independent; routing logic only                                  | `pnpm --filter boop-runner test`                                          |
| 310    | 1                      | Conservative review-filter framing                             | Related to 317 adversary; independent of pipeline                | `pnpm --filter boop-runner test`                                          |
| 311    | 3 (in scope)           | Multi-platform provider registry                               | **Conflict with B 367** — surface not in spec                    | Confirm with maintainer (Tier 3 gate); `docs/agents/change-discipline.md` |
| 312    | 3 (in scope)           | Status check for merge gating (neutral, never approves/blocks) | Independent of pipeline; product decision settled in Wave 0      | Confirm with maintainer; `docs/agents/change-discipline.md`               |
| 313    | 3 (parked/deferred)    | SARIF output                                                   | Independent; deferred                                            | Not started                                                               |
| 314    | 3 (parked/deferred)    | Query/describe/scan surfaces                                   | Independent; deferred                                            | Not started                                                               |
| 315    | 3 (parked/deferred)    | Issue triage surface                                           | Independent; deferred                                            | Not started                                                               |
| 316    | 1                      | Evidence-pack ground truth (`evidence.ts`)                     | **Related to B 371** — no shared contract; prerequisite for 371  | `pnpm --filter boop-runner test`; new `evidence.ts` + tests               |
| 317    | 1                      | Adversary verification stage (`adversary.ts`)                  | **Related to B 373** — retry must include adversary; no contract | `pnpm --filter boop-runner test`; `adversary.ts` + tests                  |
| 318    | 2                      | Addressed-detection learning loop                              | Uses 301 identity + 302 `range-diff`; independent of C           | `pnpm --filter boop-runner test`                                          |
| 319    | 4                      | Obligations pass (cross-location verification)                 | Independent of pipeline                                          | `pnpm --filter boop-runner test`                                          |
| 320    | 4                      | Verification scripts / receipts                                | Independent; feeds 317 adversary                                 | `pnpm --filter boop-runner test`                                          |
| 321    | 4                      | Fix instruction blocks in findings                             | Requires 301 identity; feeds 304 fix triggers                    | `pnpm --filter boop-runner test`; `findings.json` contract                |
| 322    | 4                      | Collision-safe untrusted delimiter                             | Independent; security mechanism                                  | `pnpm --filter boop-runner test`                                          |
| 323    | 3                      | Codegraph co-change context                                    | Independent of pipeline fixes                                    | `pnpm --filter boop-runner test`                                          |
| 324    | 6                      | Rule Miner (mined rules)                                       | Memory governance; requires 301 identity + retention contract    | Confirm with maintainer; `docs/agents/change-discipline.md`               |
| 325    | 6                      | Relevance provenance                                           | Memory governance; requires 301 identity + per-tenant isolation  | Confirm with maintainer                                                   |
| 326    | 6                      | Risk-area registry                                             | Memory governance; requires 301 identity + retention             | Confirm with maintainer                                                   |
| 327    | 3                      | Verified context handoff (`verify pointers`)                   | Independent; small mechanism                                     | Confirm with maintainer; `pnpm --filter boop-runner test`                 |
| 328    | 3 (parked/deferred)    | Cross-repo contract re-derivation                              | Independent; deferred                                            | Not started                                                               |
| 329    | 5/6 (Tier 3, in scope) | Review-depth tiers (Base/Plus/Apex)                            | **Conflict with B 371** — no link to stage-completion criteria   | Confirm with maintainer; link to 371 contract required before build       |
| 330    | 6 (Tier 3, parked)     | HITL review gate / re-review with instructions                 | Parked; requires 330 gate settled                                | Not started; depends on 330 decision                                      |

### Pricing epic — BOOP-331 (19 tickets: 458–480, plus linked pricing work)

| Group                  | Tickets                                     | What                                                                                        | Overlap with B / C                                                              |
| ---------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Positioning / copy     | 459, 460                                    | Platform / code-intelligence copy; landing rewrite                                          | Independent of engine; marketing surface                                        |
| Ladder / pricing model | 461, 462, 463, 464, 465, 466, 467           | Flat no-seat tiers; free/OSS; BYOK; retention; auto-fix gate; depth mapping; unit economics | **Requires B 373 (retry resilience) cost/retry contract + A 329 (depth tiers)** |
| Integration            | 469, 471, 472, 474, 476, 477, 478, 479, 480 | Billing page; Stripe; pricing docs; landing price cards; feature flags                      | Independent; uses receiver billing surfaces                                     |

**Critical gap:** No contract links BOOP-331 pricing (bundled allowance, overage, BYOK unlimited) to B 373 retry (bounded retry count, fail-soft behavior, retry-state persistence). Before either lands: define retry-cost contract.

---

## 8. Thread B — Detailed Per-Ticket Implementation (From Design Plan)

Source: Kaneo epic BOOP-367–375; session `ses_ebb06928` (the design spec that session drafted has not landed in `docs/plans/`)

### 367 — Durable workflow engine spec + cascade retrigger contract

- **What:** Define `STAGES` macro + `REVIEW_SUB_STAGES` sub-stage contracts; define cascade contract: retriggering any stage (completed or not) causes all downstream stages to re-run; define durable-state contract (`run_stages` DB model, artifacts scoped to stage, telemetry scoped per stage).
- **Files:** `docs/workflow-engine.md`, `docs/receiver.md`, `docs/runner.md`, `apps/receiver/internal/store/migrations.go` (new migration for stage-observable model — ordered, additive).
- **Cross-surface:** OpenAPI changes (`packages/api-client/src/types.gen.ts`, `apps/receiver/internal/api/types.gen.go`) — regenerate in same commit.
- **Validation:** `pnpm --filter boop-runner test`; `make -C apps/receiver test`; `make -C apps/receiver api-drift`.
- **Decision gates:** None (spec only); but must settle before 368/369/372/373 build.

### 368 + 369 — Retrigger cascade (macro + sub)

- **What:** Change `parseFailed` abort behavior (today: macro stages abort on duplicate; sub-stages skip silently). New behavior: any retrigger (manual or automatic retry) causes full downstream cascade.
- **Files:** `apps/runner/src/lib/workflow.ts` (`STAGES` order, `REVIEW_SUB_STAGES`); `checklistUpdatesForStage`; `docs/runner.md`.
- **Dependency on C:** Requires T1 (516) scope accurate — cascade must run on correct changed-file set, not snapshot fallback.
- **Validation:** `pnpm --filter boop-runner test`; extend `workflow.test.ts`.

### 370 — Durable workflow state (persist beyond status comment)

- **What:** Replace best-effort state (`GitHub status comment` hidden HTML + `expert-progress.json`) with durable DB/state model (`run_stages` extended or new table) that survives pod failure, webhook redelivery, and job restart.
- **Files:** DB migration (`migrations.go`); `docs/receiver.md`; `docs/runner.md`; receiver store.
- **Cross-surface:** Must include extension points for verdict format (519), retry state (373), and observable artifacts (372).
- **Validation:** Migration + schema test; `make -C apps/receiver test`.

### 371 — Jev/decisions integration for stage/step completion verdict

- **What:** Wire `decisions/client.ts` (`new.ts`) into stage-completion gate: use `classify`, `validate`, or new `stageComplete` decision type to produce a verdict per stage; stage does not progress without verdict.
- **Files:** `decisions/` (`new.ts`, `client.ts`); `workflow.ts` (gate integration); `docs/runner.md`.
- **Dependency on C:** Requires T6 (519) verdict contract settled (`validatorVerdict` semantics: omitted when not-run, `"unavailable"` for failed attempt).
- **Dependency on A:** Requires 316 evidence-pack contract (if verdict consumes evidence).
- **Cross-surface:** `docs/agents/change-discipline.md` validation: `pnpm --filter boop-runner test`; extend `decisions/` tests.

### 372 — Stage-observable entity (DB + artifacts + telemetry per stage)

- **What:** Each stage is an observable entity: `run_stages` DB row links to artifacts (`prompt`, `response`, `summary`, `logs`, `telemetry` index) scoped to `(run_id, stage)`. Telemetry moves from aggregate (`telemetry` per run) + per-lens to stage-scoped (`telemetry` per `(run_id, stage)`).
- **Files:** DB (migration + schema); artifacts (`streamDir` structure); `run-detail.tsx` (admin); `docs/receiver.md`; `docs/runner.md`.
- **Dependencies:** C (516 scope + 517 anchor + 514 artifacts); B (370 durable state); A (301 identity + 316 evidence).
- **Cross-surface:** `packages/api-client/src/types.gen.ts` — regenerate; `docs/agents/change-discipline.md` validation: `pnpm lint` + `pnpm typecheck` + `pnpm test:e2e` + `make -C apps/receiver api-drift`.

### 373 — Retry resilience (durable retry resistant to full failure)

- **What:** Extend `withRetry` (`DEFAULT_MAX_ATTEMPTS=3`) to durable retry: retry state persisted (in 370 durable-state model); bounded retry remains bounded; failure mode: losing lease aborts submission; full workflow failure remains rare.
- **Files:** `workflow.ts`; `docs/runner.md`; DB (retry-state in 370 model).
- **Dependencies:** B 370 (durable state format); A 331 pricing (cost/retry contract); A 317 (adversary stage — retry must cover adversary failures); C T5 (518 — deterministic stage failure mode: skip vs retry).
- **Cross-surface:** `docs/agents/change-discipline.md`: `pnpm --filter boop-runner test`; extend retry tests.
- **Critical gap fixed:** Cost/retry contract from pricing epic must be defined before 373 lands in production.

### 374 + 375 — Admin + tenant UI (workflow stage visualization)

- **What:** Admin: `run-detail.tsx` stage waterfall; stage-level artifacts + telemetry. Tenant: stage visualization per PR/run; stage checklist updates.
- **Files:** `apps/web-admin/src/pages/run-detail.tsx`; `apps/web-tenant/src/pages/*`; `packages/ui` (`tokens.css` if new stage indicators); `docs/agents/change-discipline.md`.
- **Dependencies:** B 372 (observable entity model); A 329 (depth tiers — stage visualization must show tier); B 371 (Jev verdict — stage status shows verdict).
- **Validation:** `pnpm lint` + `pnpm typecheck` (`next build` for `web-admin`); `pnpm test:e2e`.

---

## 9. Thread C — Detailed Per-Ticket Implementation (From Retro Plan)

Source: Kaneo epic BOOP-514–521; session `ses_ebe58b63`

### T1 / 516 — Authoritative scope resolver (`diff_scope.ts`)

- **Implementation:** `resolveDiffScope(ctx, deps)` → `{ range, changedFiles, source }`. Source order: (1) GitHub API (`GET /repos/{o}/{r}/pulls/{n}/files`, paginated) via Octokit / `gh`; (2) 3-dot `git diff --name-only` after `ensureMergeBase` (extract logic from `classify.ts:342`); (3) 2-dot snapshot (`source: "snapshot"`) only on D1 degrade branch.
- **Consumers wired:** `workflow.ts` (set `ctx.diffRange` once); `walkthrough.ts`; `tools.ts`; `summary_artifact.ts`; `codegraph.ts` (`changedFilesInRange`); `validate.ts` (`mechanicalPass` already rejects out-of-scope; now fed authoritative set).
- **Files changed:** New `diff_scope.ts` (+ test); `workflow.ts`, `walkthrough.ts`, `tools.ts`, `summary_artifact.ts`, `codegraph.ts`, `validate.ts`, `classify.ts` (extract merge-base logic); `docs/runner.md` (line ~30, ~463).
- **No generated files affected.** No secrets. No DB migration (new module only).

### T2 / 517 — Anchor resolution follows T1 scope

- **Implementation:** Pass T1 `range` to `fetchDiffForAnchoring` (line 469). In `resolveInlineAnchor`: path inside `changedFiles` but snippet no-match → resolve to file's first new-side line, `anchored: false`, `path-in-diff` marker; never demote to prose-only.
- **Files:** `line_anchor.ts`, `workflow.ts` (narrate sub-stage: anchor + `dropFindingsRows`); `docs/runner.md` (line ~789).
- **Risk:** Changes which comments post; observable to user.

### T3 / 514 — Local artifact surfaces unanchored findings structurally

- **Implementation:** `artifact-writer.ts`: emit unanchored comments as structured rows (`unanchored` array in `findings.json` or `unanchored.json`), each with path, finding id, `path-in-diff` marker from T2. `review.ts` reads `state.unanchoredInlineCount`; thread through. Keep `CORE_ARTIFACT_FILES` + `verifyArtifact` in sync.
- **Files:** `artifact-writer.ts` (+ test); `review.ts`; `resume.ts` (if new core file); `docs/runner.md` (line ~17).
- **Risk:** Local artifact bundle; isolated.

### T4 / 515 — Local clone establishes usable merge base

- **Implementation:** `scripts/review.ts:1286`: fetch base ref name as ref (not SHA only); deepen (`--depth` > 1) for 3-dot range. `scripts/repo-cache.ts`: same depth fix. Prefer T1 resolver once available.
- **Validation:** `repo-cache.test.ts`, `paths.test.ts`; manual `bun run review <stacked-PR>` on shallow clone.

### T5 / 518 — Deterministic static-analysis pass (mechanical sub-stage)

- **Implementation:** New module beside `ste-lint.ts` / `rule_escalate.ts`. On changed files only: run repo's `tsc` / `eslint` / `oxlint` when toolchain present; parse output into findings; join findings list. Classifier-free, budget-bounded, fail-soft, silent no-op when no toolchain.
- **Critical choice (recorded in plan):** Modeled as **mechanical sub-stage**, not skill. No `skill_index.gen.ts` / `skillvolumes_gen.go` regeneration; no skill-catalog contract. If it becomes an LLM lens instead, skill index must regenerate — this is noted in the ticket.
- **Files:** New module (+ own test, required for pipeline step); `workflow.ts` (`REVIEW_SUB_STAGES`, `checklistUpdatesForStage`); `docs/runner.md` (pipeline walk).

### T6 / 519 — `validatorVerdict`: not-run vs unavailable

- **Implementation:** In `validate.ts`: when `isDecisionEnabled("verdict")` is off (default), treat as not-judged (`!v` path at `applyVerdicts`:467) — omit `validatorVerdict` field. Reserve `"unavailable"` for attempted call that failed.
- **Files:** `validate.ts` (+ `validate.test.ts`, `validator_verdict.test.ts`); `docs/runner.md` (BOOP-97 contract section).
- **Risk:** Module contract (artifact field); read as bug fix but changes on-disk contract.

### T7 / 521 — Proximity-aware tiering → "Adjacent observations"

- **Implementation:** Findings outside `changedFiles` cannot be `follow-up` for this PR. Narrator renders them under "Adjacent observations". Tie bucket to T1 `changedFiles`, not heuristic.
- **Files:** Narrator prompt + `summary_reconcile.ts` (section handling; "Non-Issues" / "does well" precedent at line ~54); `docs/runner.md`.
- **Dependencies:** T1 complete; D3 settled.

### T8 / 520 — Exempt verified non-issues from `kill_filter.no_anchor`

- **Implementation:** `kill_filter.ts`: exempt `kind: "non-issue"` from line-anchor rule. Emit non-issues structurally (with file anchor). Render in existing Non-Issues section. Count separately in `kill-filter.json`.
- **Files:** `kill_filter.ts` (+ test); narrator; `summary_reconcile.ts` (non-issue section); `artifact-writer.ts` (`findings.json`); `docs/runner.md`.
- **Dependencies:** D4 settled.

---

## 10. Cross-Thread Synchronization Points (When Threads Must Coordinate)

These are the points where independent planning requires explicit coordination — not optional alignment.

| Synchronization point                             | Threads involved                                 | What must be coordinated                                                                                                     | When (before which build)                                                             |
| ------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **D1 (scope authority mechanism)**                | A + C                                            | 297 and 516 share mechanism; settle refuse-vs-degrade once                                                                   | Before T1 (516) implementation; before A Wave 3 (297) build                           |
| **297 mechanism → T1 + 297 synchronization**      | A + C                                            | Implement mechanism once; apply to both tickets                                                                              | After D1; before A 297 build starts                                                   |
| **Finding identity contract**                     | A (301/316) + B (372) + C (516/517)              | Define finding identity model; ensure 372 observable model, 301 identity, and 516/517 scope all agree                        | Before B 372 design starts; before A 301 builds identity model                        |
| **Evidence format contract**                      | A (316) + B (371)                                | Define `evidence.ts` interface in B 367 spec; A 316 complies                                                                 | Before A 316 starts; before B 371 uses evidence                                       |
| **Verdict format contract**                       | B (371) + C (519) + B (370)                      | 519 settles verdict semantics (`!v` omitted, `"unavailable"` reserved); 370 durable-state format records verdict accordingly | Before B 370 finalizes DB schema; before B 371 integrates verdict; before C 519 lands |
| **Retry cost/retry contract**                     | A (331 pricing) + B (373) + C (518 static stage) | Define retry count/cost cap; include static-stage failure (518) in retry policy; include adversary-stage retry (317)         | Before B 373 lands; before 331 pricing ladder publishes numbers                       |
| **Depth tier / stage-completion link**            | A (329) + B (371)                                | 329 tier mapping must reference 371 stage-completion criteria                                                                | Before A 329 implementation; before 331 pricing uses tier mapping                     |
| **Multi-platform / spec contract**                | A (311) + B (367)                                | 367 spec must include provider-extension hooks; 311 complies                                                                 | Before A 311 starts; after 367 contract finalized                                     |
| **Chunking / cascade strategy**                   | A (300) + B (368/369)                            | Maintain decision: chunk or cascade for large PRs; apply consistently                                                        | Before A 300 or B 368/369 implementation                                              |
| **Board sequence / dependency chain integration** | A (board reorder) + C (dependency chain)         | Add C cards (514–521) to board sequence at dependency points (T4 first, T1 after D1, T2 after T1, T3 after T2)               | Before any implementation starts; update board                                        |

---

## 11. Acceptance Criteria (Combined — Not Replacing Per-Ticket Criteria)

This plan does not replace per-ticket exit criteria (recorded on Kaneo board). These combined acceptance criteria confirm cross-thread alignment:

1. **D1 settled and mechanism implemented once** — 297 (A) and 516 (C) use the same `resolveDiffScope()`; no divergent implementations exist.
2. **C dependency chain completed before A Wave 1 spine builds** — T4 → T1 → T2 → T3 complete; A 298/301/316 start after mechanism settled.
3. **B 372 observable-entity design references A 301 identity + C 516/517 scope + C 514 artifacts + B 370 durable state** — design document shows all prerequisites referenced.
4. **B 371 Jev verdict contract references C 519 verdict format + A 316 evidence format** — contract document exists (`docs/agents/change-discipline.md` or `docs/runner.md` update).
5. **B 370 durable-state format includes verdict field, retry-state, and observable-entity references** — DB schema/test confirms.
6. **B 373 retry resilience includes cost/retry contract referencing A 331 pricing + C 518 static-stage failure + A 317 adversary-stage retry** — retry test covers all three.
7. **A 300 chunking / B 368 cascade strategy consistent** — user-facing documentation (`docs/runner.md`) states the large-PR strategy clearly.
8. **A 329 depth tiers reference B 371 stage-completion criteria** — tier mapping document shows link.
9. **A 311 provider registry complies with B 367 spec contract** — provider-extension hooks present.
10. **Board sequence reflects C dependency chain** — 514–521 appear in board order matching T4 → T1 → T2 → T3 sequence; not excluded from 183-card reorder.

---

## 12. File Index (Durable Planning Objects)

| File                                                          | What it is                                                                                               | References                                           |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `docs/plans/README.md`                                        | Planning format and index reference                                                                      | All plans                                            |
| `docs/plans/2026-10-14-boop-296-competitive-adoption-plan.md` | A — competitive adoption epic execution plan                                                             | BOOP-296, BOOP-331                                   |
| `docs/plans/2026-10-14-boop-298-wave-1-finding-fact-base.md`  | A — Wave 1 detailed plan                                                                                 | BOOP-298, 316, 301, 317, 310                         |
| Kaneo epic BOOP-367–375 (board)                               | B — workflow redesign design plan (drafted in `ses_ebb06928`; not landed in `docs/plans/`)               | BOOP-367–375                                         |
| Kaneo epic BOOP-514–521 (board)                               | C — retro pipeline fix tickets + dependency map (drafted in `ses_ebe58b63`; not landed in `docs/plans/`) | BOOP-514–521                                         |
| `docs/plans/2026-10-16-executive-plan-three-threads.md`       | Executive overview (this session's synthesis)                                                            | All three threads                                    |
| `docs/plans/2026-10-16-execution-plan-three-threads.md`       | This file — full execution plan                                                                          | All tickets, all threads, all overlaps/misalignments |

All files are durable planning objects in the repo (`docs/plans/`). They reference but do not replace Kaneo board tickets (`BOOP-296`, `BOOP-331`, `BOOP-297–330`, `BOOP-367–375`, `BOOP-514–521`). Exit criteria remain on the board.
