# BOOP-202: runners — setup manifest reader (`.boop/setup.yaml`)

## Goal

The runner reads `<repoDir>/.boop/setup.yaml` at Job start and
runs the declared setup steps before the review. Cached output
lives at `<repoDir>/.boop-cache/` on the PVC (BOOP-214 onward).
Re-runs hit the cache when the listed `cache_key_files` are
unchanged.

## Sub-tickets

- 202a: define the YAML schema in
  `apps/runner/src/lib/setup.ts`. Top-level keys: `version` (int,
  currently `1`), `setup` (array of
  `{name, run, depends_on, cache_key_files, timeout}`), `test`
  (same shape), `env` (key-value map exported to every step).
- 202b: implement the runner with cache invalidation on
  `cache_key_files` mtime + size. Cache key = hash of
  `cache_key_files` contents. Outputs go to
  `.boop-cache/<name>/<key>/`. A step is skipped when
  `<name>/<key>/.done` exists and is newer than every key file.
- 202c: surface the `test[]` entries to the LLM tool surface so
  the model can pick which to run with `run_command`. Emit a
  `<available-tests>` system message listing each test's name
  and the exact command.
- 202d: add `.boop/setup.yaml` to the `read_file` denylist in
  `apps/runner/src/lib/tools.ts`. The manifest itself must not
  be editable by a prompt-injected PR.

## Files

- `apps/runner/src/lib/setup.ts` (new)
- `apps/runner/src/lib/workflow.ts` (call `runSetup` after
  `cloneRepo` or `checkout`)
- `apps/runner/src/lib/tools.ts` (denylist edit)
- `apps/runner/src/lib/setup.test.ts` (new)
- `apps/runner/src/lib/setup.schema.json` (new; exported for
  docs site)

## Exit criterion

A repo with `.boop/setup.yaml` declaring
`pnpm install --frozen-lockfile` runs the install on the first
review, hits the cache on the second, and the cache invalidates
after the PR modifies `pnpm-lock.yaml`. The denylist test
confirms `read_file(.boop/setup.yaml)` returns a denial error.

## Depends on

- BOOP-201

## Stack slot

03.