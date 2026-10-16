# BOOP-33: the OpenAPI spec + codegen pipeline.

## The spec

`apps/api/openapi.yaml` is the authoritative OpenAPI 3.1
description of every endpoint the admin + tenant UIs call:

- the auth routes from BOOP-24 (`/auth/*`, `/api/me`,
  `/api/me/tenants` — including the BOOP-78 live
  membership semantics),
- every route from BOOP-30 (tenant config) through
  BOOP-31 (runs / PRs / feedback / reports / audit /
  KPIs / artifacts / the on-demand review trigger),
- every BOOP-32 admin route (metrics KPI block, series,
  by-tenant, audit, billing, tenant list, config
  override, pause / resume, repos provisioning).

Conventions encoded in the spec:

- Response shapes mirror the handlers' structs
  field-for-field (the Go json tags).
- 400/422 bodies are the `{field, message}` shape the
  tenant-config API established (BOOP-76 extended this
  to the tenant runs list).
- Auth is the `boop_session` cookie (BOOP-24); the
  `/auth/*` entry points declare `security: []`.
- The spec lints clean with `redocly lint` (BOOP-33):
  `apps/api/redocly.yaml` requires operationIds, security
  declarations, 2xx + 4xx responses, and forbids unused
  component schemas.

## Codegen

Two targets, both pinned:

| Target          | Generator                                                                 | Output                                    |
| --------------- | ------------------------------------------------------------------------- | ----------------------------------------- |
| Go server types | `oapi-codegen v2.4.1` (`apps/receiver/oapi-codegen.yaml`, `make api-gen`) | `apps/receiver/internal/api/types.gen.go` |
| TS client types | `openapi-typescript` (pinned via `packages/api-client/bun.lock`)          | `packages/api-client/src/types.gen.ts`    |

Accepted risk (recorded in `oapi-codegen.yaml`): oapi-codegen
v2 warns that 3.1 is unsupported and models it as 3.0; the spec
stays 3.1 (redocly + openapi-typescript target it) and the
defense is the drift CI + the handler-shape tests, which run real
structs against the wire so a silent degradation fails a test.
Every component schema is plain-object on purpose — no 3.1-only
constructs. Revisit when oapi-codegen ships 3.1 (issue #373).

`packages/api-client/src/client.ts` is the hand-written
typed fetcher the UIs consume — thin dispatch wrappers
whose return types narrow off `components["schemas"]`.
`client.test.ts` pins the happy-path decode, the 401/422
error surfaces, and the `{doc, override_reason}` envelope
the admin config override PATCH posts.

Both generated files are **never hand-edited** — a spec
edit regenerates them (`make api-gen`) and the output
must be committed in the same change.

## Drift + lint CI

`.github/workflows/api-drift.yaml` runs on every PR:

1. `make api-gen` in `apps/receiver`, then
   `git diff --exit-code` on `internal/api/types.gen.go`.
2. `make api-gen` in `packages/api-client`, then
   `git diff --exit-code` on `src/types.gen.ts`.
3. `redocly lint` (`make lint`) — the spec must lint with
   zero errors (BOOP-33).

Locally the same gates are `make api-drift` in each
directory and `make lint` in `packages/api-client`.

## Adding an endpoint

1. Land the Go handler + route in `cmd/receiver/main.go`
   (composed behind the RBAC middlewares in main.go).
2. Add the path + operation + response schema to
   `apps/api/openapi.yaml` (`$ref` a component for shared
   shapes: Run, Tenant, Persona, AuditEvent, ...).
3. `make api-gen` in both targets; `make lint` must pass
   with zero errors.
4. CI fails the build if either generated file did not
   travel with the spec edit.
