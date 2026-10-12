# BOOP-346: runner — offline harness + rubric for the retrospective analyzer

## Status

Landed with the retrospective wave (`f426c63`). The rubric exit criteria are recorded **unmeasured** in this file's acceptance-status section; BOOP-413 runs the gate, and the sampler ships disabled until it passes.


## Goal

Build the retrospective analyzer as a **pure function over an evidence packet**, and prove the rubric on data that already exists before any Postgres table, K8s Job, or sampler loop lands.

The analyzer is the product. The sampler is plumbing. If the observations are garbage, a perfect sampler just produces garbage faster and costs more doing it.

## Background

Boop already has the ingredients for a retrospective, but nobody has wired them together:

- **Artifacts** — per-call `prompt` / `response` / `diff` / `tool_invocation`, plus an end-of-run `artifact-index.json`, in RustFS with metadata rows in `artifacts`. In production the validator's actual verdicts and reasons live **only** here.
- **DB signals** — `runs`, `telemetry`, `lens_telemetry`, `findings`, `run_stages`, `reactions` (👎 joined to `findings.pk`), `review_feedback` (explicit 1–5 + `wrong|missed|noisy|outdated|other`).
- **Manual retros** — `docs/retros/` holds exactly one human-written file. ~15 tickets cite retros that are **not in the repo** ("the 2026-09-17 retro of the last ten review runs"). The process works by hand and does not survive contact with volume.
- **Eval tooling** — `audits/boop-to-summary.ts` is deterministic and converts `findings.json` into the Enforcer rescore shape. `audits/2026-09-09-enforcer-eval-mapping.md` §4 already lists product findings "extractable with no runs needed".

That last file's finding 4 is the sharpest statement of what a retrospective is for:

> Boop's `findings.json` has posted/rejected but nothing marks "review never completed" vs "clean" at the artifact level. Cheap to add.

And the 2026-08-31 retro's "What BoopPr got wrong" section describes exactly the class of defect a retrospective should catch systematically — the narrator failed, confidence dropped to `low` on findings that were valid and acted on. That conflation of model health with review substance is invisible in the data today.

This ticket builds the analyzer and validates it offline. No infra. The wiring lands in BOOP-347 → BOOP-355.

## Scope

### 1. `src/lib/retro/evidence.ts` — the evidence packet

One type, built from two sources, with the source split explicit:

```ts
export type RetroEvidence = {
  run: {
    id: string;
    tenantId: string;
    owner: string; repo: string; prNumber: number;
    headSha: string; reviewNumber: number;
    status: string; durationMs: number;
    startedAt: string; endedAt: string;
  };
  /** Postgres rows. Present in both modes. */
  findings: RetroFinding[];        // one entry per EMITTED finding, posted or rejected
  reactions: RetroReaction[];      // joined to findings.pk; [] offline
  feedback: RetroFeedback[];       // [] offline
  telemetry: RunTelemetry | null;  // narrate row
  lensTelemetry: LensTelemetry[];  // one per dispatched expert + "orchestrator"
  stages: StageRow[];
  /** RustFS objects. Present in both modes. */
  artifacts: RetroArtifact[];      // parsed prompt/response/diff/tool_invocation
  /** Only online (BOOP-352+). [] offline until that ticket lands. */
  priorFindings: RetroPriorFinding[];
};
```

`buildRetroEvidenceFromDb(rows)` and `buildRetroEvidenceFromBundle(dir)` both return this. **Every downstream pass takes `RetroEvidence` and nothing else** — no fs, no HTTP, no Postgres. That is what makes the offline harness and the Job share one code path instead of two implementations that drift.

### 2. `src/lib/retro/rubric.md` — the system prompt

Hand-written, read the way `ste-polisher.md` is read (`config.ts:120` pins the path, loaded via `readWithRetry`). Not a `review/` skill — it is not dispatchable and must not enter `skill_index.gen.ts`.

Defines:

