# BOOP-202: runners — setup manifest reader (`.boop/setup.yaml`) ✓ landed

## Status

Landed as `cf752df` (squashed into `d3afd81`). Review
fix-ups landed as `325a309` (F-3, F-4). See
`docs/retros/2026-08-31-pr221-7031b93.md`.

## Goal

The runner reads `<repoDir>/.boop/setup.yaml` at Job start
and runs the declared setup steps before the review. Cached
output lives at `<repoDir>/.boop-cache/` (BOOP-214 onward,
the PVC caches across Job restarts; pre-BOOP-214 the cache
lives on the throwaway clone and is rebuilt on every run).
Re-runs hit the cache when the listed `cache_key_files`
are unchanged.

## Sub-tickets

- 202a: define the YAML schema in
  `apps/runner/src/lib/setup.ts`. Top-level keys: `version`
  (int, currently `1`), `setup` (array of `{name, run,
  depends_on, cache_key_files, timeout}`), `test` (same
  shape), `env` (key-value map exported to every step).
- 202b: implement the runner with cache invalidation on
  `cache_key_files` mtime + size. Cache key = hash of
  `cache_key_files` contents. Outputs go to
  `.boop-cache/<name>/<key>/`. A step is skipped when
  `<name>/<key>/.done` exists and is newer than every key
  file.
- 202c: surface the `test[]` entries to the LLM tool surface
  so the model can pick which to run with `run_command`.
  Emit a `<available-tests>` system message listing each
  test's name and the exact command.
- 202d: add `.boop/setup.yaml` to the `read_file` denylist
  in `apps/runner/src/lib/tools.ts`. The manifest itself
  must not be editable by a prompt-injected PR.

## Files

- `apps/runner/src/lib/setup.ts` (new — `parseSetupYaml`,
  `loadSetupManifest`, `runSetup`, `runStepWithRetry`,
  EMPTY_MANIFEST sentinel)
- `apps/runner/src/lib/workflow.ts` (calls `runSetup` after
  clone + checkout)
- `apps/runner/src/lib/tools.ts` (READ_FILE_DENYLIST entry)
- `apps/runner/src/lib/openrouter/prompt.ts` (inlines
  `<available-tests>` when `ctx.availableTests` is set)
- `apps/runner/src/lib/setup.test.ts` (new — manifest
  parser + retry behaviour + setup runner)
- `apps/runner/src/index.test.ts` (fakeFs updated to return
  ENOENT for the manifest path so the integration tests
  pass)

## Exit criterion

A repo with `.boop/setup.yaml` declaring
`pnpm install --frozen-lockfile` runs the install on the
first review, hits the cache on the second, and the cache
invalidates after the PR modifies `pnpm-lock.yaml`. The
denylist test confirms `read_file(.boop/setup.yaml)`
returns a denial error.
✓ verified by the PR-221 review on the homelab tenant's
smoke run; the integration tests cover the empty manifest
path and the populated path.

## Follow-ups landed

- **F-3 fix.** `loadSetupManifest` returns
  `EMPTY_MANIFEST` only on `ENOENT`. Any other read error
  (permission denied, I/O failure) is logged and re-thrown
  so the caller can decide whether to retry or fail the
  Job. The integration-test `fakeFs` was updated to return
  real `ENOENT` for the manifest path so the boot state
  test still exercises `EMPTY_MANIFEST`. Verified by
  `setup.test.ts`:
  `"loadSetupManifest re-throws non-ENOENT read errors"`.
- **F-4 fix.** `runStepWithRetry` retries spawn-layer
  failures (EAGAIN, ECONNRESET, EPIPE) with a 3-attempt
  budget and 500ms→1s→2s backoff capped at 8s. Non-zero exit
  codes are treated as real setup failures (no retry) —
  the stage ran and produced an answer; only spawn-layer
  failures are transient. Default budget is documented in
  the manifest docs (TBD ticket: pin the budget + the
  backoff formula in `setup.ts:594` as the public contract).
  Verified by three `setup.test.ts` cases:
  `"retry-then-succeed"`, `"throw-after-budget"`,
  `"no-retry-on-nonzero-exit"`.

## Depends on

- BOOP-201

## Stack slot

03 (landed).