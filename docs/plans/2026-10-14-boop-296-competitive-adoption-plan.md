# Execution plan — competitive adoption (BOOP-296)

> How to work the competitive-adoption backlog on the BOOP board:
> the selection of what to build (epic BOOP-296) is in
> [../competitive-landscape.md](../competitive-landscape.md); this
> page is the _order and grouping_ of the work.

Status: **draft plan.** Authored 2026-10-14 (UTC). It covers the
initial nineteen tickets (BOOP-297..315) and the fifteen added in the
second deep-dive pass (BOOP-316..330).

## Constraints that shape the order

- **One checkout, a live platform.** Every runner or receiver change
  lands on the running product (the `pugquilt` cluster). Measure,
  prefer feature flags, and keep batches revertible.
- **Shared surfaces, so not full parallel.** Several tickets touch the
  same files: `workflow.ts` (stages), `parser.ts` and
  `summary_reconcile.ts` (findings), the receiver store (ledger). One
  PR per batch avoids merge churn.
- **Finding identity is the spine.** Most memory and learning features
  key off a stable, evidence-backed finding. Build that first.
- **Product decisions gate Tier 3.** They are settled with the
  maintainer before code (root `AGENTS.md`); resolve them up front so
  they do not stall a wave.
- **One parallel track.** Two workstreams are safe in parallel only
  when they share no files; this plan allows exactly one.

## Wave 0 — decisions

Recorded 2026-10-14 on epic BOOP-296 (decision-log comment). No code yet.

- **Auto-fix interaction** — BOOP-304 opt-in, write-gated; `auto_fix`
  stays off by default. BOOP-321 yes (fix instruction blocks).
  BOOP-330 no HITL gate; parked.
- **Memory governance** — BOOP-324/BOOP-325/BOOP-326 yes, build the PR-history
  substrate; mined rules require human approval; learned data is
  per-tenant isolated and owner-controlled.
- **New surfaces and scope** — BOOP-311 GitHub-first, clean seams
  (refactor only, no new provider this horizon). BOOP-312 neutral
  status check, never approves or blocks. BOOP-313 SARIF only.
  BOOP-327 confirmed. BOOP-314, BOOP-315, and BOOP-328 parked or
  deferred this wave.
- **Depth + pricing** — BOOP-329 yes: auto-selected depth tied to the
  ladder. Pricing: proceed with the flat, no-seat, BYOK-unlimited plus
  bundled-allowance ladder (separate pricing epic; numbers
  re-validated against `/api/stats` before publishing).

**Tier 3 in scope:** 451, 452, 453, 464, 465, 466, 467, 469.
**Tier 3 parked:** 454, 455, 468, 470.

## Wave 1 — finding fact-base (serial, first)

The spine. Make findings evidence-backed and identity-persistent
before anything builds on them.

| Order | Ticket                                                             | Why now                                                                            |
| ----- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 1     | BOOP-298 snippet-anchored inline comments                          | The snippet is the substrate for the finding key (441) and the evidence pack (456) |
| 2     | BOOP-316 evidence-pack ground truth                                | Gives the validator real code, callers, and imports                                |
| 3     | BOOP-301 fail-closed checkpoint + location-independent finding key | Formalizes finding identity and re-review scope                                    |
| 4     | BOOP-317 adversary stage                                           | Consumes the evidence pack; complements the validator                              |
| 5     | BOOP-310 conservative review-filter framing                        | Sharpens the same validator path                                                   |

**Surfaces:** `apps/runner/src/lib/openrouter/parser.ts`,
`summary_reconcile.ts`, `github/markers.ts`, `prior_findings.ts`,
`validate.ts`, plus a new `evidence.ts` and `adversary.ts`.
**Validation:** runner `bun test` / `make -C apps/runner test`; a
live smoke review on a scratch PR; receiver tests if the fingerprint
shape moves.

## Wave 2 — re-review integrity

| Order | Ticket                                         | Why now                                                          |
| ----- | ---------------------------------------------- | ---------------------------------------------------------------- |
| 1     | BOOP-302 `range-diff` synthetic squash commits | Robust delta across rebases and squashes                         |
| 2     | BOOP-303 coalesce commits that arrive mid-run  | Closes the unreviewed-push gap                                   |
| 3     | BOOP-318 addressed-detection learning loop     | Needs the ledger (441) and re-review (442/443) to score outcomes |

**Surfaces:** `apps/runner/src/lib/git.ts`, the runner submit path,
`apps/receiver` webhook/jobbuilder, the findings lifecycle.
**Validation:** runner + receiver test suites; a re-push and a
mid-run-commit scenario; confirm delivery dedupe still holds.

## Wave 3 — input and context (the parallel track)

Independent of Waves 1–2; the safe second workstream.

| Order | Ticket                                                            | Why now                                        |
| ----- | ----------------------------------------------------------------- | ---------------------------------------------- |
| 1     | BOOP-297 deterministic file selection + preview + coverage footer | Biggest signal-to-noise and cost win           |
| 2     | BOOP-308 reading-coverage pre-flight nudge                        | Builds on selection; catches unread hunks      |
| 3     | BOOP-306 repo-context injection (`AGENTS.md`) + skills loader     | Per-repo tuning without a ConfigMap change     |
| 4     | BOOP-307 CI-artifact injection as untrusted data                  | Closes the "no CI results" gap; feeds auto-fix |
| 5     | BOOP-323 codegraph co-change context                              | Cheap cross-file signal                        |
| 6     | BOOP-327 verified context handoff                                 | Validate walkthrough pointers (decision-gated) |

**Surfaces:** selection pre-stage, prompt assembly, `walkthrough.ts`,
receiver artifact config.
**Validation:** runner tests; a preview dry-run; a large-PR smoke test
to confirm cost drops.

