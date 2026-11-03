# Handoff: ReviewBench evaluation of the 20261102-150555 bench run

**Date:** 2026-11-03 · **Status:** bench run + judging complete; analysis of gaps is the open work
**Repos:** `boop` at `/Users/michaelruelas/code/qubitquilt/boop` · `ReviewBench` checkout at `/Users/michaelruelas/code/review-bench/ReviewBench`

---

## 1. What happened

1. **Bench run.** `bun run bench --concurrency 5` (apps/runner/scripts/bench-local.ts) ran the
   25-PR ReviewBench test set. Result: **passed 25, failed 0**, wall time 1260 s.
   Findings: `/Users/michaelruelas/.boop/bench/findings/20261102-150555` (25 files, 75 findings,
   agent/producer `boop`, `usage.time_in_ms` 131–397 s per PR, avg ≈234 s).
   This run also exercised the new concurrent loop from commit `58e78f8b` (BOOP-457) — it passed.
2. **Judge model resolution.** The bundled pi registry lacked `anthropic/claude-sonnet-5`; the fix
   was the documented `models.json` overlay (§3). Both attempts that failed with
   "Requested matcher model is unavailable" wrote no partial results, so no stale checkpoint exists.
3. **Judging.** Ran in the ReviewBench checkout with judge = `openrouter/anthropic/claude-sonnet-5`
   (matcher and classifier). Output: `scoring/results.json`, `scoring/results.details.json`
   (written 2026-11-02 16:08). No checkpoint file remains (run completed cleanly).

## 2. Headline results (do not re-derive; here for reference)

| Metric (25 PRs; grounded macro P over 22) | Grounded (golden-matched)                                             | Augmented     |
| ----------------------------------------- | --------------------------------------------------------------------- | ------------- |
| Macro P / R                               | 86.2% / 15.2%                                                         | 86.5% / 21.2% |
| Micro P / R                               | 90.2% / 14.5%                                                         | 88.0% / 19.1% |
| By severity (macro)                       | high P=100% R=19.8% · med P=94.4% R=20.7% · low P=61.1% R=6.1%        |               |
| Zero-recall categories                    | maintainability (44 gTP), documentation (21), performance (12)        |               |
| Best categories                           | correctness GR=30.7%; api-architecture GR=14.6%; reliability GR=12.9% |               |

"Grounded" means matched to the published golden set, not independently
verified against outside evidence. Grounded precision is matched TP / matched
findings (unmatched candidates are excluded); grounded recall is covered golden
TPs / all golden TPs. Augmented metrics also credit unmatched candidates that
the judge classifies as valid.

Grounded macro precision averages 22 PRs: the three PRs whose candidates were
all novel have null grounded precision and are skipped. Macro augmented
precision and both recall averages include all 25 PRs.

Candidate outcomes: 75 findings → 46 matched TP, 20 novel TP, 5 matched FP, 4 novel FP
(9 FP total). Golden set: 352 TPs across 25 PRs.

**Key interpretation:** recall is volume-capped — even perfect matching gives ≤75/352 ≈ 21%.
Grounded precision excludes unmatched findings, so it is not a direct estimate of
how much precision headroom remains. In this run, 66/75 candidates were judged
valid and 20/24 unmatched candidates were novel TPs. Priorities, in order:

1. Audit why maintainability / documentation / performance scored 0 — likely the review prompt,
   taxonomy, or narrator filter drops those categories entirely.
2. Relax the emission threshold to ~2–3× finding volume, prioritizing correctness + med/high severity.
3. Re-run bench + judge and compare fingerprints (same judge model required for comparability).

## 3. Reproducing the judge run (exact, working configuration)

```sh
cd /Users/michaelruelas/code/review-bench/ReviewBench
# overlay already present at .judge/models.json — registers claude-sonnet-5 on openrouter:
#   {"providers":{"openrouter":{"apiKey":"OPENROUTER_API_KEY","models":[
#     {"id":"anthropic/claude-sonnet-5","reasoning":true,"contextWindow":1000000,"maxTokens":64000}]}}}
export OPENROUTER_API_KEY=...   # needed; the overlay references it by env name
PI_CODING_AGENT_DIR=$PWD/.judge npm run judge -- \
  --candidate /Users/michaelruelas/.boop/bench/findings/20261102-150555 \
  --provider openrouter --model anthropic/claude-sonnet-5 \
  --output ./scoring/results.json --repo-dir ./.reviewbench-repos --concurrency 4
```

- `PI_CODING_AGENT_DIR` keeps the overlay out of personal pi settings; `npx pi update --models`
  may eventually make the overlay unnecessary, but it was **not** confirmed as the fix — the
  overlay is.
- Do **not** use `~anthropic/claude-sonnet-latest` (floating alias changes the judge silently).
- Runs are resumable via `scoring/results.checkpoint.json`; checkpoints from a different model or
  exclusion set are ignored.
- **Fresh findings dir per run.** The 20261102-150555 dir is used; two older runs
  (`~/.boop/bench/findings/20261030-*`) exist but were not judged — verify their provenance
  before ever pointing the judge at them.

## 4. Open items (pick up here)

1. **Category-gap audit (top priority).** Find where maintainability/documentation/performance
   findings are dropped in the pipeline. Candidates: the review prompt/taxonomy
   (`apps/runner/src/`), the narrator's inline-comment folding, and `bench-findings.ts`
   serialization (line-0 sentinel findings are not serialized — counted, but check whether
   these categories over-index on them). Grep: `apps/runner/src/bench-findings.ts`,
   `apps/runner/src/bench-adapter.ts`, and the narrator prompt.
2. **Emission-volume experiment.** Loosen the finding filter, re-run `bun run bench --out ~/runs/<new>`
   (fresh dir!), then re-judge and compare against §2 with the same judge fingerprint.
3. **Leakage check.** OFFLINE_EVAL.md warns reviewers with network access can read upstream PR
   review comments (a source of golden findings). Boop's pipeline uses a no-op GitHub client, but
   confirm no direct GitHub API fetches from the adapter/agent logs for this run before trusting
   the numbers.
4. **Leave-producer-out diagnostic.** If any golden findings were produced by a boop-related
   producer, run the judge with `--exclude-producer <prefix>` as a second result set
   (not leaderboard-comparable; diagnostic only).
5. **ReviewBench checkout hygiene.** `main` is dirty: `package-lock.json` modified (176 deletions,
   from `npm ci`) and `mise.toml` untracked. Restore/discard before any upstream work there.
6. **Container image path (background).** The bench Docker image is not buildable until the amd64
   build host exists (BOOP-410); the local loop is the measurement path for now. No action for this
   handoff unless asked.
7. **Full-set run (optional, long).** `bun run bench --set full` = 219 PRs; leaderboards score 219×3.
   The 25-PR numbers are directional only.

## 5. Gotchas

- The judge scores whatever files exist in the candidate dir; failed PRs drop out silently — always
  check `passed N, failed 0` and the judge's PR count (this run: 25/25 ✓).
- Findings filenames encode PR identity (`<owner>_<repo>_<n>-<head8>.json`); the judge cross-checks
  the `pr` block against `corpus/manifest.json`, so never hand-edit files.
- `benchmark/README.md` (boop repo) is the authoritative runbook; it documents the serializer table,
  identity cross-check, concurrency model, and image-build blocker.
- Boop repo tree is clean apart from untracked `.codegraph/` (codegraph index — ignore).
- Judging costs are ours locally; ReviewBench only covers judge inference on an official portal run.
