# BOOP-324: runner — artifact diet: scoped snippets, one manifest, walkthrough pointer

## Goal

Cut the artifact's redundant bytes and file count: stop
materializing review-irrelevant diff snippets, collapse the two
manifests into one, and stop embedding the full walkthrough in
coverage.json when a pointer suffices.

## Background

The 2026-09-17 retro of higharc/canon#5 (run `059ba278`) weighed
the artifact: **129 files**, of which —

- 15 evaluation fixtures (`diff/snippets/fixtures/validation/
  clean-*.json`, `conflict-*.json`) and 24 ticket docs
  (`diff/snippets/docs/tickets/CAN-*.md`) — changed files the
  review never needs materialized as snippets;
- two manifests with the same `schema: boop-artifact/v1`:
  `manifest.json` (run/pr/totals) and `artifact.manifest.json`
  (file list) — different content, same claimed schema, no
  documented owner for either;
- `coverage.json` embedding the full ~2.5 KB walkthrough text that
  also lives in `streams/walkthrough/`, `raw-llm-output.txt`, and
  the narrate stream digest.

Duplication is not free: the bundle is what review-all ships,
scrapers index, and operators grep — every redundant copy is a
chance for the copies to disagree (the BOOP-319 totals skew is the
same class of failure).

## Scope

1. **Snippet scope** (`scripts/artifact-writer.ts`): skip snippet
   materialization for `fixtures/`, `testdata/`, `node_modules/`,
   lockfiles, generated files (`*.gen.*`, `*_gen.go`),
   `docs/tickets/`, and files > 64 KB. Cap total snippets at 80
   with a manifest note when truncated. Changed-path accounting
   (files-changed.json) stays complete — only the on-disk copies
   are scoped.
2. **One manifest**: `artifact.manifest.json` becomes the single
   manifest — run/pr/totals move into it (one `boop-artifact/v2`
   schema, additive: keep the old keys at top level). `manifest.json`
   is written for one release as a pointer (`{"moved_to":
   "artifact.manifest.json"}`), then deleted. review-all's
   readers switch in the same commit.
3. **coverage.json pointer**: keep `gaps` (real data), replace the
   full walkthrough text with `walkthrough_sha256` +
   `walkthrough_excerpt` (first 400 chars) — the full text stays
   in `raw-llm-output.txt` and the streams. Consumers that need
   the full text read the pointer's sources.

## Non-goals

- No change to what the review reads (the walkthrough and diff
  content still reach the model exactly as today — this is
  storage only).
- No compression/archival format changes.

## Acceptance

- Replay of the canon#5 diff: artifact file count drops from 129
  to ≤ 95; fixtures and ticket docs are absent from
  `diff/snippets/` but present in `files-changed.json`.
- Exactly one manifest carries run/pr/totals; the pointer file
  names it; review-all passes against the new layout.
- coverage.json carries the sha + excerpt; the sha matches the
  walkthrough text in raw-llm-output.txt.
