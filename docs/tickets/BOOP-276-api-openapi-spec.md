# BOOP-276: api — OpenAPI spec for the tenant + admin surface

## Status

Landed on the `wave-1-api-completion` branch (`16b1e32`, PR #245). Exit-criterion verification: not recorded.


## Goal

Authoritative OpenAPI 3.1 spec for every endpoint the UIs
call. The spec lives at `apps/api/openapi.yaml`. The Go
receiver generates a server stub from it (for type-checking);
the Next.js apps generate client types from it (for typed
fetchers).

## Sub-tickets

- 276a: write the spec. Every route from BOOP-273 through
  BOOP-275 plus the auth routes from BOOP-250 and the
  on-demand review trigger from BOOP-274c. Use `$ref`
  components for shared shapes (`Run`, `Tenant`, `Persona`,
  `Models`, `Budget`, `KpiBlock`, `TimeSeries`, `CostTable`,
  `AuditEvent`, `FeedbackEvent`, `TrackedPR`, `ArtifactMeta`).
- 276b: write a `make api-gen` Makefile target that runs
  `oapi-codegen` against the spec, producing
  `apps/receiver/internal/api/types.gen.go`. The CI pipeline
  runs it on every PR and fails the build if the generated
  code drifts from the spec.
- 276c: write the equivalent TypeScript target that produces
  `packages/api-client/src/types.gen.ts` and a typed fetcher.
  Same drift check.
- 276d: add `redocly lint` to CI. The spec must lint clean
  with zero errors before any endpoint is added.

## Files

- `apps/api/openapi.yaml` (new)
- `apps/receiver/internal/api/types.gen.go` (generated)
- `apps/receiver/Makefile` (add `api-gen` target)
- `packages/api-client/src/types.gen.ts` (generated)
- `packages/api-client/Makefile` (add `api-gen` target)
- `.github/workflows/ci.yaml` (add the drift + lint check)

## Exit criterion

`make api-gen` regenerates both targets without diff. The CI
build fails on a spec edit that breaks the generated code. The
spec passes `redocly lint` with zero errors.

## Depends on

- BOOP-273, BOOP-274, BOOP-275 (the routes exist)

## Stack slot

28.