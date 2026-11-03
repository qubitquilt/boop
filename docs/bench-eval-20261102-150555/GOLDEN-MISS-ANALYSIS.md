# Where the 25-PR recall died: golden findings joined to candidates (BOOP-467)

**Date:** 2026-11-03 · **Run:** 20261102-150555 (25-PR test set) · **Scope:**
analysis of the saved artifacts and the ReviewBench golden set; no re-run, no
re-judging, no model spend.

The five zero-recall PRs of the 20261102-150555 run all scored 0.000 grounded
recall while four of them still produced valid novel findings. This note joins
the golden findings (from the ReviewBench checkout) to the run's candidates by
file and category and classifies every miss. It answers the question the
artifacts alone could not: was the golden file outside the reviewed scope, was
it reviewed but never flagged, or was a candidate sitting on it that went
unmatched?

## 1. Answer

**Scope is not the failure.** Zero of the 56 golden findings across the five
zero-recall PRs target a file outside the PR's changed-file set. Every miss is
either a **coverage miss** (file changed, no candidate on it: 35 of 56, 62%) or
a **matching miss** (unmatched candidate on the same file: 18 of 56, 32%),
plus 3 findings (5%) that share a file with a candidate which matched a golden
FP entry instead. The two failures the retro suspected are both real and
separable — agents-config#1 is the docs/config PR the current lenses do not
cover, emdash#2 the good review whose golden items sit in files it never
flagged — and neither is scope: where an unmatched candidate did sit on a
golden file, **it was never arguably the same issue (0 of the 18 class-c
findings, 24 candidate pairs; 5 of the 18 are the same defect family)**. The
judge's novel-TP calls were correct.

| PR                                         | a (scope) | b (coverage) | c (matching) | d (on-file, other issue) | Dominant   | Change it implies                               |
| ------------------------------------------ | --------: | -----------: | -----------: | -----------------------: | ---------- | ----------------------------------------------- |
| Marvell-Consulting/statswales-frontend#626 |         0 |            5 |            1 |                        0 | coverage   | lens coverage: no security-category candidate   |
| PierreJanineh/TechDebtMCP#135              |         0 |            1 |            8 |                        0 | matching\* | emission volume + lens breadth, not the matcher |
| mheuss/chronicle#14                        |         0 |            4 |            3 |                        3 | coverage   | lens coverage on unvisited files + volume       |
| scotthamilton77/agents-config#1            |         0 |           19 |            6 |                        0 | coverage   | documentation/config lens (BOOP-468)            |
| simnaut/emdash#2                           |         0 |            6 |            0 |                        0 | coverage   | large-PR coverage (chunking) + volume           |

\* TechDebtMCP's "matching" misses are named honestly: candidates sat on both
golden files, but every one described a different defect. That is an emission
breadth limit, not a matcher failure — see §3.

