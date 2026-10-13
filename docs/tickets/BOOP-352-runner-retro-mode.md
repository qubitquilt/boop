# BOOP-352: runner — `BOOP_RETRO_MODE=1` entry point

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-429 runs the gate) and the sampler ships disabled.


## Goal

Give the runner a third mode. Today `run()` (`src/index.ts:167`) has two: the review path, and `BOOP_INIT_MODE=1` (`index.ts:183`) which short-circuits every LLM stage to do a heavy clone into the tenant PVC.

A retrospective is a third mode: no clone, no repo tools, no GitHub, three bounded LLM calls over an evidence packet, one POST back.

## Background

The init mode is the precedent and it is a good one — `index.ts:171-182` explains why it shares the runner image rather than getting its own: *"The init mode shares the runner image so a toolchain bump (BOOP-203) rolls the init path along with the review path."* Same reasoning applies here, and it means no new image, no new build pipeline, no new digest to track through ArgoCD.

`BOOP_INIT_MODE` also establishes the shape of an alternate mode's contract: it returns `{} as State` with a comment saying the typed return is for review Jobs, and **a throw on failure is load-bearing** — K8s surfaces the failed Job in `kubectl get jobs`, and there is no row to update.

## Scope

### 1. `src/index.ts` — the mode branch

Placed immediately after the init-mode block, before `loadConfig` for the review path:

```ts
if (env.BOOP_RETRO_MODE === "1") {
  const ctx = loadConfig(env);
  const log = makeLogger(retroLoggerCtx(env));
  const cleanup = createCleanupRegistry({ errlog: log.errlog });
  await runRetroMode({ ctx, env, log: log.log, errlog: log.errlog, cleanup });
  return {} as State;
}
```

`retroLoggerCtx` builds a synthetic `Ctx`-shaped object from `BOOP_RETRO_OWNER` / `_REPO` / `_PR` / `_SHA`, which the sampler stamps on the Job from the reviewed run. `makeLogger` requires all four (`log.ts:22`), and supplying the **reviewed** PR's coordinates is not a fudge: it makes every retro log line greppable alongside the original review's lines, which is the first thing anyone will want when a retrospective surprises them.

Throw on failure, exactly as init mode does. `FinishRetrospective` with `status='failed'` and the error is BOOP-353's job.

### 2. `src/lib/retro/run.ts` — the mode body

```ts
export async function runRetroMode(deps: RetroRunDeps): Promise<void>
```

```
1. Validate BOOP_RETRO_RUN_ID is set. Throw if not.
2. POST /api/runs/{id}/status  { status: "running" }
3. evidence = await buildRetroEvidenceOnline(...)     // BOOP-353
4. if (!evidence.findings.length && !evidence.artifacts.length)
     → POST status "skipped", reason "no signal", return
5. analysis = await analyzeRun(evidence, deps)          // BOOP-346, unchanged
6. POST /api/runs/{id}/retrospective { ... }            // BOOP-353
7. POST /api/runs/{id}/status { status: "succeeded" }
```

Step 4 matters. A review that emitted nothing and captured no artifacts has nothing to autopsy, and an empty retrospective is noise in the rollup. Skip it explicitly rather than writing a zero-row success — the `skipped` status is already in BOOP-349's CHECK list for exactly this.

Every step is individually try/caught. A failed *evidence fetch* should skip, not fail — a retro whose target run has been pruned has nothing to say and should not turn the Job red. A failed *analysis* should fail — that is a real defect and `run_failed` stratum runs depend on the autopsy existing.

### 3. `src/lib/retro/fetch.ts` — the online evidence builder

The online sibling of BOOP-346's bundle reader, both producing the same `RetroEvidence`:

| Source | Endpoint |
|---|---|
| run row | `GET /api/runs/{id}` |
| findings | `GET /api/runs/{id}/findings` |
| reactions | `GET /api/runs/{id}/reactions` |
| feedback | `GET /api/runs/{id}/feedback` |
| prior findings | `GET /api/runs/{id}/prior_findings` (BOOP-347) |
| telemetry | `GET /api/runs/{id}/telemetry` + `/lens_telemetry` |
| artifact index | `GET /api/runs/{id}/artifacts/presign-get` → `artifact-index.json` |
| artifact bodies | same route, once per entry in the index |

