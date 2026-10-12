# BOOP-400: ci — drop the inert BUILDKIT_INLINE_CACHE build-arg

## Status

Landed (PR #387, `cc1503c`).


## Goal

Delete a build-arg that does nothing and five copies of a comment
that explains a mechanism that is not running.

## Background

Five workflows pass `BUILDKIT_INLINE_CACHE=1`:

```
build-receiver.yaml:132      build-web-site.yaml:96
build-runner.yaml:162        build-web-tenant.yaml:96
build-web-admin.yaml:96
```

Each is preceded by a comment making the same claim:

```yaml
# QUB-114: BUILDKIT_INLINE_CACHE=1 makes the `mode=max` cache
# export carry layer metadata so downstream `--cache-from` can
# reuse intermediate layers instead of only the final layer.
build-args: BUILDKIT_INLINE_CACHE=1
```

The build-arg is never declared or consumed. Grepping every
Dockerfile in the repo:

```
$ grep -rn "BUILDKIT_INLINE_CACHE" --include=Dockerfile .
(no matches)
```

The string appears only in workflow YAML. Nothing reads it.

### What the claim gets wrong

`BUILDKIT_INLINE_CACHE` is a **classic builder** mechanism. It
works with `docker build` plus `--cache-from type=registry`, where
the builder reads the inline cache metadata embedded in an image
manifest to reconstruct intermediate layers. For that to work the
Dockerfile must declare `ARG BUILDKIT_INLINE_CACHE=1` in the final
stage, so the classic builder knows to emit it.

This repo uses `docker/build-push-action` on buildx with:

```yaml
cache-to: type=gha,mode=max,scope=...
```

`mode=max` already exports the full layer graph with complete
metadata. It does not consult any build-arg. So the setting is
inert in two independent ways: nothing declares it, and the
exporter it was written for is not the exporter in use.

The `mode=max` half of the comment is therefore correct and
sufficient on its own. Only the `BUILDKIT_INLINE_CACHE=1` clause
is wrong.

### Why delete rather than fix

The obvious fix is to add `ARG BUILDKIT_INLINE_CACHE=1` to the
Dockerfiles. That would make the comment true and the build-arg
still inert, because `mode=max` already covers it. Adding an inert
declaration so that an inert comment reads correctly is worse than
deleting both: it puts a line in five Dockerfiles whose only
function is to explain a build-arg that nothing reads.

The honest version is that `mode=max` is what carries layer
metadata. That is worth stating in the comment, because the next
person to wonder whether intermediate layers survive a cache export
should be able to find the answer.

## Scope

1. Remove `BUILDKIT_INLINE_CACHE=1` from the `build-args:` block
   in `build-receiver.yaml`, `build-runner.yaml`,
   `build-web-admin.yaml`, `build-web-tenant.yaml` and
   `build-web-site.yaml`.
2. Rewrite the associated comments to state the actual mechanism:
   `cache-to type=gha,mode=max` is what exports intermediate layer
   metadata. Keep the QUB-114 attribution and the cache-scope
   reasoning, which are correct and worth keeping.
3. `build-runner.yaml` has other build-args in the same block
   (the toolchain and CodeGraph sha256 pins). Leave those
   untouched.

## Non-goals

- **No change to `cache-to` / `cache-from`.** The scope strategy,
  the export-only-on-push policy, and the `<image>-main` scoping
  are all correct and documented in QUB-114. Only the misleading
  sentence changes.
- **No move to `type=registry`.** That is BOOP-403 and it changes
  the backend, not this flag.
- **No Dockerfile changes.** Deliberately. See above.

## Acceptance

- `grep -rn BUILDKIT_INLINE_CACHE .` returns nothing.
- `build-runner`, `build-receiver` and one web build each produce a
  `cache-to` blob of equivalent size to before this change,
  confirming intermediate layers were already being exported.
- The surviving comment in each file names `mode=max` as the
  mechanism.

## Risk

None to the build. This removes a build-arg that no Dockerfile
declares, so BuildKit receives a key nothing reads, which is
already what happens today. The acceptance criterion checks the
export size rather than assuming, because the whole ticket is
about a comment being confidently wrong.

## Related

- QUB-114 — the change that introduced the build-arg and the
  cache-scope policy. The policy is right; the flag is not.
- BOOP-403 — replaces `type=gha` with a registry backend, which
  makes this flag's absence even less consequential.
- `docs/tickets/CI-AUDIT-2026-10-12.md` — records the grep.