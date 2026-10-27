# BoopPr Change Discipline

Make the smallest complete change and validate at the narrowest level
that covers the real risk.

This is the BoopPr adaptation of a general change-discipline skill.
The principles are unchanged; the surfaces, commands, and generated-file
rules are this repo's. See also [architecture.md](../architecture.md),
[development.md](../development.md),
[ticket-discipline.md](./ticket-discipline.md) (the planned-work
counterpart), and [apps/cli/AGENTS.md](../../apps/cli/AGENTS.md).

## Core principle

The smallest change that fully delivers the requested behavior, on the
surfaces that own it, validated by the check that would actually catch
the failure you are risking. And fast: speed is a budget the change
pays into, not defers — [speed-discipline.md](./speed-discipline.md).

The smallest change that fully delivers the requested behavior, on the
surfaces that own it, validated by the check that would actually catch
the failure you are risking.

## Before editing

1. Inspect the nearby implementation, its callers, and its tests before
   introducing a pattern. Boop's auth, webhook, and runner paths all
   have established shapes; match them.
2. Classify every applicable risk below.
3. Identify every affected consumer, runtime, persisted format, and
   generated file. This step is complete only when each risk has an
   owner and a required validation.

## The Boop surfaces

BoopPr is a pnpm/turbo monorepo with three runtimes and one shared
package pair. A change usually lands on one surface but can break
another through a contract.

| Surface                   | Stack            | Owns                                                                  | Validate with                                                                      |
| ------------------------- | ---------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `apps/receiver`           | Go 1.x, Postgres | Webhooks, tenant onboarding, session auth, `/api/*`, K8s Job creation | `make -C apps/receiver test`                                                       |
| `apps/runner`             | TypeScript, bun  | The per-PR review pipeline inside a Job                               | `make -C apps/runner test`                                                         |
| `apps/cli`                | Go, stdlib only  | The `boop` CLI binary                                                 | `make -C apps/cli test`                                                            |
| `apps/web-admin`          | Next.js          | Platform admin console (`admin.booppr.com`)                           | `pnpm --filter @boop/web-admin lint` + `typecheck` + `test`.                       |
| `apps/web-tenant`         | Next.js          | Tenant console (`app.booppr.com`)                                     | `pnpm --filter @boop/web-tenant lint` + `typecheck` + `test`                       |
| `apps/web-site`           | Next.js          | Marketing site (`booppr.com`, `www`)                                  | `pnpm --filter @boop/web-site typecheck`                                           |
| `packages/api-client`     | TypeScript       | Generated API types + typed fetchers                                  | regenerate + typecheck                                                             |
| `packages/ui`             | TypeScript       | Shared React primitives and `tokens.css`                              | workspace typecheck + affected builds                                              |
| `apps/k8s/**`, `chart/**` | Kustomize + Helm | Cluster manifests                                                     | `kubectl kustomize` / `helm template` + `docker build` for image-affecting changes |

Two more live outside this repo but are changed from here often:

- **`homelab-infra`** — ArgoCD Applications, ExternalSecrets, the
  `cloudflaretunnel-ingress.yaml` host map, the tinyauth and dex
  deployments. The BoopPr ArgoCD app pulls `apps/k8s/overlays/pugquilt`
  from this repo; the ExternalSecret for `boop-secrets` lives in the
  other one.
- **OpenBao** — `secret/dev-tools/boop`, synced into `boop-secrets` by
  External Secrets Operator on a 1-minute refresh.

### Cross-surface contracts

These break silently if you edit one side only.

