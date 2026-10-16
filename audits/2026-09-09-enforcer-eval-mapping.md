# Boop → Enforcer ledger eval: baseline numbers, fixture mapping, and the overlap blocker

Date: 2026-09-09. Sources: #23524 scorecard comments (ids 5401283975, 5430333190, 5432052602,
5441176285, 5456168117, 5456319036, 5547035355), `task/enforcer-compare` files
(`ledger-score.ts`, `review-rescore.ts`, `run-33797759998.summary.json`, `ledger/pr-23514.json`),
Boop run `~/.boop/reviews/higharc-product/23898/8c9e57a.../output/`.

## 1. Baseline to beat (final validation, run 33797759998 + rescore 33923214716, 23-defect ledger, repeats=3)

| arm                           | broken      | all defects | FP/pass | precision | sev-weighted | cost/15 PRs | wall   |
| ----------------------------- | ----------- | ----------- | ------- | --------- | ------------ | ----------- | ------ |
| `current` (sonnet-5, no pack) | 0.3/8 (4%)  | 2/23 (9%)   | 1.7     | 56%       | 7% [4–10%]   | $12.15      | 13 min |
| `facts+smells` (merge shape)  | 1.7/8 (21%) | 5/23 (22%)  | 1.3     | 81%       | 22% [20–24%] | $14.01      | 13 min |

Single-pass noise: ~±1 finding/tier (from 9 calibration passes of `current`). Two 3/3-stable
catches for the winner: `pdf-hard-fail-flip`, `elevation-marker-no-baseline`.

## 2. Harness mechanics (what scoring actually does)

- Unit of scoring: `Finding = { file, line, claim }` — that is ALL the matcher sees.
  `locusMatch` = repo-relative same-path gate (segment-suffix tolerated, no line window, honors
  `locus.altFiles`). Then opus-5 `claimJudge(finding.claim, ledger.claim|whyBenign)` decides
  same-issue. Severity comes from the LEDGER, not the reviewer.
- Input for offline rescoring: a `summary.json` with
  `{repeats, baselineLabel, results:[{cfg:{label}, model, passes:[{runCards:[{card:Scorecard,
timeSec?, usage?, costUsd?}]}]}]}`. The rescorer reconstructs findings from each card's
  `defectHits + trapHits + nearMiss + netNew`. To inject foreign findings (Boop's), put every
  finding in `netNew` of a per-PR card with `totalBySeverity/caughtBySeverity/...` zeroed —
  `scoreEntry` re-derives everything from the findings; only `pr` and the finding list matter.
- Cost of an offline rescore: judge calls only (~$1/run per the script's own comment).
  Env: `ANTHROPIC_API_KEY`. Command:
  `yarn tsx .github/enforcer/analyzer/review-rescore.ts <summary.json> --out rescore.md`
  (also emits `rescore.summary.json` for `review-amalgamate`).

### Boop findings.json → Finding mapping

Boop: `output/findings.json` = `{posted: [...], rejected: [...]}`; each item
`{id, expert, severity, title, body, path, line}`. Mapping per item:

```jsonc
{ "file": item.path, "line": item.line, "claim": item.title + "\n\n" + item.body }
```

- `expert`/`severity`/`id` are dropped by the matcher (harmless; keep in an envelope for auditing).
- `rejected` items (e.g. the silent-fallbacks "verified non-issues" card): EXCLUDE from the
  headline score — Enforcer arms score what they post. But scoring `posted` vs `posted+rejected`
  is a free Boop-specific experiment: it prices Boop's own rejection gate in trap-FPs and recall.
- One card per PR per repeat; `repeats: 3` means 3 Boop runs per PR for honest error bars.

## 3. Blocker: zero PR overlap — stored-run rescore is impossible

Ledger PRs (15): 20834 21644 21824 21859 23080 23104 23244 23294 23401 23477 23492 23506 23514
23520 23586. Boop's 20 stored runs: 23421 23646 23689 23691 23728 23730 23736 23772 23847 23898
23921 23960 23963 23964 23965 23969 23976 23997 24003 24126. Intersection: **∅**.

The handoff's "zero-cost scoring, no reruns needed" path is dead. Revised path:

1. Run Boop fresh on the 15 ledger PRs:
   `cd apps/runner && OPENROUTER_API_KEY=... bun run review higharc/product#<N>`
   (resolved: no boop binary exists; this is the CLI). ~15 × 20 min wall clock; ~$2.70–6 total.
   Independent runs; can go in parallel shells.
2. `repeats: 3` on at least a few PRs before claiming any delta (±1 finding/tier noise).
3. Convert each `output/findings.json` → summary.json card (script `audits/boop-to-summary.ts`,
   TODO) and offline-rescore.
4. Score Boop both ways (`boop-posted`, `boop-posted+rejected`).

### Risks for fresh runs

- **diffDigest drift**: several ledger entries pin interim headShas (e.g. pr-23514 pins the
  pre-fix `5d3c3a3`, not the merge head). Boop reviews the PR's current diff; the scorer
  recomputes and flags digest mismatch. Expect some entries to score under a drifted diff —
  record the flags, do not silently drop them.
- Boop's reviewer never sees the ledger — that's the point (absolute scoring, no A/B).

## 4. Product findings for BoopPr already extractable (no runs needed)

From the eval's settled conclusions, ranked by expected severity-weighted impact:

1. **Repeatability > volume.** The winning Enforcer config's edge is stability (dead-constant
   FP/pass, 3/3-stable catches). BoopPr has no repeats/stability instrumentation — add a
   repeat-run mode + per-finding stability to telemetry before tuning prompts.
2. **Kill-filters with testable predicates.** "Flag only if you can name the surface that no
   longer hears the error" removed a 2/3 FP. Boop has `kill-filter.json` — audit whether its
   rules are claimable predicates or vibes.
3. **Coverage facts must convert to findings.** A verified coverage gap that the reviewer
   nit-killed cost the Enforcer 2/3 of a real catch. Boop's `test-gap-taxonomy` lens should
   emit coverage gaps as findings, not process notes.
4. **Machine-readable block, always present.** Absent block = outage; empty = clean bill
   (Enforcer demo comments). Boop's `findings.json` has posted/rejected but nothing marks
   "review never completed" vs "clean" at the artifact level. Cheap to add.
5. **Anchor-file attribution.** The "straddle" bug: a true catch voiced from a twin file scored
   as FP until `altFiles` was widened. Boop's findings carry a single `path`; when a finding is
   legitimately about a parallel path, say so — one finding, both files — or offline scoring
   will under-credit Boop on every such find.
