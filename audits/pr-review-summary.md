# PR Review: dependabot bumps #248 and #250

**Date:** 2026-09-21
**Files reviewed:** 4 files (+10 -8 across both PRs)

---

## Executive Summary

PR #248 bumps `github.com/oapi-codegen/runtime` 1.1.1 → 1.7.0 in `apps/receiver`; PR #250
bumps `@types/node` 26.6.0 → 26.6.1 in `apps/runner`. Both are Dependabot PRs with green CI
(api-spec-drift + build). The receiver only consumes `runtime.JSONMerge`
(`apps/receiver/internal/api/types.gen.go:767,793`), which is unchanged across 1.1.1 → 1.7.0;
the release's new OpenAPI 3.1 union binding and the bind-path panic fix touch APIs the receiver
does not call. The new transitive dep `github.com/oapi-codegen/nullable` is inert. PR #250 is
a types-only patch bump. **Verdict: both approved and merged (squash) on 2026-09-21.**

---

## Priority Issue Table

| ID      | Tier         | File : Line                  | Summary                                                                                                                                                     | Decide           |
| ------- | ------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| RD-001  | 🟢 Optional  | `apps/runner/bun.lock:16`    | bun.lock manifest block lagged package.json until this cycle's refresh                                                                                      | Fixed in bump PR |
| OPS-001 | 🟡 Follow-up | `apps/runner/Dockerfile:105` | Runtime node is pinned 22.21.1 while `@types/node` is 26.x — types run ahead of the image runtime by design; bumping the ARG needs the bom.json/sha256 flow | Defer (ticket)   |

---

## Docker build accounting (verified locally)

- **receiver** (`golang:1.26-alpine` builder → distroless): `docker build` passes; extracted
  binary embeds `k8s.io/{api,apimachinery,client-go} v0.37.0`, minio-go v7.3.0, jwt v5.3.1.
  `oapi-codegen/runtime v1.7.0` is pinned in the image's go.mod/go.sum inputs; the package is
  pruned from the final binary because no linked code path reaches it (true locally too).
- **runner** (5-stage, bun install contract): `bun install --frozen-lockfile`, `bun x tsc`,
  `npm prune --production --ignore-scripts`, and `docker build --target build` all pass with
  the refreshed `bun.lock` / `package-lock.json` (both agree at `@types/node@26.6.2`).
- **cli**: stdlib-only module; `go.mod` has zero requires — nothing to account for.
- **api-client**: private package, no Dockerfile, not consumed by any image.

## What's Working Well

- The bun.lock + package-lock.json dual-contract in `apps/runner/Dockerfile:356` is documented
  and enforced by `--frozen-lockfile`, so lockfile drift fails the build loudly.
- Toolchain pins in the runner image use the verify-then-unpack pattern with per-arch sha256
  pins and fail the build on mismatch (BOOP-9).
