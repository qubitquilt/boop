# BOOP-399: ci — run workspace lint, typecheck and unit tests

## Status

Landed (PR #388, `10408da`). Verified 2026-10-12 evening (BOOP-418):

- **Deliberately-broken-lint verification ✓** — PR #405 (branch
  deleted after capture): one conditional hook call in web-tenant
  fails the `checks` job in **1m13s**, and the failure message names
  file and rule (`src/app/page.tsx 9:21 Error: … 
  react-hooks/rules-of-hooks`); local lint reproduces identically.
  The `build` job skipped behind the failed check. (A `debugger;`
  probe first showed web-tenant lint treats `no-debugger` as a
  warning, not an error — worth knowing when writing negative tests.)
- **`checks` duration 1m13s** on its first run (< 2 min target ✓;
  "warm" is approximate — the store cache was populated by the same
  PR's earlier failed-then-fixed runs).
- **Required status check: blocked at the plan level.** The repo is
  private on a free plan; `GET /branches/main/protection` returns
  403 "Upgrade to GitHub Pro or make this repository public to
  enable this feature." This is not a settings chore — it needs
  either a paid plan, a public repo, or a documented decision to
  leave the gate advisory. Until then the second acceptance item
  ("shows `checks` as required on the PR") cannot be executed.
- The other acceptance items (failing unit test in `api-client`,
  `turbo run typecheck --dry=json` listing web-admin) are verifiable
  the same way a web PR verifies them; not yet run.


## Goal

Make `pnpm lint`, `pnpm typecheck` and `pnpm test` actually run in
CI. Today they do not, so the unit tests in this repository have
never run in CI.

## Background

Grepping every workflow for these steps returns nothing:

```
$ grep -rn "typecheck\|pnpm lint\|pnpm test\|run lint" .github/workflows/
.github/workflows/e2e.yaml:119:        run: pnpm test:e2e
.github/workflows/build-runner.yaml:78:  run: bun run typecheck
```

The only `typecheck` in CI is `bun run typecheck` inside
`apps/runner`. Nothing in CI runs the workspace scripts that
`AGENTS.md` names as the validation gate:

```
pnpm typecheck && pnpm lint          # workspace TypeScript
pnpm test                             # workspace tests
```

The tests that consequently never execute:

| file | script |
|---|---|
| `apps/web-admin/src/lib/admin-api.test.ts` | `bun test src/lib` |
| `apps/web-tenant/src/lib/setup-manifest.test.ts` | `bun test src/lib` |
| `packages/api-client/src/*.test.ts` | `bun test src/*.test.ts` |
| `packages/ui` | `test` is `echo no tests yet` |

`web-site` has no test script at all, which is consistent and
needs no change.

### Why this is a correctness ticket, not a speed ticket

It is tempting to file this under CI latency because it adds a job.
It is not. A broken unit test currently reaches `main`, and the
only automated signal is Playwright e2e, which covers three
surfaces' user-facing paths and nothing below them.

The speed argument is a side benefit and it is real: a lint failure
surfaced by a dedicated job costs about ten seconds, whereas today
the same failure surfaces as a Next.js build failing deep inside
BuildKit after a 97-second builder round trip, with the message
buried in buildkit output rather than in the job log.

### `web-admin` has no `typecheck` script

`web-tenant` and `web-site` both declare:

```json
"typecheck": "tsc --noEmit"
```

`apps/web-admin/package.json` does not, so `turbo run typecheck`
silently skips it. Since `turbo.json` declares
`"typecheck": { "dependsOn": ["^typecheck"] }`, the omission is
invisible: the task succeeds by not existing.

### What `next build` already covers

`next build` typechecks. So a separate `pnpm typecheck` duplicates
work the image build does. That duplication is deliberate and
worth keeping, for two reasons: it fails in about ten seconds
instead of after a full image build, and it covers
`packages/ui` and `packages/api-client` on their own rather than
only as transpiled dependencies of an app.

## Scope

1. Add a `"typecheck": "tsc --noEmit"` script to
   `apps/web-admin/package.json` so the turbo task is not silently
   skipped.
2. Add a workspace check job that runs before the image builds:

   ```yaml
   checks:
     runs-on: boop-runner-set
     timeout-minutes: 10
     steps:
       - uses: actions/checkout@... # v7.0.1
       - uses: actions/setup-node@... # v4
         with:
           node-version: 22
       - run: corepack enable
       - name: Install dependencies
         run: pnpm install --frozen-lockfile
       - run: pnpm lint
       - run: pnpm typecheck
       - run: pnpm test
   ```

   Gate the three image-build workflows (`build-web-admin`,
   `build-web-tenant`, `build-web-site`) on it with
   `needs: checks`.

3. Extend the `paths:` filters on those three workflows to include
   the paths the new job actually reads, so a change that can fail
   lint triggers the job that runs lint. That means adding
   `packages/**` and the root `*.json` / `*.yaml` files that are
   already partly listed, plus `turbo.json` and `eslint` config.
   Getting this wrong is the same mistake the repo already fixed
   once: BOOP-339's ticket records that `paths-ignore` "fired on
   anything the repo contains that is not receiver / runner / k8s /
   docs", so an under-scoped filter silently skips the check it was
   added to run.

## Non-goals

- **No new tests.** Closing existing coverage gaps is BOOP-327's
  territory. This ticket only makes the tests that exist run.
- **No change to the e2e suite.** It stays as it is; this is a
  fast inner gate, not a replacement.
- **No runner migration.** The new job runs on the self-hosted
  set, which is correct: it needs no service container, and after
  BOOP-396 the queue is not a problem.
- **No `packages/ui` test target.** `echo no tests yet` stays.
  Creating a placeholder that passes trivially is worse than an
  honest no-op.

## Acceptance

- A deliberately broken lint rule on a web PR fails the `checks`
  job, and the failure message names the file and rule rather than
  appearing inside BuildKit output.
- A deliberately failing unit test in `packages/api-client` fails
  CI.
- `turbo run typecheck --dry=json` lists `web-admin` as a task
  that actually runs, not one that is absent.
- The three web workflows show `checks` as a required status
  check on the PR.
- `checks` completes in under 2 minutes warm, against a warm-cache
  `build-web-admin` job that takes 97 seconds before the job
  starts doing any work.

## Risk

Low, with one real failure mode.

The risk is a false green: if the `paths:` filters are narrower
than what `pnpm lint` reads, the job does not trigger on the
change that breaks lint. The acceptance criterion is written to
make that visible by testing a deliberately broken rule rather
than trusting the filter.

The second risk is flakiness in a new gate. If `pnpm lint` is
currently noisy on `main`, adding it to CI turns that noise into
red builds and the natural response will be to delete the job. Fix
the lint debt in the same change if it is small; if it is not,
land the job with the known failures explicitly baselined rather
than deleting the gate.

## Related

- `docs/tickets/CI-AUDIT-2026-10-12.md` — the grep and the
  coverage table.
- BOOP-327 — sibling tests for the runner prompt modules; the same
  argument, on the Go-free side of the repo.
- BOOP-406 — the Turborepo remote cache. This ticket is what makes
  that one worth doing.