| Contract               | Producer                                                                            | Consumers                                                                                    | Guard                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| OpenAPI schema         | `apps/api/openapi.yaml`                                                             | `packages/api-client/src/types.gen.ts`, `apps/receiver/internal/api/types.gen.go`            | `make -C apps/receiver api-drift`                                                         |
| Review skill catalog   | `apps/k8s/base/runner-config/skills/boop/review/*.md`                               | `apps/runner/src/lib/experts/skill_index.gen.ts`, `skillvolumes_gen.go`                      | CI test fails on index drift                                                              |
| Runner Job env         | `apps/receiver/internal/webhook/jobbuilder.go` (`reviewJobEnvVars`)                 | `apps/runner/src/lib/config.ts` (`loadConfig`), `apps/runner/src/index.ts`                   | runner config tests                                                                       |
| Review header format   | `apps/runner/src/review-header.ts`                                                  | `apps/receiver/internal/github/client.go`                                                    | mirrored unit tests                                                                       |
| Status checklist rows  | `apps/runner/src/lib/checklist.ts` + `checklistUpdatesForStage` (`lib/workflow.ts`) | the GitHub status comment; `docs/runner.md` / `docs/product.md`                              | runner checklist tests; docs                                                              |
| Session JWT secrets    | receiver `SessionManager`                                                           | `apps/web-*/src/middleware.ts` (verifies)                                                    | see "Secrets are contracts"                                                               |
| Web proxy rewrite      | `apps/web-*/next.config.mjs` (`/api/*`, `/auth/*`)                                  | receiver routes                                                                              | e2e                                                                                       |
| GitHub host resolution | `BOOP_GITHUB_BASE_URL` → `github.Endpoints` (`internal/github/endpoints.go`)        | `Manager` (App + installation calls), `auth.Config.GitHubEndpoints` (OAuth + org membership) | `internal/github/endpoints_test.go`; build every URL through `Endpoints`, never a literal |

`Endpoints` replaced four ad-hoc mechanisms — two mutable
package-level URL vars with exported `SetXForTest` accessors, a
swappable `*http.Client`, and hardcoded hosts inside the
go-github call sites. Two rules keep it from decaying back into
five: resolve it once at boot and pass it down (never re-read env
in a handler), and construct it in tests instead of mutating a
package global (which made tests unsafe to run in parallel). The
grep that proves the seam is intact:

```sh
grep -rnE 'ForTest|= "https://api\.github\.com|= "https://github\.com' \
  apps/receiver --include="*.go" | grep -v _test.go
```

Only `endpoints.go`'s `DefaultBase` may match. Anything else means
a URL literal crept back in.

`Endpoints` says _where_ traffic goes; it says nothing about
whether the answer is correct. It is not a mock-GitHub switch —
the `redirect_uri` match and the org-ownership admission rule
stay receiver logic, so pointing at a stub can never make those
pass. A third-party simulator that does not verify tokens or
permissions would be worse than no coverage here: it would let
those two regressions through while the suite stayed green.

