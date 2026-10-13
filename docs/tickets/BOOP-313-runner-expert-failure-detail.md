# BOOP-313: runner — robust per-expert-failure detail in the artifact

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded. Authored there as `333c35e`.


## Goal

Make the wrapped SDK error's full structured detail
(statusCode, contentType, body, raw, stack, durationMs) survive
into the on-disk artifact so an operator chasing a failed
expert can see the upstream provider's actual error string,
not just `"OpenRouter completion failed: Response failed"`.

## Background

From the 2026-09-09 higharc/canon#1 review audit. The run had
one failed expert (`unhandled-failures`) whose
`expert-failures.json` shipped with:

```json
{ "name": "unhandled-failures", "error": { "message": "OpenRouter completion failed: Response failed", "name": "Error" } }
```

The wrapped Error thrown by `wrapSdkError` in
`apps/runner/src/lib/openrouter/sdk.ts:526` carries the
structured detail — `statusCode`, `errorContentType`,
`errorBody`, `durationMs`, `raw`, `stackDetail` — but it's all
lost at the writer boundary because:

1. Error properties are non-enumerable by default, so a naive
   `JSON.stringify(err)` drops them.
2. `apps/runner/scripts/artifact-writer.ts:341-354` only reads
   `message` and `name`. Status code, body, headers, raw
   provider error string, stack, and call duration all disappear.

The high-value finding of that run
(`errhyg-migrate-dsn-leak-on-malformed-url`) was specifically
about a secret-leak path that the operator needs to spot in
the upstream error string. The current artifact would not have
given the operator enough to debug it.

## Scope

1. **Single source of truth.** Add `serializeExpertFailure(f)`
   to `apps/runner/src/lib/openrouter/sdk.ts` (next to
   `wrapSdkError`). It pulls every structured field off a
   thrown Error, JSON-safely, and returns a stable object:

   ```ts
   type SerializedExpertFailure = {
     schema: "boop-expert-failure/v1";
     name: string;
     error: {
       message: string;
       name: string;
       statusCode?: number;
       contentType?: string;
       body?: string;        // truncated to 2 KB
       durationMs?: number;
       raw?: string;          // full SDK JSON dump, truncated to 4 KB
       stackDetail?: string;  // top 5 frames
       retryAfterMs?: number; // from Retry-After header when present
     };
   };
   ```

   The helper handles three shapes: the wrapped SDK Error
   (has all fields), a plain Error (name + message only), and
   a non-Error throw (string-coerced).

2. **Extend `expert-failures.json`.** Add the new fields
   alongside the existing `{ message, name }`. Backward-
   compatible — adds optional fields, doesn't rename or
   remove. Same helper, used in both `experts.ts` (snapshot
   writes) and `artifact-writer.ts` (artifact writes).

3. **New file `expert-failures-detail.json`.** One entry per
   failed expert, full `SerializedExpertFailure` shape.
   Written alongside `expert-failures.json` only when
   `meta.expertFailures.length > 0`. The two-file split lets
   the dashboard keep the summary lightweight while
   exposing the full detail to operators who open the file.

4. **Update `artifact.manifest.json`.** The manifest schema
   stays `boop-artifact/v1` (the writer's contract is per-file
   presence, not version-gated). Add an `expertFailuresDetail`
   entry next to `expertFailures` when the file exists.

5. **Apply in two places.** The helper is one source of
   truth for the serialization shape:
   - `apps/runner/src/lib/experts.ts` — the in-progress
     snapshot writer (`writeDispatchSnapshot`) so a crashed
     mid-run snapshot carries the same shape as the final
     artifact. A retried run picks up where the prior left
     off.
   - `apps/runner/scripts/artifact-writer.ts` — the final
     artifact write.

   The narrate / classify / walkthrough / validator paths
   already log the full structured detail to `run.jsonl`
   via the `errlog` call in `sdk.ts:444-451` and surface
   `Review.parseError` + `telemetry.errorStatusCode` in the
   summary body. No additional wiring needed.

6. **Tests.**
   - `sdk.test.ts` (or a new `failure-detail.test.ts`): the
     helper round-trips a wrapped SDK Error into a JSON-safe
     object with every field populated, and gracefully
     degrades on a plain Error and a non-Error throw.
   - `artifact-writer.test.ts`: emits the new file when
     failures exist; omits when empty; the manifest entry
     appears only when the file exists; the existing
     `expert-failures.json` shape stays backward-compatible
     (additive fields only).
   - `experts.test.ts`: a failed expert's snapshot entry
     carries the structured shape, not just `message`.

## Non-goals

- No schema migration. `expert-failures.json` stays
  backward-compatible; the new file is additive.
- No change to the run-time failure path. The wrapped Error
  shape is unchanged; we only change what survives serialization.
- No retry-attempt count in the artifact (the SDK's retry
  engine bounds by elapsed time, not attempts — see
  BOOP-307).

## Acceptance

- A `400`-class failure shows `statusCode: 400`, the
  upstream provider's `body`, and a sample of `raw` on
  disk.
- A non-Error throw (e.g. `throw "boom"`) serializes to
  `{message: "boom", name: "Error"}` without throwing the
  helper itself.
- `expert-failures.json` keeps the existing schema for
  backward compat; new fields are additive.
- Manifest entry appears only when the file exists.

## Depends on

- none.
