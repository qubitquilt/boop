# Retro: ReviewBench run 20261102-150555

**Date:** 2026-11-03 · **Scope:** 25-PR test set, ReviewBench judge
`openrouter/anthropic/claude-sonnet-5` · **Status:** run and judging complete; this
document reviews the process and the result, not the product roadmap.

Evidence lives beside this file: `handoff/HANDOFF-BENCH-EVAL.md`,
`scoring/results.json`, `scoring/results.details.json`, `findings/*.json`, and the
ReviewBench docs copied into `docs/`.

---

## 1. TL;DR

The run is operationally clean: 25/25 passed, the adapter contract held, the
concurrent loop held, and the judge wrote complete results with a pinned model.
The review output is also more accurate than the headline suggests: 88% of emitted
findings were judged valid, and 20 of the 24 unmatched findings were valid novel
findings.

The problem is volume, not precision. The reviewer emitted 75 findings for 352
golden findings — one finding per 525 changed lines. **Recall is limited first by
how many findings the pipeline surfaces, and only second by matching.** The
system prompt itself asks the narrator for "3-8 of the most important findings",
the review dispatched 3 experts per PR, and the median PR produced 3 findings.
Three golden categories (maintainability, documentation, performance — 77 of 352
golden findings, 22%) had **zero** candidates, because no lens covers them or the
lens never runs.

The top three improvements, in order:

1. **Raise bench emission volume** — decouple the benchmark from GitHub's 3-8
   inline-comment etiquette, and serialize the pipeline's findings, not only the
   narrator's inlines. Expected first-order effect: 2-3× recall at similar
   validity.
2. **Close the category gaps** — add documentation and performance lenses, and
   guarantee a maintainability/pattern lens on every PR.
3. **Persist a run manifest and per-PR accounting** — the artifacts cannot answer
   "where were findings lost?" and the run did not record the candidate model or
   feature flags.

---

## 2. What we measured

| Metric                        | Grounded      | Augmented       |
| ----------------------------- | ------------- | --------------- |
| Macro precision / recall      | 86.2% / 15.2% | 86.5% / 21.2%   |
| Micro precision / recall      | 90.2% / 14.5% | 88.0% / 19.1%   |
| Matching findings that are TP | 46 / 51       | —               |
| Emitted findings judged valid | —             | 66 / 75 (88.0%) |
| Novel valid findings          | 20            | —               |

- **Golden set:** 352 TP across 25 PRs (14.1 per PR).
- **Candidates:** 75 findings (mean 3.0, median 3, min 1, max 8); 19 of 25 PRs
  emitted 3 or fewer.
- **By severity (macro grounded):** high P 100% / R 19.8%, medium P 94.4% /
  R 20.7%, low P 61.1% / R 6.1%.
- **By category (macro grounded recall):** correctness 30.7%, api-architecture
  14.6%, reliability 12.9%, security 5.9%, accessibility 5.6%, testing 5.1%;
  maintainability, documentation and performance 0%.
- **Zero-recall PRs:** 5 of 25 (20%), carrying 56 golden findings. Four of those
  five still produced valid novel findings (7 in total), so "zero recall" is not
  "nothing found".
- **Cost/time:** 25 PRs, 1,260 s wall at concurrency 5; 5,844,255 ms of review
  time (mean 234 s, range 131-397 s). Only wall time is recorded; tokens and
  cost are null.

### 2.1 Read the precision numbers carefully

ReviewBench's grounded precision is `matched TP / matched findings`, not
`correct findings / all findings`. Unmatched findings are excluded from the
denominator, and the three PRs whose findings were all novel are excluded from
the macro average. That is why grounded precision reads 86-90% while only 61% of
emitted findings (46/75) match a golden finding.

The honest numbers for deciding whether to emit more:

| Question                                                  | Answer                                           |
| --------------------------------------------------------- | ------------------------------------------------ |
| Of all 75 emitted, how many did the judge consider valid? | 66 (88.0%)                                       |
| Of all 75 emitted, how many match a golden finding?       | 46 (61.3%)                                       |
| Of the 24 unmatched, how many were valid?                 | 20 (83.3%)                                       |
| Total false positives                                     | 9 (12.0%) — 5 matched a golden FP entry, 4 novel |

So the precision headroom is real but smaller than "86-90%" implies. The
marginal finding is valid about 83% of the time, which still makes volume a
favourable trade at the current quality.

---

## 3. What went well

