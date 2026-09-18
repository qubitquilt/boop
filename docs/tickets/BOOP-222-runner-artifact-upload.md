# BOOP-222: runner — capture + upload artifacts per call

> **Landed with 2026 wave-review amendments** (see the four
> notes appended below — they document deliberate deviations
> from the letter of the sub-tickets where the running
> system's constraints made the literal shape worse).

## Goal

The runner captures the prompt and response of every LLM call,
the diff text, and the `run_command` invocations. Each
artifact lands in RustFS at end-of-call; the index is posted at
end-of-run.

## Sub-tickets

- 222a: add `apps/runner/src/lib/artifacts.ts`. The module
  exposes `recordPromptResponse(stage, prompt, response,
  tokenUsage)` and `recordToolInvocation(tool, args, exitCode,
  stdout, stderr)`. Each call:
  1. serializes the artifact to JSON,
  2. POSTs to `/api/runs/<jobName>/artifacts/presign`,
  3. PUTs the bytes to the returned URL,
  4. POSTs to `/api/runs/<jobName>/artifacts/index`.

  Auth: `BOOP_DASHBOARD_TOKEN` is the BOOP-213 per-Job HMAC
  token the receiver minted for this Job. It is the single
  shared secret between the runner and the receiver across
  every endpoint (telemetry, status, findings, artifacts).

- 222b: hook the SDK wrapper so every call captures
  prompt + response + token counts after the SDK returns.
  `apps/runner/src/lib/openrouter.ts` is a shim; the actual
  hook lands in `apps/runner/src/lib/openrouter/sdk.ts`'s
  `callOpenRouter` (after the SDK returns, before the
  wrapper hands the response back to the caller). Capture
  the `model` and the per-stage `temperature` so the
  artifact bundle is replayable.

- 222c: capture the diff text on first read. Store at
  `<artifactBase>/diff.json` once per run. Skip on subsequent
  reads of the same diff.

  Landed state (BOOP-222 completion): captured in the
  `git_diff` tool (tools.ts) on the first successful
  full-range read (the model's diff choke point). Fallback:
  at end-of-run, if no diff was captured (the model only
  requested per-path slices, or the run died early), the
  runner runs `git diff <range>` once, capped and
  time-bounded, and captures that — a run can no longer
  end without a diff artifact while RustFS is up. Skipped
  when the circuit-breaker is open, the repo dir is
  missing, or no range is resolvable.

- 222d: capture `run_command` invocations in
  `apps/runner/src/lib/tools.ts` as they happen. Append one
  record per call to
  `<artifactBase>/tool-invocations.jsonl` (name, args, exit
  code, stdout + stderr truncated to 64 KB each, truncated
  flag).

  Landed deviation (2026-09-18 review): one standalone
  artifact per invocation (filename `run_command.json`,
  64 KB truncation each on stdout/stderr) instead of a
  single JSONL append. The receiver presigns unique object
  keys per upload, so N invocations yield N distinct bundle
  entries (the dashboard lists them by sha256; no collision).
  Changing the wire to an append-shaped JSONL index is a
  receiver-format change left for a follow-up ticket.

- 222e: at end-of-run, post the artifact index. Add the call
  to `postRunnerTelemetryIfAny` in
  `apps/runner/src/index.ts`. The index is the artifact list
  with byte counts and sha256s.

  Landed state (BOOP-222 completion): the run keeps a ledger
  (kind, filename, bytes, sha256 — the sha256 recorded at
  uploadArtifact success time) of every artifact uploaded
  during the run. At end-of-run the runner flushes that
  ledger as ONE artifact bundle (`kind: "index"`,
  `artifact_index.json`) through the same presign → PUT →
  index path, so the dashboard's artifact list (BOOP-281d)
  can enumerate the run's bundle. The per-artifact /index
  POST from 222a stays (implicit index). The runner-side
  `postRunnerArtifactsIfAny(ctx, deps, state, ledger)` is
  called from `postRunnerTelemetryIfAny`'s three end-of-run
  sites via `postRunnerArtifactsEnd` (apps/runner/src/index.ts);
  it clears the ledger only after the bundle lands (a failed
  flush retries on the next call). The receiver's kind
  whitelist gained `index` (one line +
  internal/webhook/artifact_kind_test.go) so the bundle does
  not masquerade as telemetry.

- 222f: when artifact upload fails (network, presign expiry),
  record the failure in the runner's stderr log and continue.
  The review result still posts; artifacts are best-effort.
  This keeps a single RustFS outage from blocking reviews.
  The threshold for "is RustFS down?" is three consecutive
  presign failures within a single Job — above that, the
  runner sets a per-run circuit-breaker flag and skips
  subsequent presign calls (saving 5-10s per attempt on the
  happy-path retry). The flag clears on the next Job.

## Files

- `apps/runner/src/lib/artifacts.ts` (new)
- `apps/runner/src/lib/openrouter/sdk.ts` (the actual hook
  point — `openrouter.ts` is the shim)
- `apps/runner/src/lib/tools.ts` (capture run_command
  events)
- `apps/runner/src/lib/git.ts` (capture diff text)
- `apps/runner/src/index.ts` (post the index)
- `apps/runner/src/lib/artifacts.test.ts` (new)

## Landed deviations (accepted, from the 2026 wave review)

1. **Tool invocations arrive as one
   `tool_invocation` JSON artifact per call** (filename
   `<tool>-<ts>.json`) rather than one appended
   `tool-invocations.jsonl`. The receiver's object keys are
   `<jobName>/<kind>/<filename>`, and the presign endpoint
   PUTs whole objects — appending to one growing object
   would mean re-uploading the entire JSONL on every tool
   call. The dashboard list endpoint reads kind-filtered
   rows, so a one-object-per-call shape serves it
   identically; grep the `ArtifactsRuntime` ledger or the
   end-of-run `artifact-index.json` batch for the per-call
   list the JSONL would have provided.
2. **Truncation is layered.** `tools.ts` caps subprocess
   output at ~20 KB before the artifact envelope is built
   (`RUN_COMMAND_OUTPUT_CAP_BYTES`); the runtime then
   applies the ticket's 64 KB envelope cap. The 64 KB layer
   protects the *artifact* (a pathologically long single
   stream that survived the subprocess cap); the 20 KB
   layer bounds memory/retrievability. Both `*_truncated`
   flags travel in the envelope so a consumer can tell
   which layer fired.
3. **Prompt/response artifacts are unique per call**
   (`<stage>-<stamp>-prompt.json`): the receiver derives
   `<jobName>/<kind>/<filename>` keys, so repeated calls to
   the same stage (polisher iterations, retries) must not
   share a filename or each upload overwrites the previous.
4. **Truncated diffs are recorded with a `truncated` flag**
   rather than dropped: the 50 KB cap is what the model
   saw, so the capped bytes are the replayable truth.

## Exit criterion

A review produces an artifact bundle containing: prompt +
response for every LLM call (walkthrough, classify, each of 7
experts, narrate, STE polisher iterations), the diff text,
the tool-invocation records. The bundle lives in RustFS. The
`GET /api/runs/<jobName>/artifacts` dashboard endpoint lists
the bundle. Killing RustFS mid-review does not block the
review from completing; the missing artifacts show up in the
runner stderr. After three consecutive presign failures the
runner logs "RustFS circuit-breaker open, skipping artifacts
for this run" and the review posts without an artifact
bundle.

## Depends on

- BOOP-221

## Stack slot

14.
