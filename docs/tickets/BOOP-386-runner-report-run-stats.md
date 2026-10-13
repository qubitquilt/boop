# BOOP-386: runner — report codegraph + repo-size stats at end-of-run

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Collect, once, the analysis-condition numbers BOOP-385 persists:
repo size, file count, diff shape, and the codegraph index result
the workflow already computes. The runner computes all of it today
and lets it fall on the floor (`deps.log("clone", "repo cloned",
…)` at `workflow.ts:957`; `buildCodeGraphIndex` returns a typed
`CodeGraphIndexResult` that only feeds the briefing).

## Scope

### 1. Collection points (no new measurements invented)

- **Repo size + file count**: after the clone/fetch stage, one
  `git ls-files | wc -l` and a `du -sb` (or `du -sk` + ×1024) of the
  worktree. These are two cheap execs in a stage that already ran a
  full clone — not a background scan.
- **Diff shape**: `git diff --numstat base...head` parse (files /
  insertions / deletions). `captureRunnerDiff` already reads the
  full diff text (`artifacts.ts:150-171`); numstat is an add-on exec
  in the same stage, not a second diff computation.
- **Codegraph**: the `CodeGraphIndexResult` the workflow already
  holds — pass it out of the workflow state rather than re-running
  `codegraph status`. Map field names to the wire shape explicitly
  (`fileCount` → `codegraph_files`, …); no `any`, the repo is
  strict TS with `noUncheckedIndexedAccess`.

### 2. The POST

One `POST /api/runs/{id}/stats` at end-of-run, alongside
`postRunnerTelemetryIfAny` (`index.ts`), through the same
`BOOP_DASHBOARD_URL` / `BOOP_DASHBOARD_TOKEN` env contract
(`artifactCtxFromEnv`, `artifacts.ts:63-70`). Best-effort with the
same failure discipline as artifacts: log + continue, never block
the review's exit. No retry loop — the run row pre-exists, so a
failure is a lost measurement for one run, not a stuck state.

Env-independent: when `BOOP_DASHBOARD_URL` is unset (local review
CLI), skip silently — same guard the artifact path uses.

### 3. Config plumbing

`loadConfig` gains nothing if the POST rides the existing
dashboard ctx. Verify against the change-impact map: if a new env
var is required, it lands in `jobbuilder.go` **and** `loadConfig`
**and** its uses in the same commit (cross-surface contract,
`docs/agents/change-discipline.md`). Prefer zero new env vars.

## Non-goals

- No streaming/incremental stats mid-run. End-of-run only; the
  stages table already covers mid-run progress.
- No artifact, no file writes — this is one JSON POST.
- No change to the codegraph invocation itself (BOOP-357-361 own
  that).

## Acceptance

- A local run against a fake dashboard records one stats POST whose
  body parses against the BOOP-385 struct (shared fixture or
  mirrored zod schema, same pattern as the flags zod mirror).
- A run with codegraph disabled (`code_graph` flag off) reports
  `codegraph_initialized: false` and NULL graph fields — not zeros.
- `pnpm --filter boop-runner test` green; a test beside the module
  collects the numbers (`index.test.ts` covers the end-of-run path
  per the validation matrix).

## Effort

~150 lines: ~70 collection, ~40 POST, ~40 tests.

## Related

- BOOP-385 — the receiving endpoint and table
- BOOP-315 — the precedent for per-stage evidence capture
- BOOP-359 — where `CodeGraphIndexResult` originates