1. **The harness path is trustworthy.** 25 files, 25/25 passed, no partial or
   stale findings, no checkpoint left behind, file identity re-validated against
   the corpus entry. The fresh-directory rule held.
2. **The concurrency work landed under load.** The new loop (BOOP-457) ran 5
   workers for 21 minutes without a sibling kill or a cross-run file.
3. **The judge configuration is reproducible.** The overlay in
   `judge-config/models.json` registers the exact Sonnet 5 id, the run used the
   pinned id rather than a floating alias, and `results.json` records the
   matcher/classifier model and both prompt hashes.
4. **Finding prose is good.** Every message names a mechanism and a fix; lengths
   cluster at 121-326 characters; the augmented validation rate is 88%. The
   high/medium precision (100% / 94-97%) is genuinely strong.
5. **The handoff is unusually complete.** Exact commands, environment variables,
   known gotchas, and the open items are all there. This retro could be done from
   the artifacts alone, which is the test of a good handoff.

---

## 4. What went poorly, and why

### 4.1 The binding cap is emission, not matching

- `apps/runner/src/lib/openrouter/prompt.ts` instructs the narrator:
  "Only include INLINE COMMENTS for genuinely actionable issues... surface 3-8 of
  the most important findings."
- `apps/runner/src/lib/experts/registry.ts` sets `MAX_DISPATCH_SKILLS = 3`, so
  three expert lenses run per PR (the `pr_type_pools.ts` fallback lists exactly
  three per PR type).
- Observed: median 3, 19/25 PRs at 3 or fewer.

The handoff says recall is volume-capped at "≤75/352 ≈ 21%". That is the cap of
what was emitted, not the cap of what could be emitted. The current instruction
allows 8 inlines per PR: 200 findings, or 56.8% recall with perfect matching. At
the observed 61% match rate, using the existing 3-8 range fully would land around
30-35% recall. The pipeline is sitting at the floor of its own instruction.