- **The observation schema** — `subsystem`, `signature`, `severity`, `claim`, `evidence[]`, `suggested_change`.
- **The platform-only constraint**, stated first and repeated at the output contract: *every* suggestion is a change to Boop. The reviewed repository is evidence, never the subject. If the reviewed repo has a bug, the retro's job is to ask "what about Boop let this through or got this wrong" — not "fix this file".
- **The evidence rule** — every claim cites at least one artifact filename or DB row id. A claim that cannot be cited is not emitted.
- **The severity rubric** — what earns `high`. This is the anti-hallucination gate: a `high`-severity observation naming a code change requires ≥2 independent evidence pointers *or* one pointer plus a reproducible shape. One sampled run is an anecdote.

```ts
export type RetroSubsystem =
  | "kill_filter" | "validate" | "narrate" | "experts" | "classify"
  | "prompts" | "skills" | "artifacts" | "ste_lint" | "scheduling";

export type RetroObservation = {
  subsystem: RetroSubsystem;
  /** Stable slug. The aggregation key — see BOOP-356. */
  signature: string;
  severity: "low" | "medium" | "high";
  claim: string;
  evidence: string[];
  /** Phrased as a Boop change. Never a reviewed-repo change. */
  suggested_change: string;
};
```

`signature` is the compounding primitive: it is what `retro_themes` counts across retrospectives, and it is what makes "41 retros, 12 flagged `kill-filter.over-reject.no-anchor`" a statement rather than 41 anecdotes.

### 3. `src/lib/retro/analyze.ts` — three passes

```ts
export type RetroAnalysis = {
  verdicts: FindingVerdict[];
  observations: RetroObservation[];
  /** Free-form per-stage notes. Not aggregated. */
  notes: Record<string, string>;
};

export async function analyzeRun(
  evidence: RetroEvidence,
  deps: RetroDeps,
): Promise<RetroAnalysis>
```

| Pass | Question | Output |
|---|---|---|
| 1 · Verdict | Per emitted finding: true positive / false positive / wrong severity / missed-but-obvious? | `FindingVerdict[]` |
| 2 · Autopsy | Where did the pipeline degrade? | notes |
| 3 · Synthesis | What about Boop would have prevented this? | `RetroObservation[]` |

Pass 2 has a fixed checklist derived from the failure taxonomy the code already defines: validator fallback (`VALIDATOR_FALLBACK_REASON`), kill-filter deaths bucketed by reason, `dispatchedExperts` vs `failedExperts`, narrator failure, `classifierDegraded`, `steDriftCount`, `testGapClusters`, cost and duration against the peer baseline, artifact-upload gaps (a missing `prompt` artifact for a stage means the upload failed, not that the stage did not run).

Pass 3 runs **only on runs with enough signal** — ≥1 finding emitted. A clean review still gets passes 1–2, which is where "the pipeline degraded silently" lives.

Call shape is the cheap bounded analyzer already in the codebase (`validate.ts:180`): `callOpenRouter` with `stage: "retro:verdict" | "retro:autopsy" | "retro:synthesis"`, `reasoning: { effort: "low", exclude: true }`, no tools, no `system` beyond the rubric. `safeJsonParse` + `stripJsonFence` parse the reply.

### 4. `scripts/retro-offline.ts` — the harness

```
bun run retro:offline --repo higharc/product [--pr 23929] [--sha 10ffe7f4] [--json]
```

Walks `~/.boop/reviews/<org>-<repo>/<pr>/<sha>/output`, builds the packet, runs the analyzer, prints observations grouped by `subsystem` then `signature`, and prints total LLM cost. Read-only: touches nothing outside `--out` (default stdout).

This is also where the runner's `makeLogger` constraint shows up — `makeLogger(ctx)` requires `prOwner/prRepo/prNumber/prHeadSha`. The harness synthesizes a ctx from the bundle's own coordinates, which is exactly what makes the online Job's logging work unchanged later.

## Non-goals