Across all 25 PRs (§4): 352 golden TPs split into 51 matched (14.5%, the
recorded micro recall), 144 coverage misses, 94 "file flagged but a different
issue emitted", 58 matching misses, and 5 scope misses — of which 4 are golden
entries the benchmark itself labels `pre-existing` (the golden reviewer went
outside the diff; boop's scope contract is the diff). The single
`introduced-by-pr` scope miss is a cross-file golden quirk (a Dockerfile change
whose consequence lives in an untouched docker-compose.yaml).

The category join (§5) feeds the lens tickets directly: documentation and
maintainability golden findings in the five zero-recall PRs were missed with
**no candidate ever carrying that category** (8/8 and 3/3), the pattern the
retro predicted from the dispatch pools. The one performance golden entry in
this set is a golden FP — BOOP-469 gets no evidence from the zero-recall PRs
themselves.

## 2. Inputs, method, and cross-checks

**Inputs (all read-only):**

- Run artifacts: `scoring/results.json` (aggregates + per-PR),
  `scoring/results.details.json` (every candidate's status, golden match,
  result category/severity), `findings/*.json` (the emitted findings), in
  `docs/bench-eval-20261102-150555/` (landing on main via PR #830).
- Golden set: the ReviewBench checkout at
  `/Users/michaelruelas/code/review-bench/ReviewBench`, cloned for this
  analysis from `https://github.com/review-bench/ReviewBench` with
  `git clone --bare --filter=blob:none`; `golden/` and `corpus/manifest.json`
  are the inputs. Nothing in the checkout was modified.
- Changed-file sets: bare blobless clones of the review-bench mirrors at
  `/Users/michaelruelas/code/review-bench/repos-scratch/<owner>_<repo>`, one
  per PR; the changed-file set is `git diff --name-only <base>...<head>`.
  Every one of the 25 PRs resolved from the mirror; no upstream fallback was
  needed. This is the same range the runner's scope stage reviews
  (`apps/runner/src/lib/diff_scope.ts` runs `git diff --name-only` over
  `base...head`; the bench API cross-check was skipped by design), so
  "in scope" below means "the diff the reviewer was given".

**Classification** (per golden TP finding not covered by a matched candidate):

- **a — scope miss:** the golden file is not in the changed-file set. The note
  field records whether the file is closely related to a changed file (same
  directory or same basename).
- **b — coverage miss:** the file is changed but no candidate targets the
  file. When a candidate targets only the same directory, the row's
  nearest-candidate column says so — the file itself was still never
  flagged.
- **c — matching miss:** an unmatched candidate (`novel_tp`/`novel_fp`) targets
  the same file. Each pair was read and judged: is the candidate arguably the
  same issue, or a different one? The calls are encoded in
  `analysis/make_tables.py` (`SAME_ISSUE_CALLS`) with the reason.
- **d — on-file, other issue** (extends the ticket's classes, needed for
  accuracy): the file carries a candidate, but every candidate on it matched a
  _different_ golden entry. In the five zero-recall PRs this only happens in
  mheuss/chronicle#14, where the one matched candidate is a `matched_fp`.

Golden entries the benchmark labels FP (`tp_fp: "fp"`) are not recall misses
and are excluded from the classification counts; they are listed per PR for
the FP column. Golden `scope` labels (`introduced-by-pr` / `pre-existing` /
`exacerbated-by-pr`) are quoted where they change the reading.

**Scripts** (checked in under `analysis/`, each re-runnable; `--run-dir`
defaults to this directory and errors with directions until the artifacts
land here via PR #830). Evidence integrity lives in two modules shared by
`classify.py` and `make_tables.py`, split by what changes them:
`analysis/evidence_guard.py` holds the loaders and the run-input checks
(fingerprint schema, results.json aggregates, candidate statuses, covered
entries, `changed_files.json` identity), and `analysis/derived_evidence.py`
holds the derived-evidence checks (coverage-map totals and row schema,
miss-classification class counts). `--fingerprint-file` names a per-run
configuration file (default: `analysis/run-fingerprint.json`, the
fingerprint of run 20261102-150555) in both scripts:

```sh
python3 analysis/fetch_changed_files.py --corpus-dir <ReviewBench>/corpus \
    --scratch <dir outside this repo>   # mirrors -> git diff --name-only -> changed_files.json (+ its sha256)
python3 analysis/classify.py --golden-dir <ReviewBench>/golden
#   golden x candidates x changed files -> miss-classification.json, coverage-map.json
python3 analysis/make_tables.py --results-json scoring/results.json
#   the tables below from those JSONs (same-issue calls encoded there)
```

The checks are fatal, and every one of them is implemented once — run-input
checks in `evidence_guard.py`, derived-evidence checks in
`derived_evidence.py`. The fingerprint file describes exactly one run and
must carry `run`, all eight `aggregates` keys (`pr_count`,
`candidate_count`, `matched_count`, `matched_tp_count`, `novel_tp_count`,
`novel_fp_count`, `golden_tp_count`, `golden_covered_count`),
`micro_grounded_recall`, and `changed_files_sha256`; an incomplete
fingerprint fails at load instead of narrowing the checks to the keys it
happens to carry. The guard then verifies the results.json aggregates
against the fingerprint, validates every candidate status (`matched_tp` /
`matched_fp` / `novel_tp` / `novel_fp`) and the per-PR status partition
against `candidate_count`, reconciles the per-PR covered-entry metrics,
pins `changed_files.json` by sha256 and PR-key set, and — because the
tables render derived evidence — binds that evidence too: the
`coverage-map.json` totals and the `miss-classification.json` per-PR class
counts (a, b, c, d, and covered golden entries), together with each PR's
golden TP total, must reconcile with the fingerprint and with each other. Any mismatch exits non-zero with nothing
written or rendered — the committed JSONs cannot be silently regenerated
from a changed or partial input, and analyzing a different run means
passing that run's own fingerprint file.

Every failure path has a fixture. The shared run builders live in
`analysis/fixtures.py` (not a test module): a synthetic run shaped like the
real one — one data-rich non-zero-recall PR, one zero-recall PR carrying a
class-c row, and the remaining zero-recall PR keys as zero-data PRs.
`python3 analysis/test_evidence_guard.py` covers each guard check with a
small fixture and runs `classify.py` as a process to assert it exits
non-zero before anything is written; `python3 analysis/test_make_tables.py`
runs `make_tables.py` as a process with one rejection case per gate
(aggregates, micro recall, changed-files identity, coverage totals, class
reconciliation, missing derived evidence) plus the class-c row with and
without its human call — each rejecting with empty stdout.

**Cross-checks** — every total below is quoted from the recorded aggregates
and matched by the join, not re-derived:

| Quantity                               |   Recorded (results.json / RETRO) | Join produces                                                          |
| -------------------------------------- | --------------------------------: | ---------------------------------------------------------------------- |
| PRs                                    |                                25 | 25                                                                     |
| Golden TPs                             |                               352 | 352                                                                    |
| Candidates                             |                                75 | 75                                                                     |
| Matched candidates                     | 51 (46 matched_tp + 5 matched_fp) | 51 (46 + 5)                                                            |
| Golden TP entries covered              |       51 (`golden_covered_count`) | 51 — covered by the 46 matched-TP candidates, 4 of which cover several |
| Novel TP / novel FP                    |                            20 / 4 | 20 / 4                                                                 |
| FP total                               |                                 9 | 9 (5 matched + 4 novel)                                                |
| Golden TPs in the five zero-recall PRs |                                56 | 6+9+10+25+6 = 56                                                       |
| Micro grounded recall                  |                             0.145 | 51 covered golden TP entries / 352                                     |

Matched candidates and covered golden entries are different units — 46
matched-TP candidates cover 51 golden TP entries because four of them cover
more than one entry (three cover two, one covers three) — so the two rows
are counted separately and both reconcile. The covered-entry counts are
also validated per PR against `golden_covered_count`, and matched_fp
candidates are checked to cover only golden FP entries (verified: no
cross-label covering exists).

Derived totals: a+b+c+d+matched = 5+144+58+94+51 = 352.

**A data footnote.** The corpus manifest's `files_changed` count disagrees
with git for 3 of the 25 PRs (TechDebtMCP#135: manifest 2, git 10; pika#200:
36 vs 16; CrabTrap#15: 9 vs 6; derived total 735 vs the recorded aggregate
750). In all three the recorded base is the merge-base, so the three-dot diff
is unambiguous; the git-derived set is used throughout, and it is the set the
runner's scope stage would have reviewed.

## 3. The five zero-recall PRs, classified

### Marvell-Consulting/statswales-frontend#626

3 changed files (consumer/publisher download APIs + one e2e spec); 1 candidate
emitted, a valid `novel_tp` (testing) on the new e2e test.

Classes: 0 a / 5 b / 1 c / 0 d (6 golden TPs, none matched).

| #   | Golden file:line               | Category | Sev    | Class        | Unmatched candidate(s) on the file        | Same issue? | Golden cat among candidates? |
| --- | ------------------------------ | -------- | ------ | ------------ | ----------------------------------------- | ----------- | ---------------------------- |
| 0   | `dataset-download.spec.ts:184` | testing  | medium | c (matching) | `dataset-download.spec.ts:205` (novel_tp) | no          | yes                          |
| 1   | `consumer-api.ts:224`          | security | medium | b (coverage) | — none in file or directory               | —           | **no**                       |
| 2   | `consumer-api.ts:237`          | security | medium | b (coverage) | — none in file or directory               | —           | **no**                       |
| 3   | `publisher-api.ts:924`         | security | medium | b (coverage) | — none in file or directory               | —           | **no**                       |
| 5   | `publisher-api.ts:932`         | testing  | low    | b (coverage) | — none in file or directory               | —           | yes                          |
| 6   | `consumer-api.ts:241`          | testing  | low    | b (coverage) | — none in file or directory               | —           | yes                          |

Golden FP entries in this PR (not recall misses; listed for the FP column): #4 (testing, `dataset-download.spec.ts`, class c).

**Dominant class: coverage (5 of 6).** The single candidate sat on the e2e
test file the review did read; the golden TPs concentrate in the service files
(`consumer-api.ts`, `publisher-api.ts`): three medium security findings (all
`exacerbated-by-pr`: the PR wired the unvalidated `download_language` query
parameter into an existing `as Locale` cast) and two low testing gaps. **No
candidate in this PR carried the security category** — the lens never
produced one — and although the one candidate did carry the testing category,
none of the three testing TPs was matched by it.

**Change it implies: lens coverage.** A security lens (or a taint/cast check
inside an existing lens) had no path to these findings; emission volume
compounds it (1 finding emitted against 6 golden).

### PierreJanineh/TechDebtMCP#135

10 changed files; 4 candidates: 2 `novel_tp` (security on `handlers.ts:448`,
api-architecture on `tools.ts:107`), 1 `novel_fp`, 1 `matched_fp` (the ReDoS
candidate matched golden FP #16, the "non-literal RegExp" entry the benchmark
rejects).

Classes: 0 a / 1 b / 8 c / 0 d (9 golden TPs, none matched).

| #   | Golden file:line           | Category         | Sev    | Class        | Unmatched candidate(s) on the file   | Same issue?      | Golden cat among candidates? |
| --- | -------------------------- | ---------------- | ------ | ------------ | ------------------------------------ | ---------------- | ---------------------------- |
| 0   | `handlers.ts:438`          | security         | high   | c (matching) | `handlers.ts:448` (novel_tp)         | no (same family) | yes                          |
| 1   | `customRulesEngine.ts:32`  | correctness      | medium | c (matching) | `customRulesEngine.ts:32` (novel_fp) | no (same family) | **no**                       |
| 2   | `handlers.ts:90`           | reliability      | medium | c (matching) | `handlers.ts:448` (novel_tp)         | no               | **no**                       |
| 4   | `customRulesEngine.ts:32`  | api-architecture | low    | c (matching) | `customRulesEngine.ts:32` (novel_fp) | no (same family) | yes                          |
| 5   | `customRulesEngine.ts:255` | correctness      | low    | c (matching) | `customRulesEngine.ts:32` (novel_fp) | no               | **no**                       |
| 6   | `handlers.ts:439`          | security         | low    | c (matching) | `handlers.ts:448` (novel_tp)         | no (same family) | yes                          |
| 7   | `customRulesEngine.ts:235` | maintainability  | low    | c (matching) | `customRulesEngine.ts:32` (novel_fp) | no               | **no**                       |
| 9   | `handlers.ts:444`          | testing          | low    | c (matching) | `handlers.ts:448` (novel_tp)         | no               | **no**                       |
| 18  | `CHANGELOG.md:36`          | documentation    | low    | b (coverage) | — none in file or directory          | —                | **no**                       |

Golden FP entries in this PR (not recall misses; listed for the FP column): #3 (security, `handlers.ts`, class c), #8 (correctness, `customRulesEngine.ts`, class c), #10 (testing, `customRulesEngine.test.ts`, class b), #11 (maintainability, `customRulesEngine.ts`, class c), #12 (correctness, `customRulesEngine.ts`, class c), #13 (correctness, `customRulesEngine.ts`, class c), #14 (maintainability, `handlers.ts`, class c), #15 (maintainability, `handlers.ts`, class c), #16 (security, `customRulesEngine.ts`, class matched), #17 (security, `customRulesEngine.ts`, class c).

**Dominant class: matching, by count (8 of 9) — but not a matcher failure.**
Both golden files carry unmatched candidates, and the four pairs that share
lines read as the same defect _family_ (hardening the same user-supplied
file-read path, gaps in the same `ALLOWED_FLAGS_RE` literal) — yet each is a
distinct defect, and across all 24 class-c candidate pairs in the five PRs,
none was arguably the same issue as its golden neighbour. What actually
failed: the review emitted 4 findings against 9 golden TPs, and no candidate
carried correctness, reliability, maintainability, testing, or documentation —
6 of the 9 golden TPs.

**Change it implies: emission volume and lens breadth.** The matcher is not
the constraint here; the 3-8 emission cap and the missing maintainability slot
(BOOP-470) are. More findings per reviewed file would have caught the flag
normalization family (`customRulesEngine.ts:32/110-118/132-139/235-242/255-278/342-352`)
that the review's candidates walked right past.

### mheuss/chronicle#14

14 changed files; 2 candidates: 1 `novel_tp` (reliability, `retention.rs:98`,
the orphan-row consistency gap — judged valid), 1 `matched_fp` (symlink
canonicalization on `media.rs:64`, which the judge paired with golden FP #7).

Classes: 0 a / 4 b / 3 c / 3 d (10 golden TPs, none matched).

| #   | Golden file:line   | Category        | Sev    | Class                    | Unmatched candidate(s) on the file  | Same issue?                             | Golden cat among candidates? |
| --- | ------------------ | --------------- | ------ | ------------------------ | ----------------------------------- | --------------------------------------- | ---------------------------- |
| 1   | `media.rs:296`     | reliability     | low    | d (on-file, other issue) | `media.rs:64` (matched_fp)          | — (candidate matched a golden FP entry) | yes                          |
| 3   | `pipeline.rs:59`   | security        | medium | b (coverage)             | — none in file or directory         | —                                       | yes                          |
| 4   | `main.rs:24`       | reliability     | low    | b (coverage)             | — none in file or directory         | —                                       | yes                          |
| 6   | `retention.rs:150` | reliability     | low    | c (matching)             | `retention.rs:98` (novel_tp)        | no (same family)                        | yes                          |
| 12  | `files.rs:1`       | maintainability | low    | b (coverage)             | — (nearest: `media.rs`, matched_fp) | —                                       | **no**                       |
| 13  | `retention.rs:187` | testing         | low    | c (matching)             | `retention.rs:98` (novel_tp)        | no                                      | **no**                       |
| 14  | `media.rs:238`     | security        | low    | d (on-file, other issue) | `media.rs:64` (matched_fp)          | — (candidate matched a golden FP entry) | yes                          |
| 15  | `media.rs:55`      | security        | low    | d (on-file, other issue) | `media.rs:64` (matched_fp)          | — (candidate matched a golden FP entry) | yes                          |
| 16  | `lib.rs:16`        | maintainability | low    | b (coverage)             | — (nearest: `media.rs`, matched_fp) | —                                       | **no**                       |
| 17  | `retention.rs:187` | testing         | low    | c (matching)             | `retention.rs:98` (novel_tp)        | no                                      | **no**                       |

Golden FP entries in this PR (not recall misses; listed for the FP column): #0 (correctness, `pipeline.rs`, class b), #2 (correctness, `media.rs`, class d), #5 (reliability, `retention.rs`, class c), #7 (security, `media.rs`, class matched), #8 (security, `media.rs`, class d), #9 (security, `media.rs`, class d), #10 (security, `media.rs`, class d), #11 (security, `media.rs`, class d).

**Dominant class: coverage (4 of 10, vs 3 c and 3 d).** The split is nearly
even, and that is the finding: the review produced two findings on two files
(`media.rs`, `retention.rs`) while golden TPs sit on six files
(`pipeline.rs` ×2, `main.rs`, `files.rs`, `lib.rs`, `retention.rs` ×2,
`media.rs` ×2). The three class-d rows are golden security findings on
`media.rs`, the file whose one candidate matched a golden FP instead; the
candidate is path-escape hardening, the same family as golden #15 but judged
distinct. Maintainability (2 golden TPs, `files.rs`/`lib.rs` dead-code
findings) had no candidate carrying the category at all.

**Change it implies: lens coverage + volume.** A maintainability slot
(BOOP-470) covers the dead-module family; broader emission on visited files
would have reached the reliability/security gaps on `pipeline.rs` and
`main.rs`, files no lens flagged at all.

### scotthamilton77/agents-config#1

38 changed files (templates, agent/skill markdown, one 556-line installer
script); 2 candidates, both `novel_fp` — the external Codex-behaviour claims
the retro already flagged (§4.7). Zero valid findings of any kind.

Classes: 0 a / 19 b / 6 c / 0 d (25 golden TPs, none matched).

| #   | Golden file:line               | Category      | Sev    | Class        | Unmatched candidate(s) on the file                       | Same issue? | Golden cat among candidates? |
| --- | ------------------------------ | ------------- | ------ | ------------ | -------------------------------------------------------- | ----------- | ---------------------------- |
| 0   | `AGENTS.md.template:6`         | correctness   | high   | b (coverage) | — none in file or directory                              | —           | yes                          |
| 1   | `GEMINI.md.template:6`         | correctness   | high   | b (coverage) | — none in file or directory                              | —           | yes                          |
| 2   | `AGENTS.md.template:7`         | correctness   | high   | b (coverage) | — none in file or directory                              | —           | yes                          |
| 3   | `install.sh:504`               | reliability   | low    | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | **no**                       |
| 4   | `install.sh:128`               | correctness   | low    | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | yes                          |
| 6   | `install.sh:188`               | reliability   | medium | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | **no**                       |
| 7   | `install.sh:423`               | reliability   | low    | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | **no**                       |
| 18  | `install.sh:405`               | reliability   | low    | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | **no**                       |
| 20  | `AGENT-PERSONA.md.template:1`  | correctness   | low    | b (coverage) | — none in file or directory                              | —           | yes                          |
| 21  | `AGENT-PERSONA.md.template:3`  | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 22  | `AGENT-PERSONA.md.template:20` | correctness   | low    | b (coverage) | — none in file or directory                              | —           | yes                          |
| 23  | `AGENT-PERSONA.md.template:3`  | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 24  | `install.sh:53`                | reliability   | medium | c (matching) | `install.sh:493` (novel_fp); `install.sh:496` (novel_fp) | no          | **no**                       |
| 25  | `tech-lead.md:40`              | correctness   | medium | b (coverage) | — none in file or directory                              | —           | yes                          |
| 26  | `SKILL.md:33`                  | correctness   | medium | b (coverage) | — none in file or directory                              | —           | yes                          |
| 27  | `find-polluter.sh:21`          | correctness   | medium | b (coverage) | — none in file or directory                              | —           | yes                          |
| 28  | `find-polluter.sh:32`          | correctness   | medium | b (coverage) | — none in file or directory                              | —           | yes                          |
| 29  | `javascript-developer.md:51`   | correctness   | low    | b (coverage) | — none in file or directory                              | —           | yes                          |
| 30  | `frontend-developer.md:85`     | correctness   | low    | b (coverage) | — none in file or directory                              | —           | yes                          |
| 31  | `SKILL.md:47`                  | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 32  | `foreign-eyes-prompt.md:103`   | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 33  | `SKILL.md:147`                 | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 34  | `SKILL.md:3`                   | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |
| 35  | `code-reviewer.md:164`         | correctness   | low    | b (coverage) | — none in file or directory                              | —           | yes                          |
| 36  | `AGENTS.md:7`                  | documentation | low    | b (coverage) | — none in file or directory                              | —           | **no**                       |

Golden FP entries in this PR (not recall misses; listed for the FP column): #5 (correctness, `install.sh`, class c), #8 (correctness, `install.sh`, class c), #9 (correctness, `install.sh`, class c), #10 (reliability, `install.sh`, class c), #11 (correctness, `install.sh`, class c), #12 (maintainability, `install.sh`, class c), #13 (maintainability, `install.sh`, class c), #14 (correctness, `install.sh`, class c), #15 (reliability, `install.sh`, class c), #16 (maintainability, `install.sh`, class c), #17 (correctness, `install.sh`, class c), #19 (reliability, `install.sh`, class c).

**Dominant class: coverage (19 of 25).** 12 of the 19 coverage misses are
documentation/config-content findings on `.md`/`.template`/`SKILL.md` files
(7 are golden `documentation`, the rest `correctness` in prose templates) —
the PR is a configuration repo, and the dispatched lenses (code-style: naming,
magic values) had nothing to say about template content. The 6 matching-class
golden TPs all sit on `install.sh`, the file the review did read; both
candidates there describe cross-tool discovery behaviour, a different defect
from the shell-robustness family the golden set collects (`shasum` vs
`sha256sum`, `mktemp` without a trap, unconditional `jq`, TOML validation).

**Change it implies: a documentation/config lens (BOOP-468), and a lens that
reads template content.** 13 of the 25 golden TPs are labelled `pre-existing`
by the benchmark (defects present at base in files the PR touches), so this PR
also stresses the "introduced-by-this-PR" gate design (BOOP-471): the golden
set counts base-defect hardening as recall here.

### simnaut/emdash#2

408 changed files (the largest PR of the set, mean is 30); 3 candidates, all
`novel_tp` and all valid (RepeaterField key stability, provider persistence
coupling, sitemap internal origin) — a genuinely good review, on three files.

Classes: 0 a / 6 b / 0 c / 0 d (6 golden TPs, none matched).

| #   | Golden file:line               | Category    | Sev  | Class        | Unmatched candidate(s) on the file | Same issue? | Golden cat among candidates? |
| --- | ------------------------------ | ----------- | ---- | ------------ | ---------------------------------- | ----------- | ---------------------------- |
| 0   | `login.ts:27`                  | correctness | high | b (coverage) | — none in file or directory        | —           | yes                          |
| 1   | `callback.ts:41`               | correctness | high | b (coverage) | — none in file or directory        | —           | yes                          |
| 2   | `034_published_at_index.ts:12` | reliability | low  | b (coverage) | — none in file or directory        | —           | **no**                       |
| 4   | `setup-admin.ts:55`            | correctness | high | b (coverage) | — none in file or directory        | —           | yes                          |
| 5   | `middleware.ts:192`            | security    | low  | b (coverage) | — none in file or directory        | —           | **no**                       |
| 7   | `mode.ts:19`                   | reliability | low  | b (coverage) | — none in file or directory        | —           | **no**                       |

Golden FP entries in this PR (not recall misses; listed for the FP column): #3 (reliability, `oauth-client.ts`, class b), #6 (performance, `ContentList.tsx`, class b), #8 (security, `Dockerfile`, class b), #9 (correctness, `callback.ts`, class b), #10 (correctness, `callback.ts`, class b), #11 (correctness, `options.ts`, class b), #12 (security, `emdash-runtime.ts`, class b), #13 (security, `emdash-runtime.ts`, class b), #14 (correctness, `routes.test.ts`, class b), #15 (security, `menus.test.ts`, class b), #16 (security, `menus.test.ts`, class b).

**Dominant class: coverage (6 of 6, no candidate on any golden file).** The
golden TPs concentrate in `packages/auth-atproto` (the OAuth public-origin bug
in `login.ts`, `callback.ts`, `setup-admin.ts` — three of six) plus
`packages/core` migration/middleware/routes files. No candidate targets any of
them; the review's three findings are all outside the auth package. Two
reliability golden TPs (a migration and an auth-mode route) had no candidate
carrying the reliability category. Note the only performance golden entry in
this PR (and in the whole zero-recall set) is a golden FP.

**Change it implies: large-PR coverage.** With 408 changed files and 3
findings, the binding constraint is how much of the diff the pipeline reached
— chunking was off in this run (retro P1-8) — followed by emission volume. This
is the PR type where the dispatch ceiling bites hardest.

## 4. Coverage map, all 25 PRs

| PR                                         | Diff files | Golden TP |  Cands | Matched TP | Novel TP |    FP |              Grounded R |     a |       b |      c |      d |
| ------------------------------------------ | ---------: | --------: | -----: | ---------: | -------: | ----: | ----------------------: | ----: | ------: | -----: | -----: |
| scotthamilton77/agents-config#1            |         38 |        25 |      2 |          0 |        0 |     2 |                   0.000 |     0 |      19 |      6 |      0 |
| mheuss/chronicle#14                        |         14 |        10 |      2 |          0 |        1 |     1 |                   0.000 |     0 |       4 |      3 |      3 |
| PierreJanineh/TechDebtMCP#135              |         10 |         9 |      4 |          0 |        2 |     2 |                   0.000 |     0 |       1 |      8 |      0 |
| Marvell-Consulting/statswales-frontend#626 |          3 |         6 |      1 |          0 |        1 |     0 |                   0.000 |     0 |       5 |      1 |      0 |
| simnaut/emdash#2                           |        408 |         6 |      3 |          0 |        3 |     0 |                   0.000 |     0 |       6 |      0 |      0 |
| brexhq/CrabTrap#15                         |          6 |        16 |      2 |          1 |        1 |     0 |                   0.062 |     1 |       7 |      1 |      6 |
| superyyrrzz/ForgeMap#106                   |          2 |        15 |      3 |          1 |        2 |     0 |                   0.067 |     0 |       1 |     13 |      0 |
| wirechat/wirechat#183                      |         20 |        12 |      3 |          1 |        2 |     0 |                   0.083 |     0 |       8 |      3 |      0 |
| brianc/node-postgres#3650                  |          6 |        11 |      2 |          1 |        1 |     0 |                   0.091 |     0 |       4 |      2 |      4 |
| superhighfives/pika#200                    |         16 |        19 |      2 |          2 |        0 |     0 |                   0.105 |     0 |      12 |      0 |      5 |
| cmik/apilix#12                             |         22 |        36 |      4 |          4 |        0 |     0 |                   0.139 |     0 |      19 |      0 |     12 |
| AY2526S2-CS2103T-W14-3/tp#152              |         19 |        14 |      3 |          2 |        0 |     1 |                   0.143 |     3 |       8 |      0 |      1 |
| sdsykes/fastimage#165                      |         12 |        14 |      3 |          2 |        1 |     0 |                   0.143 |     0 |       6 |      4 |      2 |
| DisciplinedSoftware/Codebase-Conversion#1  |         23 |        31 |      5 |          4 |        0 |     1 |                   0.161 |     0 |      13 |      0 |     13 |
| allan-mobley-jr/gimmes#468                 |          4 |         6 |      2 |          1 |        0 |     1 |                   0.167 |     0 |       3 |      0 |      2 |
| scottlz0310/Mcp-Docker#29                  |          8 |        22 |      3 |          2 |        0 |     1 |                   0.182 |     0 |       7 |      2 |      9 |
| PaulStSmith/figlet-comment-generator#32    |         21 |         9 |      2 |          2 |        0 |     0 |                   0.222 |     0 |       7 |      0 |      0 |
| ardevd/jadx-collaboration#3                |          3 |         9 |      4 |          2 |        2 |     0 |                   0.222 |     0 |       1 |      6 |      0 |
| vanyastaff/nebula#224                      |         69 |         9 |      3 |          2 |        1 |     0 |                   0.222 |     0 |       6 |      0 |      1 |
| konturio/disaster-ninja-fe#1230            |          2 |        13 |      3 |          3 |        0 |     0 |                   0.231 |     0 |       0 |      0 |     10 |
| NCATSTranslator/translator-ingests#336     |          2 |        17 |      4 |          4 |        0 |     0 |                   0.235 |     0 |       0 |      0 |     13 |
| gagneurlab/PROTRIDER#10                    |         22 |        21 |      8 |          5 |        3 |     0 |                   0.238 |     0 |       5 |      9 |      2 |
| AA-Factory/aafactory-prototype#17          |          1 |         9 |      3 |          3 |        0 |     0 |                   0.333 |     0 |       0 |      0 |      6 |
| renedierking/LANdalf#88                    |          2 |         6 |      2 |          2 |        0 |     0 |                   0.333 |     1 |       0 |      0 |      3 |
| k1LoW/gh-copilot-review#9                  |          2 |         7 |      2 |          2 |        0 |     0 |                   0.429 |     0 |       2 |      0 |      2 |
| **25 PRs**                                 |        735 |   **352** | **75** |     **46** |   **20** | **9** | 0.145 (micro, recorded) | **5** | **144** | **58** | **94** |

Reading the map:

- **b (144, 41%) and d (94, 27%) dominate everywhere, not only in the five.**
  238 of 352 golden TPs (68%) sit on a changed file that the review either
  never flagged (b) or flagged for a different single issue (d). The d bucket
  is the volume cap made visible: PRs like NCATSTranslator#336 and
  konturio#1230 matched 4 and 3 of their candidates and still left 13 and 10
  golden TPs on files those same candidates were reading. The retro's
  "emission is the binding cap" (§4.1) is per-file here: the lens visits the
  file and reports one issue.
- **c (58, 16%)** is concentrated where reviews were narrow but present
  (ForgeMap#106: 13 golden TPs on the two files the 3 candidates read;
  TechDebtMCP#135: 8). In the five zero-recall PRs, no class-c pair was
  arguably the same issue (§3); the same shape — candidate on the file,
  different defect — is visible in these PRs too, but the pairs were not
  individually read.
- **a (5, 1.4%)** is not a boop failure: 4 of 5 are golden entries labelled
  `pre-existing` on files the diff does not touch (AY2526S2-CS2103T-W14-3#152
  ×2 on `DeleteNoteCommand.java` and ×1 on its test
  `DeleteNoteCommandTest.java`; brexhq/CrabTrap#15 ×1 on `useAuditLog.ts`) —
  the golden reviewer reviewed beyond the diff. The fifth
  (renedierking/LANdalf#88, `docker-compose.yaml`, labelled
  `introduced-by-pr`) is a cross-file consequence of a Dockerfile change;
  a diff-scoped reviewer cannot see it without dependency-graph reach.
- The best PRs (k1LoW#9 at 0.429, LANdalf#88 and AA-Factory#17 at 0.333) are
  the small-diff PRs (2 changed files, 1-2 golden TPs per file) — recall tracks
  diff size, consistent with the chunking hypothesis.

## 5. Category join (the lens signal)

Golden categories of the five zero-recall PRs against whether any candidate in
the same PR carried that category at all:

| Golden category  | Golden TPs (5 PRs) | Missed (b+c) | Missed and no candidate carried the category |
| ---------------- | -----------------: | -----------: | -------------------------------------------: |
| correctness      |                 18 |           18 |                                            2 |
| reliability      |                 11 |           10 |                                            8 |
| security         |                  9 |            7 |                                            4 |
| documentation    |                  8 |            8 |                                            8 |
| testing          |                  6 |            6 |                                            3 |
| maintainability  |                  3 |            3 |                                            3 |
| api-architecture |                  1 |            1 |                                            0 |

- **documentation: 8 golden TPs, 8 missed, 0 candidates with the category** —
  the cleanest BOOP-468 evidence in the set (7 of the 8 are
  agents-config#1).
- **maintainability: 3/3 missed with the category absent** — BOOP-470.
- **reliability: 10 of 11 missed; the category was carried by a candidate in
  only one of the five PRs (chronicle), and there on the file that also held
  the golden TPs** — TechDebtMCP and emdash never emitted a reliability
  finding at all.
- **security: 7 of 9 missed, 4 with the category absent** (all three
  statswales service-file TPs + emdash's middleware bypass); TDMCP and
  chronicle did emit security candidates — on different defects.
- **testing: 6 of 6 missed, 3 with the category absent;** statswales's single
  testing candidate covered none of its three testing TPs.
- **correctness: 18 missed; the category was carried in only 2 of the 5 PRs**
  (agents-config's candidate was itself an FP; emdash's was valid but on a
  file away from the golden findings) — correctness findings are missed by
  reach and volume more than by a missing lens.
- **performance: zero golden TPs in the five PRs.** The only performance
  golden entry in the set is a golden FP on emdash#2. BOOP-469's evidence
  lives in the other 20 PRs: across all 25, 12 performance TPs were missed —
  the same count as the retro's zero-candidate category table.

Missed golden TPs by category across all 25 PRs (the denominator for the lens
tickets):

| Category         | Missed golden TPs, all 25 PRs (a+b+c+d) |
| ---------------- | --------------------------------------: |
| correctness      |                                     101 |
| reliability      |                                      51 |
| maintainability  |                                      44 |
| testing          |                                      31 |
| security         |                                      23 |
| documentation    |                                      21 |
| performance      |                                      12 |
| api-architecture |                                       9 |
| accessibility    |                                       9 |

Total missed: 301 of 352.

maintainability (44) and documentation (21) match the retro's zero-candidate
category counts exactly, and the run-wide candidate categories confirm the
stronger form: **no candidate in the entire run ever carried either
category**. That is a statement about the emitted category labels, not about
file visits — 20 of the 44 missed maintainability TPs and 17 of the 21
missed documentation TPs are class b (no candidate on the file), while 24
and 4 respectively are class c/d, where a candidate targeted the same file
for a different issue. This join adds the per-file mechanism: in the
zero-recall set they were missed on files the review either did not visit
(b) or visited once for another category (d).

## 6. Feeding the tickets

- **BOOP-465 (bench emission profile):** 238 of the 352 golden TPs sit on a
  changed file that was either never flagged (144, class b) or flagged only by
  candidates that covered a different golden entry (94, class d) — the direct
  per-file evidence for serializing the full finding pool and lifting the 3-8
  cap. The five zero-recall PRs emitted 1-4 findings against 6-25 golden TPs,
  and produced at least one finding on a golden file in 4 of the 5 (the
  exception is emdash#2, where none of the 3 findings touched a golden file).
- **BOOP-468 (documentation-accuracy lens):** 8/8 documentation TPs missed in
  the zero-recall set with the category absent run-wide (no candidate ever
  carried it); 21/21 across the run.
- **BOOP-470 (maintainability dispatch slot):** 3/3 missed with the category
  absent run-wide; 44/44 across the run.
- **BOOP-469 (performance lens):** no supporting evidence from the five
  zero-recall PRs (the only performance golden entry there is a golden FP);
  the 12 missed performance TPs across the other 20 PRs are the ticket's
  evidence, as the retro already recorded.
- **BOOP-471 (pre-existing gate):** agents-config#1 alone carries 13
  `pre-existing` golden TPs — the benchmark counts base-defect hardening in
  files the PR touches as recall. A gate that demotes pre-existing issues will
  trade recall on exactly this PR type; the golden set's own `scope` label can
  calibrate it.
- **Matching (no ticket):** nothing to fix. None of the 24 same-file candidate
  pairs was arguably the same issue as its golden neighbour; the judge's
  TP/FP calls on those pairs were sound. Matching effort should go to
  multi-match dedup (`covered_golden_indices` already supports it), not to
  loosening the matcher.

## 7. Limits

- **Which lenses ran is not recorded** (retro §4.4). "Category carried by any
  candidate" is a PR-level inference; a lens may have run and found nothing,
  which is the same observable for this analysis but a different fix.
- **The same-issue calls are human judgments on message text** (lines and
  category are mechanical; topic overlap is not). They are encoded with
  reasons in `analysis/make_tables.py` and cover the 18 class-c golden
  findings of the five PRs (24 candidate pairs).
- **The unanchored/skipped findings funnel is still unknown** (retro §4.2):
  a class-b miss can mean "no lens produced a finding" or "a finding was
  produced and dropped before serialization". The run-manifest/funnel work
  (P0-1/P0-2) is what separates them next run.
- **The golden set reviews beyond the diff by design** (23 `pre-existing` + 14
  `exacerbated-by-pr` TPs across 352). Class-a counts against boop are
  therefore upper bounds on what a diff-scoped reviewer could ever find.