**Improvement:** a bench-only narrator instruction ("emit every actionable
finding, no 3-8 cap; include low severity; no GitHub-noise concern"), or better,
serialize `state.findings` after the kill filter instead of only
`review.inlineComments`. The adapter already knows the difference; it logs
"findings survived the pipeline but the narrator posted no inline comments", but
only when the file is empty.

### 4.2 Findings are lost at the anchor/serialization boundary, and the loss is unmeasured

`src/bench-findings.ts` serializes only anchored inline comments. A finding whose
snippet did not resolve to a line at `pr.head` (the BOOP-438 line-0 sentinel), or
that the narrator folded into the summary table, never reaches the judge. The
adapter counts `skipped` and `unanchored` and prints them, then the count is gone.

This is a second, independent volume cap, and we cannot size it from the
artifacts. A PR can have a correct review and an empty findings file.

**Improvement:** write a run report that records, per PR: raw expert findings,
post-gather findings, kill-filter kept/rejected, anchored vs unanchored, narrator
inlines, serialized findings, and the reason for each drop. Then switch the bench
serializer to the post-kill-filter finding pool (deduped against inlines) once the
report proves where the loss is.

### 4.3 Three golden categories are structurally unreachable

| Category        | Golden TP | Candidates | Lens?                                                               |
| --------------- | --------- | ---------- | ------------------------------------------------------------------- |
| maintainability | 44        | 0          | pattern skills exist, but only dispatch on `refactor`/`unknown` PRs |
| documentation   | 21        | 0          | none — no doc-accuracy skill; `docs` PR pool maps to code skills    |
| performance     | 12        | 0          | none — no performance skill at all                                  |

That is 77 of 352 golden findings (21.9%) with no plausible path to a candidate.
No amount of prompt tuning on the existing three lenses fixes it.

**Improvement:** add a documentation-accuracy lens (does the README/command/config
match the code?) and a performance lens (algorithmic cost, N+1, blocking calls,
unbounded growth). Give every PR one pattern/maintainability slot, either by
raising the dispatch ceiling from 3 to 4 or by making one slot type-independent.
Re-check whether `docs`-type PRs should dispatch a doc lens instead of
`naming-clarity`/`magic-values`, which are code-style lenses.

### 4.4 The run did not record its own configuration

The findings files record `agent: boop` and wall time. They do not record:

- the candidate model (`--model` / `OPENROUTER_MODEL`),
- the runner commit or image digest,
- the resolved feature flags,
- the corpus commit,
- judge wall time, tokens, or cost.

`BOOP_FEATURE_FLAGS_JSON` is read from the environment and defaults to empty, so
chunking, code graph, risk areas, relevance provenance, learnings and mined rules
were **off unless the operator's shell set them**. The same is true of the
skill-quota and dispatch-ceiling env. A later run cannot be called comparable to
this one without that record.

**Improvement:** `bench-local.ts` writes `<out>/run-manifest.json`:
`{ started_at, finished_at, boop_commit, corpus_head, set, model, concurrency,
feature_flags, dispatch_ceiling, env_fingerprint, judge: {provider, model},
per_pr: [...] }`. The findings contract ignores unknown fields, but the manifest
belongs beside the findings, not inside them.

### 4.5 Local isolation is weaker than the container, and leakage was not checked

`scripts/repo-cache.ts` creates a bare partial clone with **all refs**, then a
worktree at head. The container path uses minimised, frozen repositories. Local
runs also do not restrict egress. The runner exposes `run_command` (denylist, not
allowlist) and, behind flags, `git_log`; the default is off, but the flag state
was not recorded. A model could run `git log`/`git show` and see later commits or
the merged fix in the local clone.

`OFFLINE_EVAL.md` is explicit that public review comments and later fix commits
are an answer source, and that withholding a token is not enough. Handoff item 3
asks for a leakage check; it cannot be completed from the saved artifacts because
transcripts and adapter logs were not persisted.

**Improvement:** before the next bench run, materialize base+head only, strip
other refs and remotes, disable history tools for the bench profile, restrict
egress to the model host, and save per-PR logs. A "leakage gate" that greps
transcripts for GitHub hosts and `git log`/`git show` calls should run before the
numbers are treated as quality evidence.

### 4.6 The five zero-recall PRs were not investigated

Five PRs produced zero grounded matches, but four of them produced valid novel
findings. Examples:

- `scotthamilton77/agents-config#1` — 25 golden findings, 0 matches, 2 novel FPs.
  Both novel FPs on this PR assert external Codex behaviour ("Codex looks for
  user-level skills in `~/.agents/skills`", "Codex custom agents use TOML"). The
  judge classified them as false positives; this analysis did not independently
  verify those product claims against an authoritative source.
- `simnaut/emdash#2` — 6 golden, 0 matches, 3 strong novel TPs (key stability,
  internal-origin sitemap, provider persistence coupling). The review is useful;
  the grounded score says zero.

Two different failures hide behind the same number: a docs/config-heavy PR that
the current lenses do not cover, and a PR where the review is good but the golden
items are elsewhere.

**Improvement:** for each zero-recall PR, join the golden findings to the
candidate set by file and category. The question is "was the file reviewed and the
issue missed, or was it never in scope?" Without the golden checkout in this
environment, that analysis is the first thing to do in a ReviewBench checkout.

### 4.7 The false positives are concentrated in low severity

- **8 of 9 FPs are low severity**: all 4 novel FPs and 4 of the 5 matched FPs.
  Only 1 matched FP is medium; none are high. Low-severity precision is 61-67%,
  versus 94-100% for high/medium.
- **3 of the 5 matched FPs are security-category findings** (symlink
  canonicalization, regex ReDoS, symlinked media root). The scoring data does not
  establish why the judge labeled them FP. The golden set also counts
  pre-existing and exacerbated-by-PR findings as TPs, so pre-existing status
  alone is not evidence for their rejection.
- **2 of 4 novel FPs are external-fact claims** about Codex paths and formats
  (agents-config#1). The other 2 are in-repository code claims: JavaScript's
  `$` regex behavior (TechDebtMCP#135) and a GET-only route for an MCP service
  (Mcp-Docker#29). The judge classified all 4 as novel FPs, but the two code
  claims may be real defects missing from the golden set; they need independent
  validation.

**Improvement:** treat the low-severity precision gap as a hypothesis for the
next A/B, not as proof that filtering low-severity findings will improve the
trade. Keep the pre-existing label as product context, not a benchmark precision
lever: the golden set credits some such findings as TPs. An evidence rule for
external facts addresses only the two Codex claims; investigate the two
in-repository claims separately. Measure each control's precision and recall
effect before claiming a gain.

### 4.8 Message form costs matching

19 of 75 messages end in a question ("Could you add...?", "Could the providers
use...?"). The judge matched many of them, so this is not fatal, but a question
states a suggestion, not a defect. For a benchmark whose golden findings are
defect statements, declarative phrasing with mechanism and fix is the safer shape.

**Improvement:** in the bench profile, require the claim shape: "X happens
because Y; it breaks Z; do W." Ban question-form for findings. This is cheap and
also improves the product's review comments.

---

## 5. Improvement plan

Ordered by expected impact per unit of work. Each item names how to verify it.

### P0 — make the next run interpretable (do first, cheap)

| #   | Change                                                                          | Why                                                                     | Verify                                                          |
| --- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | Write `run-manifest.json` beside the findings                                   | The current artifacts cannot establish comparability or config          | Manifest lists model, commit, corpus head, flags, per-PR counts |
| 2   | Persist per-PR adapter logs and a findings-funnel report                        | Distinguishes "not produced" from "produced and dropped"                | Raw → kept → anchored → inlined → serialized counts per PR      |
| 3   | Record judge provider, model, wall time, tokens, cost                           | Judge cost and provider parity are part of the result                   | `results.json` provenance plus a timing file                    |
| 4   | Pin the bench profile (model + flags + ceiling) in the command or a config file | Defaults are off; an unrecorded shell can change the product under test | The same command reproduces the same fingerprint                |

### P1 — raise recall (the main lever)

| #   | Change                                                                                                  | Expected effect                                                      | Verify                                           |
| --- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| 5   | Bench-only narrator instruction: emit every actionable finding, no 3-8 cap, include low severity        | 2-3× volume; ~30-40% recall if validity holds                        | Recall vs augmented precision on the same 25 PRs |
| 6   | Serialize post-kill-filter `state.findings`, deduped with inlines, for bench only                       | Recovers anchored findings the narrator folded or dropped            | Funnel report shows the recovered count          |
| 7   | Add documentation-accuracy and performance lenses; guarantee a pattern/maintainability slot on every PR | Opens 77 golden findings (22%) that are now unreachable              | Non-zero candidates in all three categories      |
| 8   | Turn on chunking for large PRs in the bench profile, or record that it was off                          | Large PRs (30 files / 1,575 lines average) may not get full coverage | Recall stratified by diff size                   |

### P2 — test precision hypotheses and improve actionability

| #   | Change                                                                       | Expected effect                                                                                                         | Verify                                                                 |
| --- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 9   | Label findings whose anchor window is unchanged at base                      | Gives authors context; the golden set credits some pre-existing findings as TPs, so this is not a bench precision lever | Summary label; finding stays in bench output                           |
| 10  | Evidence rule for external facts (cite evidence or mark as assumption)       | Targets the 2 Codex claims among 4 novel FPs; does not address the 2 in-repo claims                                     | External-claim FP count; validate the remaining code claims separately |
| 11  | Declarative claim shape for findings; no question-form                       | May improve matching and clarity; untested in this run                                                                  | Controlled A/B: per-PR match rate and validity                         |
| 12  | Test a low-severity evidence bar; require causal involvement of changed code | 8 of 9 FPs are low, but this does not prove a stricter bar improves the trade                                           | Same-PR A/B: low TP and FP counts, not precision alone                 |

### P3 — improve the benchmark as an instrument

| #   | Change                                                                                          | Why                                                                |
| --- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 13  | Report the precision/recall triplet: macro, micro, and count ratio; always include the FP count | "86-90% precision" hides the denominator and the 9 FPs             |
| 14  | Add confidence intervals and per-PR paired comparisons; 2-3 repeats for a decision              | 25 PRs and 5 zero-recall PRs make 1-2 point differences noise      |
| 15  | Use the portal test run (or the golden checkout) to get missed findings per PR                  | Answers "missed" vs "never looked at" — the top open question      |
| 16  | Run the full 219-PR set before a leaderboard submission; label 25-PR numbers directional        | 25 PRs are 11% of the corpus and 25 repos/languages                |
| 17  | Correct the handoff's "≤21% recall cap"                                                         | The emission cap is 8/PR (57%); 21% is the volume actually emitted |

---

## 6. Recommended next experiment

A single controlled A/B answers the central question without guessing:

1. **Baseline:** re-run the same 25 PRs with the current config, but with the
   manifest and funnel report from P0. This also quantifies run-to-run variance.
2. **Treatment:** same model, same judge, same PR set, with only the bench
   emission profile changed (no 3-8 cap, full finding pool serialized, plus the
   new category lenses if they are ready).
3. **Compare per PR, not only in aggregate:** paired recall delta, augmented
   precision delta, FP delta, funnel counts. Repeats: at least 2 per arm if time
   permits; the judge is the expensive part, not the review (21 minutes per arm
   at concurrency 5).
4. **Guardrails:** treat a drop in augmented precision below ~82% or a rise in
   novel FPs above ~8% as a failed trade, regardless of recall.

Success criterion for the treatment: recall ≥ 30% with augmented precision
≥ 82%. If the funnel report shows the pipeline never produced more than ~4
findings per PR, the bottleneck is expert dispatch, not narration, and the next
change is the dispatch ceiling/lens coverage rather than the prompt.

---

## 7. What this retro could not verify

- **No ReviewBench checkout or golden files in this environment**, so missed
  findings cannot be joined to candidates. Every statement about golden content
  comes from `scoring/results.json` aggregates and the details file.
- **No adapter/pipeline logs were saved**, so unanchored/skipped counts and raw
  finding counts are unknown. The "volume" diagnosis is solid from the emitted
  count and the prompt, but the split between "not produced" and "produced and
  dropped" is not.
- **No candidate model or feature flags were recorded**, so the run is one sample
  of an unspecified configuration, not a reproducible baseline.
- **No leakage transcripts**, so the leakage check remains open (handoff item 3).

Closing those four gaps is P0 because they make every later result cheaper to
interpret.

---

## 9. Ticketing

Ticketed on the BOOP board on 2026-11-03 (searched for duplicates first; the
envelope and leakage asks went as comments on the existing tickets rather than
duplicates):

| Plan item                                                          | Ticket              |
| ------------------------------------------------------------------ | ------------------- |
| P1-5/P1-6 — bench emission profile (no 3-8 cap, full finding pool) | BOOP-465            |
| §6 — the A/B against this baseline                                 | BOOP-466            |
| §4.6/P3-15 — join golden to candidates, locate the misses          | BOOP-467            |
| P1-7 — documentation-accuracy lens                                 | BOOP-468            |
| P1-7 — performance lens                                            | BOOP-469            |
| P1-7 — maintainability dispatch slot                               | BOOP-470            |
| P2-9 — pre-existing-issue gate                                     | BOOP-471            |
| P2-10 — external-fact evidence rule                                | BOOP-472            |
| P0-1..4 — envelope additions (funnel, flags, judge cost, triplet)  | comment on BOOP-403 |
| §4.5 — local-loop leakage specifics                                | comment on BOOP-405 |

BOOP-465/466/467 are children of the benchmark epic BOOP-402; the lens and
gate tickets stand alone.

---

## 8. Leaderboard context (2026-11-03)

The public leaderboard was filtered to **Scores: Grounded, Severity: High** — the
right comparison for this run's high-severity numbers. BoopPR is **not on the
leaderboard**; this is a projection from the offline 25-PR run, not an official
rank.

| Entry                     | Precision |    Recall |        F1 | Comments/PR | Duration/PR |
| ------------------------- | --------: | --------: | --------: | ----------: | ----------: |
| OhMyBug (rank 1)          |     92.0% |     75.6% |     83.0% |        37.1 |      5m 22s |
| Board median (ranks 9-10) |  94.5-99% |      ~51% |      ~67% |     3.6-4.8 |      4m 2s+ |
| Greptile (rank 18)        |     95.2% |     20.2% |     33.3% |         2.2 |      4m 49s |
| **BoopPR, high, micro**   |  **100%** | **27.8%** | **43.5%** |     **3.0** |  **3m 54s** |
| **BoopPR, high, macro**   |  **100%** | **19.8%** | **33.1%** |     **3.0** |  **3m 54s** |

Projected placement on the 18-entry high-severity board (adding BoopPR makes 19):

- **Precision:** first, at 100% (a 10-finding sample, so not statistically
  distinguishable from the 95-99% cluster).
- **Recall:** last on the macro reading (19.8% vs Greptile's 20.2%), 17th on the
  micro reading (27.8% vs Cubic's 22.1%).
- **F1:** 17th of 19 on micro (43.5%, between diffox 57.7% and Cubic 35.8%) or
  19th of 19 on macro (33.1%, just below Greptile's 33.3%). Using augmented
  micro moves it to 17th; augmented macro to 18th.

So the projection is **bottom three, and plausibly last**: top-of-board precision
with bottom-of-board recall. That is the same diagnosis as section 4.1, now with
an external reference point.

The board also disproves the assumption behind the 3-8 cap. The best agent gets
75.6% recall at 92% precision while emitting 37.1 comments per PR; the rank-2
agent gets 74.4% at 92% with 17.6. Precision and volume are not a trade-off at the
top of this board. BoopPR emits 3.0 comments per PR overall and 0.4 high-severity
ones. The recall gap is a volume gap.

Two caveats on the comparison:

- The board is the full 219-PR set scored three times; this run is the 25-PR test
  set scored once, with only 36 high-severity golden findings. Ten high TPs is a
  wide confidence interval, so the rank is directional, not a claim.
- The board's judge route is not recorded here, and this run used OpenRouter. A
  provider difference alone can move the numbers.

An official rank needs a portal run on the full set. Until then, the defensible
statement is: **on the same high-severity metric, BoopPR's offline precision is
at the top of the board, its recall is at the bottom, and its F1 sits in the
bottom three.**

---

## Appendix A — Per-PR results

| PR                                         | Findings | Golden TP | Grounded R | Matched TP | Novel TP |  FP |
| ------------------------------------------ | -------: | --------: | ---------: | ---------: | -------: | --: |
| Marvell-Consulting/statswales-frontend#626 |        1 |         6 |      0.000 |          0 |        1 |   0 |
| PierreJanineh/TechDebtMCP#135              |        4 |         9 |      0.000 |          0 |        2 |   2 |
| mheuss/chronicle#14                        |        2 |        10 |      0.000 |          0 |        1 |   1 |
| scotthamilton77/agents-config#1            |        2 |        25 |      0.000 |          0 |        0 |   2 |
| simnaut/emdash#2                           |        3 |         6 |      0.000 |          0 |        3 |   0 |
| brexhq/CrabTrap#15                         |        2 |        16 |      0.063 |          1 |        1 |   0 |
| superyyrrzz/ForgeMap#106                   |        3 |        15 |      0.067 |          1 |        2 |   0 |
| wirechat/wirechat#183                      |        3 |        12 |      0.083 |          1 |        2 |   0 |
| brianc/node-postgres#3650                  |        2 |        11 |      0.091 |          1 |        1 |   0 |
| superhighfives/pika#200                    |        2 |        19 |      0.105 |          2 |        0 |   0 |
| cmik/apilix#12                             |        4 |        36 |      0.139 |          4 |        0 |   0 |
| AY2526S2-CS2103T-W14-3/tp#152              |        3 |        14 |      0.143 |          2 |        0 |   1 |
| sdsykes/fastimage#165                      |        3 |        14 |      0.143 |          2 |        1 |   0 |
| DisciplinedSoftware/Codebase-Conversion#1  |        5 |        31 |      0.161 |          4 |        0 |   1 |
| allan-mobley-jr/gimmes#468                 |        2 |         6 |      0.167 |          1 |        0 |   1 |
| scottlz0310/Mcp-Docker#29                  |        3 |        22 |      0.182 |          2 |        0 |   1 |
| PaulStSmith/figlet-comment-generator#32    |        2 |         9 |      0.222 |          2 |        0 |   0 |
| ardevd/jadx-collaboration#3                |        4 |         9 |      0.222 |          2 |        2 |   0 |
| vanyastaff/nebula#224                      |        3 |         9 |      0.222 |          2 |        1 |   0 |
| konturio/disaster-ninja-fe#1230            |        3 |        13 |      0.231 |          3 |        0 |   0 |
| NCATSTranslator/translator-ingests#336     |        4 |        17 |      0.235 |          4 |        0 |   0 |
| gagneurlab/PROTRIDER#10                    |        8 |        21 |      0.238 |          5 |        3 |   0 |
| AA-Factory/aafactory-prototype#17          |        3 |         9 |      0.333 |          3 |        0 |   0 |
| renedierking/LANdalf#88                    |        2 |         6 |      0.333 |          2 |        0 |   0 |
| k1LoW/gh-copilot-review#9                  |        2 |         7 |      0.429 |          2 |        0 |   0 |

FP includes matched FPs (a candidate matched a golden finding labelled FP) and
novel FPs.

## Appendix B — Definitions used here

- **Emitted:** rows in `findings/*.json` (75).
- **Matched:** a candidate the judge paired with a golden finding (51).
- **Matched TP / matched FP:** the paired golden entry is labelled TP or FP
  (46 / 5).
- **Novel:** a candidate with no golden match (24); the judge then classified it
  TP or FP (20 / 4).
- **Augmented precision:** (matched TP + novel TP) / emitted = 66/75 = 88.0%.
- **Grounded precision (micro):** matched TP / matched = 46/51 = 90.2%.
- **Grounded recall (micro):** golden covered / golden TP = 51/352 = 14.5%.
- **Macro:** the unweighted mean of per-PR values; PRs with no candidates are
  skipped for precision (22 of 25) and included for recall (25).