- **No infra.** No migration, no sampler loop, no K8s Job, no receiver route. BOOP-347 → BOOP-355 own those.
- **No retro LLM calls in the review path.** The retro is a separate process; it is never a review stage. An inline retro would have no outcome data anyway (see the `T+72h` question) and would couple the review's fate to the retro's.
- **No tools.** `run_command` / `read_file` / `git_diff` are all scoped to the reviewed PR's repo (`tools.ts:381`). Handing them to the retro is precisely how you get "please fix the reviewed repo" observations. Evidence about the repo comes from the recorded `diff` artifact; every conclusion must be about Boop. Enforced in code, not just in the prompt.
- **No `experts` pool integration.** The retro is not dispatchable and does not appear in the 28-skill catalog.
- No new agent role in `agents_config.ts`. Model/temperature come from the `agents.experts.retrospective` bucket, which `applyInlineModelsDoc` (`agents_config.ts:682`) already routes for unknown stage names — zero code change, and `pickModel`'s closed `role` union stays closed.

## Acceptance

Run against `audits/boop-posted.summary.json` (159 KB, 15 PRs) and any `~/.boop/reviews/` bundles present:

- **≥80% of emitted observations cite ≥1 concrete pointer** — an artifact filename, a findings row id, or a telemetry field value.
- **Zero observations propose a change to the reviewed repo.** Checked mechanically: grep every `suggested_change` for a path under a non-Boop tree. This is the ticket's real exit gate.
- Observations group into ≤15 distinct `signature` values across the corpus — if every run produces unique signatures, `retro_themes` is dead on arrival and the rubric needs another pass.
- **Cost is measured and recorded in the ticket body.** Per-retro cost × the corpus size sets the sampler budget in BOOP-356, and a retro that costs more than the review it evaluates is not worth automating.
- Unit tests: `safeJsonParse` on a fenced reply, a prose-prefixed reply, and a truncated reply; evidence-packet builder against a fixture bundle; signature extraction rejects an observation with an empty `evidence[]`.

### Acceptance status (2026-10-09, at implementation time)

**The three empirical criteria are NOT measured.** The implementation
lands with unit tests, a working harness, and the acceptance checks
implemented as a runnable command — but nothing was scored against real
output, because the implementing environment had no
`OPENROUTER_API_KEY` and no `~/.boop/reviews/` corpus (the 15-PR
`audits/*.summary.json` files are the Enforcer rescore shape, not a review
bundle: no artifacts, no stages, no reactions).

What this means concretely:

| Criterion | Status |
|---|---|
| ≥80% evidence-backed | **unmeasured** — `scoreRubric` computes it, no corpus run |
| Zero scope violations | **unmeasured** — the checker is unit tested against fixtures |
| ≤15 distinct signatures | **unmeasured** — it is a corpus property; one bundle cannot decide it |
| Cost per retro | **unmeasured** — `$0.0000` is not a measurement |

To close the gate, on a machine with a key and bundles:

```sh
bun run retro:offline --repo higharc/product --out /tmp/obs.json
bun run retro:offline --rubric-only --out /tmp/obs.json   # exits non-zero on failure
```

The harness prints total USD cost and cost-per-observation; record them
above. **Until then the rubric is a hypothesis, and BOOP-347 → BOOP-356
should be read as built against an unvalidated analyzer.**

One consequence worth flagging: `scoreRubric`'s scope check is a
hard-coded path list, so it cannot know about a new top-level directory,
and a prose-scoped observation passes it. BOOP-356 says this outright and
tests it deliberately — do not let the passing score here be mistaken for
the platform-only constraint being enforced. The mechanism is the rubric
text.

## Effort

~450 lines including tests and the rubric. The rubric text is the expensive part and is expected to iterate.

## Related

- BOOP-347 — persist prior-findings + validator reason (the effectiveness metric this analyzer reads; absent it, passes 1–2 run and pass 3 loses its sharpest input)
- BOOP-351 — the retro Job that runs `analyzeRun` in-cluster
- BOOP-349 — `retro_themes`, which counts the `signature` this ticket defines
- BOOP-317 — fix-credit under-counts (line-anchored in-place edits fall outside the ±5 window). Land it before the retro reads the signal, or every retrospective over-reports "the author ignored Boop".
- `audits/2026-09-09-enforcer-eval-mapping.md` §4 — the product findings this feature automates
- `docs/retros/2026-08-31-pr221-7031b93.md` — "What BoopPr got wrong": the model-health-vs-substance conflation, invisible today