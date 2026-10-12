# BOOP-311: runner — agent SDK 0.11 upgrade + per-tool hardening

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded.


## Goal

Track the agent SDK upstream (0.9.0 → 0.11.x) and adopt the SDK's
per-tool `timeoutMs` / `maxConcurrency` as engine-side defense in
depth on top of the execFile caps.

## Background

- 0.10.0: `activeTools`, `/tool-set`, `/mcp` subpaths (no use case
  for us yet).
- 0.11.0: `streamReplay` bounded replay memory; **security fix** for
  an approval-gate bypass on the `allowFinalResponse` path plus
  unvalidated args reaching `requireApproval` predicates. We do
  not use approval gates today, so exposure is nil — the upgrade
  is about being current before we ever do.
- The client SDK (1.2.113 latest) releases daily with frequent
  breaking changes — keep exact pins, never float.
- `tool()` supports per-tool `timeoutMs` and `maxConcurrency`
  (verified in the installed 0.9.0 types).

## Scope

1. Bump `@openrouter/agent` to the latest 0.11.x; run the full
   suite + a `local-run` smoke against a real PR (the 0.9.0
   standalone-callModel binding crash was only caught by smoke —
   repeat that procedure, do not rely on unit tests alone).
2. Add `timeoutMs` (mirroring `RUN_COMMAND_TIMEOUT_MS` /
   `GIT_DIFF_TIMEOUT_MS`) and a modest `maxConcurrency` to the
   three tool defs in `tools.ts`.
3. Verify the `ModelResult` getter types used by `usage.ts` /
   `sdk.ts` (`getUsage`, `getReasoningStream`, `getToolCalls`)
   are unchanged in 0.11.x.

## Non-goals

- MCP tools, subagents, async tools, `activeTools` (no current
  use case).

## Acceptance

- Full test suite + smoke run green on 0.11.x; telemetry shapes
  unchanged; tool-call count parity on the smoke PR.

## Related

- 2026-09-09 OpenRouter SDK audit (version-currency finding).