## Wave 4 — memory

| Order | Ticket                                 | Why now                                                    |
| ----- | -------------------------------------- | ---------------------------------------------------------- |
| 1     | BOOP-299 repo-level learnings document | The durable-knowledge layer; a new store table + stage     |
| 2     | BOOP-324 Rule Miner                    | Turns applied-fix history into rules (needs 458)           |
| 3     | BOOP-325 relevance provenance          | "Team accepted/rejected before" (needs a PR-history index) |
| 4     | BOOP-326 risk-area registry            | Records patch-of-merged-bug locations                      |

**Surfaces:** receiver store (new tables), a new runner stage, tenant
UI. **Validation:** receiver store tests; migration is additive; a
learning round-trips across two PRs.
**Note:** 464/465/466 are Tier 3 and decision-gated; 439 is Tier 1 and
can start once Wave 1 lands.

## Wave 5 — scale and depth

| Order | Ticket                                          | Why now                                             |
| ----- | ----------------------------------------------- | --------------------------------------------------- |
| 1     | BOOP-300 large-PR chunking + conservative merge | Handle PRs that currently overflow                  |
| 2     | BOOP-309 diff-size model routing                | Rides on chunking; cheap routing                    |
| 3     | BOOP-329 review-depth tiers                     | Maps depth onto the pricing ladder (decision-gated) |

**Surfaces:** dispatch, `classify.ts`, `agents_config.ts`, pricing.
**Validation:** runner tests; a large-PR review end to end; confirm
per-run cost via `/api/stats`.

## Wave 6 — rules, verification, and fixes

| Order | Ticket                                                | Why now                              |
| ----- | ----------------------------------------------------- | ------------------------------------ |
| 1     | BOOP-305 per-language rule layer + `boop rules check` | Deterministic language checklists    |
| 2     | BOOP-320 verification scripts (receipts)              | Confirm findings against the repo    |
| 3     | BOOP-319 obligations pass                             | Mechanical cross-location bug finder |
| 4     | BOOP-321 fix instruction blocks                       | Feeds the flagged auto-fixer         |
| 5     | BOOP-322 collision-safe untrusted delimiter           | Prompt-injection hardening           |

**Surfaces:** skill files, `validate.ts`, `tools.ts`, autofix stages,
`prompt_parts.ts`.
**Validation:** runner + CLI tests; confirm the sandbox still restricts
verification scripts.

## Wave 7 — new surfaces (decision-gated)

BOOP-311 (provider registry), BOOP-312 (status check), BOOP-313
(SARIF), BOOP-314 (query/scan), BOOP-315 (ticket compliance),
BOOP-328 (cross-repo), BOOP-330 (HITL gate). Each starts only after
its Wave 0 decision, and each gets its own PR and its own design note.

## Parallelism at a glance

```
Wave 0  decisions .......................... (blocks Wave 7, gates Tier 3)
Wave 1  finding fact-base  ─┐
Wave 2  re-review integrity ├─ Track A (sequential)
Wave 4  memory             ─┘
Wave 6  rules/verify/fix    ─┘
Wave 3  input & context  ──── Track B (parallel to A; shares no files)
Wave 5  scale & depth   ────── after A or B settles the pipeline
Wave 7  new surfaces    ────── per decision
```

**Rule:** Track B (Wave 3) is the only workstream safe to run beside
Track A. Everything else shares files (`workflow.ts`, the parser, the
store) with an earlier wave and must wait.

## Validation discipline

Use the change-discipline matrix (`docs/agents/change-discipline.md`).
Run only the checks a batch needs, and report exactly what ran:

```sh
pnpm typecheck && pnpm lint          # workspace TypeScript
pnpm test                             # workspace tests
make -C apps/runner test              # runner
make -C apps/receiver test && make -C apps/receiver vet   # receiver
make -C apps/receiver api-drift       # when the API surface moves
```

Static checks do not prove webhook, auth, or Job behavior. When a batch
touches the assembled system, say so rather than implying coverage.

## Rollout and risk

- Land each wave behind a feature flag where one exists (BOOP-44 D1),
  so a bad batch can be turned off without a revert.
- Runner changes affect live reviews; validate on a scratch PR before
  the wave merges.
- ArgoCD syncs config; inspect the cluster read-only.
- One PR per wave by default. A wave may split into stacked PRs when
  its tickets cross distinct surfaces; Wave 1 is #564 → #565 → #566.
  The wave's exit criteria go in the top PR.

## Sequencing summary

| Wave | Tickets                           | Track  | Gate                                  |
| ---- | --------------------------------- | ------ | ------------------------------------- |
| 0    | 444, 451–455, 464–470, pricing    | —      | none                                  |
| 1    | 438, 456, 441, 457, 450           | A      | none                                  |
| 2    | 442, 443, 458                     | A      | Wave 1 (441)                          |
| 3    | 437, 448, 446, 447, 463, 467      | B      | 467 decision-gated                    |
| 4    | 439, 464, 465, 466                | A      | 439 after Wave 1; rest decision-gated |
| 5    | 440, 449, 469                     | either | 469 decision-gated                    |
| 6    | 445, 460, 459, 461, 462           | A      | 461 after the auto-fix decision       |
| 7    | 451, 452, 453, 454, 455, 468, 470 | —      | per decision                          |

> The Track column names the execution thread, not a dependency gate.
> Wave 1 has no upstream gate; its gate is the Wave 1 plan's exit
> criteria. Wave 1's Kaneo tickets are 298, 316, 301, 317, and 310; the
> 438/456/441/457/450 labels above are the older board IDs for the same
> work.
