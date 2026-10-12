# BOOP-375: runner + store — structured summary artifact

## Status

Landed with the PR entity wave (PR #380; `3b4b6bf`). Exit-criterion verification: not recorded.


## Goal

Have each run emit a machine-readable summary that is persisted
per-PR **and fed back into the next run**, replacing a
local-filesystem path that production never takes.

## Background

Two separate problems, one artifact.

**The summary tab is meaningless.** `summary-tab.tsx` renders a
card titled *"The review lives on GitHub"* plus the narrate
artifact in a `<pre>` block. The narrate markdown *is* the review
output — but it is unstructured, untyped, and there is no
structured equivalent behind it.

**Prior summaries never reach a production run.** The narrate
stage reads `<prMetaDir>/narrative.md` via `readNarrative`
(`pr_narrative.ts:94-116`) and amends it when the head moves
(`workflow.ts:1163-1195`). But `ctx.prMetaDir` is unset in
production — `workflow.ts:262`: *"No-op when ctx.prMetaDir is
unset (production)"*, and `pr_narrative.ts:32`: *"Local-flow
only"*. So narrative reuse, the stored-classification carry
forward (`workflow.ts:1180-1182`), and the entire prior-summary
context loop run on a developer's laptop and nowhere else.

## Scope

1. **New artifact kind `summary`.** Three edits:
   - runner `uploadArtifact` (`lib/artifacts.ts`),
   - the receiver's `artifactKinds` map
     (`internal/webhook/artifacts.go:46-53`) — whose own comment
     says a new kind is "a one-line edit here and a one-line edit
     in the runner",
   - the OpenAPI `ArtifactKind` enum.

   **No migration.** `artifacts.kind` is unconstrained `TEXT`
   (v11, `migrations.go:1536-1547`).
2. **The runner emits `summary.json`** at the end of narrate,
   assembled from data the run already computed: verdict, lenses
   run / failed / skipped, findings by severity, files touched,
   coverage gaps, failed experts, PR classification.
3. **Receiver persists it.** On artifact index, parse
   `summary.json` and upsert `pr_summaries` (BOOP-371).
4. **The runner reads it back.** A new endpoint returns the
   latest `pr_summaries` row for a PR; the narrate stage consumes
   it as prior context. **This is the production replacement for
   `prMetaDir`** — note this in `docs/runner.md`, because the
   local path stays for local runs.
5. **UI fallback.** The summary tab renders the structured
   artifact when present and derived data (existing findings +
   telemetry) when not. Every run predating this ticket has no
   artifact, so the fallback is the common case for a while, not
   an edge case.

## Non-goals

- **No LLM-generated summary field.** The artifact is assembled
  from what the run already computed; adding a generation step
  would be a new cost and a new failure mode.
- No removal of the GitHub thread as the canonical copy. The
  artifact mirrors it; it does not replace it.
- No removal of `prMetaDir`. Local runs keep working as they do.

## Acceptance

- A run produces an indexed `summary.json` artifact and a
  `pr_summaries` row.
- The next review of the same PR reads that row and logs it as
  prior context.
- A run with no summary artifact renders the derived fallback
  without error.
- `pnpm --filter boop-runner test`, `make -C apps/receiver test`,
  and `make -C apps/receiver api-drift` green.

## Related

- BOOP-371 — `pr_summaries` is created there.
- BOOP-382 — renders the artifact.
- BOOP-221 / BOOP-222 — the artifact presign and upload paths.
- BOOP-333 — pre-post summary lint; check for overlap on what
  "summary" means before landing both.