A repo table already exists for some of this — see
[development.md](../development.md#common-dev-tasks) ("Common dev
tasks" → the where-things-change table). Keep it current when a change
moves a boundary.

## Risk classification

| Risk                           | BoopPr examples                                                                                   | Consequence                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Local implementation           | A private helper in one Go package, one runner step                                               | Preserve observable behavior; validate the owning package                          |
| Module contract                | An exported Go symbol, a runner `config.ts` field, an exported type in `packages/ui`              | Inspect consumers, update contract tests and `docs/runner.md` / `docs/receiver.md` |
| Cross-workspace contract       | `packages/api-client`, `packages/ui`, a Job env var, the review header                            | Trace every consumer; validate across surfaces                                     |
| Persisted or external behavior | A Postgres migration, a route shape, a GitHub App callback URL, webhook JSON, the OpenBao key set | Define compatibility, round-trip, failure, and conversion behavior                 |
| Platform/runtime behavior      | K8s manifests, Dockerfiles, the Cloudflare tunnel host map, ArgoCD sync                           | Render the manifests and build the image; static checks are not enough             |

Apply every category that matches. Do not escalate local work into
repo-wide ritual.

## Structural discipline

- Preserve behavior established by callers and tests unless the request
  replaces it. Keep the diff scoped to the complete requested behavior.
- Match the surrounding idiom. Boop's Go receiver uses interfaces for
  injectable collaborators (`githubOAuthAPI`, which since BOOP-87
  serves the admin flow as well as the tenant flow), an
  `http.HandlerFunc` middleware chain (`RequireSession` outermost), and
  sentinel errors (`store.ErrUnknownTenant`). Follow them.
- Keep the normal path flat. Reject invalid input early so the valid
  path reads top to bottom.
- Prefer explicit dependencies over hidden module coupling.
- Follow local types. Avoid `any`, blind casts, and guessed payload
  shapes — the repo is strict TypeScript with `noUncheckedIndexedAccess`.
- Require evidence before adding retries, caches, compatibility shims,
  or race handling. Security, data-loss, and concurrency invariants still
  need proactive design.
- Make partial failure, rollback, and cleanup explicit for destructive
  or multi-step work.

### Secrets are contracts, not locals

`BOOP_SESSION_JWT_SECRET` and `BOOP_ADMIN_SESSION_JWT_SECRET` sign
cookies that a different process verifies: the receiver mints, the
Next.js middleware verifies (`apps/web-admin/src/middleware.ts`,
`apps/web-tenant/src/middleware.ts`). `BOOP_JOB_TOKEN_SECRET` mints a
per-Job HMAC the runner echoes back.

- Never change a secret's _derivation_ without changing every verifier.
- Never unify the two session secrets. They are separate so rotating one
  does not log out the other surface (`docs/secrets.md`).
- A new secret needs a Deployment entry, an ExternalSecret entry, an
  OpenBao key, and a docs row — or it silently arrives empty and the
  feature 503s. This is the single most common BoopPr deployment failure.

### Auth and session invariants

- Session cookies are **host-only** by design. Do not add a `Domain=`
  without an explicit decision: a domain-wide cookie reaches `api.`,
  `hooks.`, and the marketing site, and one XSS on any subdomain
  exfiltrates every session.
- `SameSite=Lax` on OAuth _flow_ cookies (they must survive a top-level
  redirect from GitHub). `SameSite=Strict` on _session_ cookies.
  Flipping either breaks a real flow; the reason is in the code comment
  at `oauthStateCookieName`.
- State and CSRF comparisons use `subtle.ConstantTimeCompare`.
- The two admin and tenant auth surfaces authorize **independently**.
  Sharing identity (`SessionClaims.Subject` is the GitHub user id on
  both) is fine. Sharing authority is not: tenant checks
  `tenant_memberships`, admin checks `platform_admins` or org ownership.
- A route under `/api/admin/*` gets `RequireSession(RequirePlatformAdmin(...))`.
  The bare-route exception is tracked in
  [BOOP-75](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/nd0ex1hclw3ic05v3nnzrnrq).
- A PR merged into a branch that has not reached main is stranded. CI
  must detect it and fail with the branch name and the PR that must
  carry it
  ([BOOP-426](https://github.com/qubitquilt/boop/issues/661);
  [`.github/workflows/stranded-stack-guard.yaml`](../../.github/workflows/stranded-stack-guard.yaml)).

## Generated files

Four generators run in CI and fail the build on drift. Regenerate in
the same commit as the source change.

```sh
make -C apps/receiver api-gen      # openapi.yaml -> both types.gen files
make -C apps/receiver api-drift   # the CI check (regen + git diff)
cd apps/runner && bun scripts/gen-skill-index.ts   # skills dir -> index + volumes
cd apps/runner && bun scripts/gen-flag-keys.ts     # flags.ts -> receiver flagkeys_gen.go
```

Do not hand-edit `types.gen.ts`, `types.gen.go`,
`skill_index.gen.ts`, `skillvolumes_gen.go`, or `flagkeys_gen.go`.

## Validation matrix

| Change                                          | Minimum validation                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go receiver or CLI source                       | Targeted `go test -run` on the package touched while iterating — the receiver suite is ~10 min wall clock, so don't run it repeatedly (see [apps/receiver/README.md](../../apps/receiver/README.md) "Test"). Full `make -C apps/receiver test` (or `apps/cli`) before pushing. `make vet` is cheap; run it with the targeted tests. |
| Runner TypeScript                               | `make -C apps/runner test`. A new pipeline step needs a test beside the module, not only in `src/index.test.ts`.                                                                                                                                                                                                                    |
| Next.js app                                     | `pnpm --filter @boop/web-<app> lint`, plus that package's own `typecheck` and `test` where they exist. All three web apps have both scripts; `next build` is what typechecks them in CI.                                                                                                                                            |
| `packages/ui` or `packages/api-client`          | Workspace-wide `pnpm typecheck` + `pnpm lint`, plus the affected app builds. `packages/ui` also runs `bun test src` (the palette contrast contract) and `bun scripts/check-theme.ts` (the token drift check and the Tailwind source scan).                                                                                          |
| OpenAPI or generated types                      | `make -C apps/receiver api-drift`                                                                                                                                                                                                                                                                                                   |
| Skill catalog files                             | `bun scripts/gen-skill-index.ts` in `apps/runner`; the drift test covers the rest                                                                                                                                                                                                                                                   |
| Runner flag keys                                | `bun scripts/gen-flag-keys.ts` in `apps/runner`; the drift test covers the rest                                                                                                                                                                                                                                                     |
| Postgres migration                              | Forward migration + a test against the migrated schema. `migrations.go` is ordered; never edit a landed one.                                                                                                                                                                                                                        |
| Route shape or cookie contract                  | Touches the web proxy rewrite, the CLI, or `openapi.yaml`. Run e2e: `pnpm test:e2e`.                                                                                                                                                                                                                                                |
| Job env var                                     | `jobbuilder.go` **and** runner `loadConfig` **and** its uses, per the change-impact map                                                                                                                                                                                                                                             |
| K8s manifest                                    | `kubectl kustomize apps/k8s/overlays/pugquilt` renders. Image-affecting changes need `docker build`.                                                                                                                                                                                                                                |
| `packages/*` added, renamed, or removed         | Mirror it in the Dockerfile `deps` stage, then `docker build .` — CI does not build the image.                                                                                                                                                                                                                                      |
| Docs-only or isolated config                    | `pnpm format:docs:check` (prettier on `**/*.md`; CI gate `docs-format.yaml`). Narrow link and schema validation. Run no suite.                                                                                                                                                                                                      |
| Docs claim routes, env vars, or artifact fields | `.github/scripts/ci-docs-claims-guard.sh` (`.github/workflows/docs-claims-guard.yaml`). Fails the PR with the unmatched claim name.                                                                                                                                                                                                 |
| Third-party console (GitHub App, OAuth)         | Record the value in `docs/secrets.md` or `docs/operations.md`; it is not recoverable from the repo.                                                                                                                                                                                                                                 |

Use a generous timeout for the broad ones — the receiver's full
suite alone is ~10 minutes. Report exactly what ran and
what did not — a green report you did not earn is worse than a narrow
one you can defend.

There is no pre-commit gate in this repo. Run the focused check for the
files you touched before you commit, and `pnpm typecheck && pnpm lint`
before you push a TypeScript change.

### Cluster verification

For anything auth-, secret-, or route-related, the manifest renders are
not sufficient — the receiver reads env once at boot, so a new secret
needs a rollout:

```sh
kubectl get deploy boop-receiver -n dev-tools -o json \
  | jq -r '.spec.template.spec.containers[0].env[].name'
kubectl logs deploy/boop-receiver -n dev-tools --tail=200 | grep -i <feature>
```

The receiver logs a named line at boot for most features. If the log
line is absent, the feature did not boot, regardless of what the
manifest says.

## Test design

- Prefer observable contracts, state transitions, failure handling, and
  operation counts over internal call shapes.
- Test private helpers through public behavior when that captures the
  risk.
- For a behavior-preserving refactor, establish current behavior with a
  test _before_ changing structure.
- BoopPr's Go tests use a real Postgres (`internal/store` tests) and
  `httptest` for handlers, with recording fakes injected through the
  config interfaces. Follow that — do not introduce a mocking library.
- CodeceptJS (`e2e-codecept/`) covers the three web surfaces end to
  end. Add there when the risk is the assembled system, not a unit.

## Review prompts

- Is the new abstraction reused, or merely possible to be?
- Is the code in the package that owns the behavior?
- Does this touch a generated file, a persisted format, a route, or a
  cookie?
- Does it cross a surface boundary without updating the other side?
- Does a new secret land in all four places (Deployment,
  ExternalSecret, OpenBao, docs)?
- Can failure leave optimistic state, a stranded Job, or a half-minted
  session?

For partial or destructive flows, answer explicitly:

- What remains valid after the first failure?
- What is rolled back or cleaned up?
- What can be retried safely?
- What does the user observe?

For persisted data, add a migration only when existing rows need
conversion. Test downgrade compatibility only when an older version is a
concrete supported consumer.

## Completion standard

- Implement the behavior end to end, including rollback and cleanup.
- Run focused regression tests for the changed contract. If no test can
  cover it, say so explicitly rather than implying coverage.
- Preserve unrelated changes encountered in shared files.
- Re-read the owning docs and update them when the implementation
  changed their truth. `docs/receiver.md` and `docs/runner.md` are
  contract documents, not asides.
- Final simplification pass over your own diff, hardest after a rework
  or removal: every branch, condition, parameter, key, and helper the
  change made unreachable or single-valued is gone, along with
  speculative branches, shallow wrappers, and stale compatibility.
- Update `docs/development.md`'s change-impact map if you moved a
  boundary.