`artifact-index.json` is uploaded as kind `telemetry` (`artifacts.ts:715`) and is the only index of what exists. **Read the index before fetching bodies** — a run with a broken artifact upload has gaps in its index, and guessing at filenames costs a round trip per miss.

Per the index's own contract, a failed upload **removes the entry from the index** (`artifacts.ts:635-638`), so a gap in the set is itself signal: a missing `prompt` artifact for a stage means the upload failed, not that the stage did not run. BOOP-346's autopsy pass reads that distinction, so `RetroArtifact` carries an explicit `missingStages[]` rather than leaving the analyzer to infer absence from a short list.

A three-failure circuit breaker is already in `ArtifactState` (`artifacts.ts:33`). Reuse the same threshold rather than adding a second one.

`evidence.notes` gets a `fetch_failures` entry for anything that failed, so a partial packet is visible to the analyzer instead of silently short.

### 4. `src/lib/retro/dashboard.ts` — the POST back

Modeled on the existing `postTelemetry` / `postFindings` helpers (`dashboard.ts:54`, `:168`). `X-BOOP-Runner-Token`, `stripJsonFence` + `safeJsonParse` for parsing replies, 202-tolerant (the run row may not be visible yet).

Wrap in try/catch like every other dashboard helper — a failed retro POST logs and does not fail the Job, because the analysis is already done and losing it to a 400 would be the worse outcome.

### 5. `src/lib/retro/rubric.md` mount

`config.ts:120` gains `RETRO_RUBRIC_FILE = "agents/retro.md"`. Loaded with `readWithRetry` (`openrouter/read.ts:21`) and passed as `system` to each of the three passes.

The mount plumbing is in BOOP-355. This ticket is the runner side.

## Non-goals

- **No tools.** Not `run_command`, not `read_file`, not `git_diff`. All three are scoped to the reviewed PR's repo (`tools.ts:381`). A retro with repo tools produces "please fix the reviewed repo" observations, which is the one class of output the whole feature excludes. Evidence about the repo comes from the recorded `diff` artifact.
- No re-analysis of the review pipeline. The retro reads what the run recorded; it does not re-run stages.
- No clone, no git, no GitHub token, no App private key. The Job does not mount them (BOOP-351).
- No change to the review path or the init path. The branch is additive and returns before `loadConfig` for reviews is reached.
- No new `agents_config.ts` role. Model and temperature come from the `agents.experts.retrospective` bucket, which `applyInlineModelsDoc` (`agents_config.ts:682`) already routes for unknown stage names.

## Acceptance

- `BOOP_RETRO_MODE=1` with a valid run runs the analyzer and POSTs a result.
- With `BOOP_RETRO_MODE` unset, behavior is byte-identical to before — the review path's tests are the regression gate.
- A run with zero findings and zero artifacts reports `skipped`, exits 0.
- A run whose row was pruned (404 on the first fetch) reports `skipped`, exits 0.
- A failed analysis reports `failed` with the error and exits non-zero.
- Every log line carries the reviewed PR's coordinates in the `pr` field.
- `artifact-index.json` is read once and its entries drive body fetches; a missing entry surfaces in `missingStages`.
- Three consecutive fetch failures trip the existing circuit breaker and the remaining fetches are skipped.
- No repo tool is constructed anywhere in `runRetroMode`.

## Effort

~250 lines including tests. Most of it is the fetch layer, which is unavoidably a pile of endpoint calls — the tests that matter are the partial-failure ones.

## Related

- BOOP-346 — `analyzeRun` and `RetroEvidence`, unchanged by this ticket
- BOOP-351 — the Job that sets `BOOP_RETRO_MODE=1`
- BOOP-347 / BOOP-348 — the two endpoints in the fetch table that do not exist yet
- BOOP-353 — the POST back